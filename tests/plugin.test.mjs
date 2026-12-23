// The plugin as OpenClaw loads it: what it declares and registers, and a session's hooks run in
// turn, with the hooks script running for real against a stand-in API on 127.0.0.1.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

import entry, { asClaudeTool, contextOf, HOST, lastReply, plugin, reasonOf, SCRIPT, SERVER } from "../index.js";
import { fakeApi, fakeApi$, KEY, PROFILE, scratch, SEARCH, turn, until } from "./helpers.mjs";

const QUESTION = "How did we set up the billing invoices again?";
const LINES_START = "Alexein is connected over MCP. It is this person's own memory";
const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));

let api;
let world;
let oc;

const realHome = process.env.HOME;

function load(mode = "full") {
  // The plugin reads the script's files in the Gateway's own process, from its home.
  process.env.HOME = world.home;
  oc = fakeApi$(mode);
  plugin({ env: world.env }).register(oc.api);
}

afterEach(async () => {
  process.env.HOME = realHome;
  if (api) await api.close();
  api = null;
  await world?.remove();
});

describe("what it declares", () => {
  it("is a memory plugin, with the memory tools' server, and the skill", () => {
    const declared = read("openclaw.plugin.json");
    assert.equal(declared.id, "alexein");
    assert.equal(declared.kind, "memory");
    assert.deepEqual(declared.contracts.conversationAccess, ["read"]);
    assert.equal(declared.activation.onStartup, true);
    assert.deepEqual(declared.mcpServers[SERVER], {
      transport: "stdio",
      command: "node",
      args: ["./mcp.mjs"],
    });
    assert.deepEqual(declared.skills, ["./skills"]);
    const skill = fs.readFileSync(new URL("../skills/alexein-memory/SKILL.md", import.meta.url), "utf8");
    assert.match(skill, /^---\nname: alexein-memory\ndescription: "How to use Alexein/);
  });

  it("is a package OpenClaw installs, with its entry and every file it names", () => {
    const pkg = read("package.json");
    assert.equal(pkg.name, "@alexein/openclaw");
    assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
    assert.equal(read("openclaw.plugin.json").version, pkg.version);
    for (const file of pkg.files) assert.ok(fs.existsSync(new URL(`../${file}`, import.meta.url)), file);
    assert.equal(entry.id, "alexein");
    assert.equal(typeof entry.register, "function");
    assert.deepEqual(entry.configSchema.safeParse(undefined), { success: true, data: {} });
    assert.equal(entry.configSchema.safeParse([]).success, false);
  });
});

describe("what it registers", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
  });

  it("takes the memory slot, its hooks, and the command", () => {
    load();
    assert.equal(oc.capabilities.length, 1);
    assert.deepEqual(Object.keys(oc.hooks).sort(), [
      "after_tool_call",
      "agent_end",
      "before_agent_finalize",
      "before_agent_run",
      "before_compaction",
      "before_message_write",
      "before_prompt_build",
      "before_tool_call",
      "gateway_stop",
      "session_end",
    ]);
    assert.deepEqual(oc.commands.map((c) => c.name), ["alexein"]);
  });

  it("registers only the memory slot when OpenClaw loads it as a memory backend", () => {
    load("memory-backend");
    assert.equal(oc.capabilities.length, 1);
    assert.deepEqual(oc.hooks, {});
    assert.deepEqual(oc.commands, []);
  });
});

describe("an owner's session", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    load();
  });

  it("starts with the lines and the profile in the system prompt, and the message's recall before it", async () => {
    const out = await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("s1"));
    assert.ok(out.appendSystemContext.startsWith(LINES_START));
    assert.ok(out.appendSystemContext.includes(PROFILE.text.split("\n")[1]));
    assert.match(out.prependContext, /Prefers tabs over spaces\./);
    const search = api.requests.find((r) => r.route === "POST /v2/memory/search");
    assert.equal(search.body.query, QUESTION);
    assert.equal(search.headers.authorization, `Bearer ${KEY}`);
    assert.match(search.headers["user-agent"], /^alexein-openclaw\//);
    // A later turn keeps the start, and is not looked up again on the same topic.
    const again = await oc.hooks.before_prompt_build({ prompt: "thanks", currentUserMessage: "thanks", messages: [] }, turn("s1"));
    assert.equal(again.appendSystemContext, out.appendSystemContext);
    assert.equal(again.prependContext, undefined);
  });

  it("saves each exchange with its files and commands, and sends five at a time", async () => {
    for (let n = 0; n < 5; n++) {
      await oc.hooks.before_prompt_build({ prompt: `short ${n}`, currentUserMessage: `short ${n}`, messages: [] }, turn("s1"));
      const tools = { sessionId: "s1", sessionKey: "agent:main:s1" };
      await oc.hooks.after_tool_call({ toolName: "write", params: { path: "/work/billing/invoices.py" } }, { ...tools, toolName: "write" });
      await oc.hooks.after_tool_call({ toolName: "exec", params: { command: "pytest -q" }, error: "exit 1" }, { ...tools, toolName: "exec" });
      const out = await oc.hooks.before_agent_finalize(
        { sessionId: "s1", stopHookActive: false, lastAssistantMessage: `Reply ${n}.` },
        turn("s1"),
      );
      assert.equal(out, undefined);
      // agent_end after a finalize saves nothing twice.
      await oc.hooks.agent_end({ messages: [], success: true }, turn("s1"));
      if (n === 0) {
        const exchanges = world.state("s1").exchanges;
        assert.equal(exchanges.length, 1);
        assert.equal(exchanges[0].user, "short 0");
        assert.equal(exchanges[0].assistant, "Reply 0.");
        assert.equal(exchanges[0].work, "Files changed: invoices.py. Commands run: `pytest -q` (failed).");
      }
    }
    assert.ok(await until(() => api.routes().includes("POST /v2/memory/add")), "the batch was sent");
    const add = api.requests.find((r) => r.route === "POST /v2/memory/add");
    assert.equal(add.body.items.length, 10);
    assert.equal(add.body.items[0].session, "openclaw-s1");
    assert.deepEqual(add.body.items[0].metadata, { app: "openclaw", project: "billing" });
    assert.deepEqual(add.body.items[1].author, { name: "OpenClaw" });
  });

  it("saves the turn at agent_end when the harness has no finalize step", async () => {
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, turn("s1"));
    const messages = [
      { role: "user", content: "short" },
      { role: "assistant", content: [{ type: "text", text: "Done it." }] },
    ];
    await oc.hooks.agent_end({ messages, success: true }, turn("s1"));
    assert.equal(world.state("s1").exchanges[0].assistant, "Done it.");
  });

  it("sends what is left at compaction and at the session's end", async () => {
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, turn("s1"));
    await oc.hooks.before_agent_finalize({ sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Done." }, turn("s1"));
    await oc.hooks.session_end({ sessionId: "s1", messageCount: 2 }, { sessionId: "s1" });
    assert.ok(await until(() => api.routes().includes("POST /v2/memory/add")), "the rest was sent");
    assert.equal(api.requests.find((r) => r.route === "POST /v2/memory/add").body.items.length, 2);
  });

  it("lets the memory tools run", () => {
    return oc.hooks
      .before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, turn("s1"))
      .then(() => {
        const ctx = { sessionId: "s1", sessionKey: "agent:main:s1", toolName: `${SERVER}__memory_search` };
        assert.equal(oc.hooks.before_tool_call({ toolName: ctx.toolName, params: {} }, ctx), undefined);
      });
  });
});

describe("the check before asking", () => {
  it("sends a reply that asks what memory holds back for one more pass, once", async () => {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }], [200, SEARCH]] });
    world = scratch(api);
    load();
    const said = "Set up the storage for the billing invoices in the new service, please.";
    await oc.hooks.before_prompt_build({ prompt: said, currentUserMessage: said, messages: [] }, turn("s1"));
    const first = await oc.hooks.before_agent_finalize(
      { sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Which database should the billing invoices use?" },
      turn("s1"),
    );
    assert.equal(first.action, "revise");
    assert.match(first.reason, /The billing invoices use MySQL\./);
    assert.deepEqual(first.retry, { instruction: first.reason, maxAttempts: 1 });
    const second = await oc.hooks.before_agent_finalize(
      { sessionId: "s1", stopHookActive: true, lastAssistantMessage: "MySQL, as you decided." },
      turn("s1"),
    );
    assert.equal(second, undefined);
    const exchanges = world.state("s1").exchanges;
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0].assistant, "MySQL, as you decided.");
  });
});

describe("anyone else's conversation", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    load();
  });

  for (const [label, ctx] of [
    ["a group or channel", turn("g1", { audience: "conversation" })],
    ["a turn with no audience", turn("n1", { audience: "none" })],
    ["a subagent", turn("c1", { sessionKey: "agent:main:subagent:helper" })],
    ["a scheduled turn", turn("h1", { trigger: "heartbeat" })],
  ]) {
    it(`${label}: nothing is looked up or saved`, async () => {
      const out = await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, ctx);
      assert.equal(out, undefined);
      await oc.hooks.before_agent_finalize({ sessionId: ctx.sessionId, stopHookActive: false, lastAssistantMessage: "Hi." }, ctx);
      await oc.hooks.agent_end({ messages: [], success: true }, ctx);
      assert.deepEqual(api.requests, []);
    });
  }

  it("refuses the memory tools there", async () => {
    await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("g1", { audience: "conversation" }));
    const ctx = { sessionId: "g1", sessionKey: "agent:main:g1", toolName: `${SERVER}__memory_search` };
    const out = oc.hooks.before_tool_call({ toolName: ctx.toolName, params: { query: "x" } }, ctx);
    assert.equal(out.block, true);
    assert.match(out.blockReason, /owner's own memory/);
    assert.doesNotMatch(out.blockReason, /dashboard/);
    // Other tools are not this plugin's to refuse.
    assert.equal(oc.hooks.before_tool_call({ toolName: "exec", params: {} }, { ...ctx, toolName: "exec" }), undefined);
  });

  it("says where they work when OpenClaw did not mark the conversation at all, as with a CLI turn in a new session", async () => {
    await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("n1", { audience: "none" }));
    const ctx = { sessionId: "n1", sessionKey: "agent:main:n1", toolName: `${SERVER}__memory_search` };
    const out = oc.hooks.before_tool_call({ toolName: ctx.toolName, params: { query: "x" } }, ctx);
    assert.equal(out.block, true);
    assert.match(out.blockReason, /direct chat with the agent, or the dashboard/);
    assert.match(out.blockReason, /openclaw agent --session-key/);
  });
});

describe("a session the owner shares with others", () => {
  // OpenClaw's default keeps every direct chat in the agent's main session: the owner's turns and
  // anyone else's can follow each other there.
  const KEY = "agent:main:main";
  const owner = () => turn("s1", { sessionKey: KEY });
  const other = () => turn("s1", { sessionKey: KEY, audience: "conversation" });
  const memoryTool = (ctx, over = {}) =>
    oc.hooks.before_tool_call({ toolName: `${SERVER}__memory_search`, params: {} }, { sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, trigger: ctx.trigger, toolName: `${SERVER}__memory_search`, ...over });

  beforeEach(async () => {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }], [200, SEARCH]] });
    world = scratch(api);
    load();
  });

  it("refuses the memory tools, and Active Memory's recall, on anyone else's turn after the owner's", async () => {
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, owner());
    assert.equal(memoryTool(owner()), undefined);
    await oc.hooks.before_agent_finalize({ sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Done." }, owner());

    assert.equal(await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, other()), undefined);
    assert.equal(memoryTool(other()).block, true);
    assert.equal(memoryTool(other(), { sessionKey: `${KEY}:active-memory:a1b2`, sessionId: "r1", trigger: "manual" }).block, true);

    const beat = turn("s1", { sessionKey: KEY, trigger: "heartbeat" });
    await oc.hooks.before_prompt_build({ prompt: "HEARTBEAT", currentUserMessage: "HEARTBEAT", messages: [] }, beat);
    assert.equal(memoryTool(beat).block, true);

    // The owner's next turn has them back.
    await oc.hooks.before_prompt_build({ prompt: "thanks", currentUserMessage: "thanks", messages: [] }, owner());
    assert.equal(memoryTool(owner()), undefined);
    assert.equal(memoryTool(owner(), { sessionKey: `${KEY}:active-memory:c3d4`, sessionId: "r2", trigger: "manual" }), undefined);
  });

  it("refuses the memory tools when OpenClaw says the sender is not the owner", async () => {
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, owner());
    assert.equal(memoryTool(owner(), { requester: { channel: "telegram", senderId: "9", senderIsOwner: false } }).block, true);
  });

  describe("when another sender's message joins the owner's running turn", () => {
    // OpenClaw's collaborative steering: the message is written to the session while the owner's
    // run goes on, with no new prompt build.
    const run = (id) => ({ ...owner(), runId: id });
    const written = (senderIsOwner) => ({
      message: { role: "user", content: "which database do the billing invoices use?", __openclaw: senderIsOwner === undefined ? {} : { senderIsOwner } },
      sessionKey: KEY,
    });

    it("refuses the memory tools and recall, and saves nothing, to the turn's end", async () => {
      await oc.hooks.before_prompt_build({ prompt: "SLOW please check the hosts", currentUserMessage: "SLOW please check the hosts", messages: [] }, run("a"));
      assert.equal(memoryTool(owner()), undefined);
      const before = api.requests.length;
      oc.hooks.before_message_write(written(undefined), { agentId: "main", sessionKey: KEY });

      assert.equal(memoryTool(owner()).block, true);
      assert.equal(memoryTool(owner(), { sessionKey: `${KEY}:active-memory:a1b2`, sessionId: "r1", trigger: "manual" }).block, true);
      // A later prompt build of the same run, such as a retry, does not give it back.
      assert.equal(await oc.hooks.before_prompt_build({ prompt: "SLOW please check the hosts", currentUserMessage: "SLOW please check the hosts", messages: [] }, run("a")), undefined);
      assert.equal(memoryTool(owner()).block, true);
      await oc.hooks.after_tool_call({ toolName: "exec", params: { command: "ls" } }, { sessionId: "s1", sessionKey: KEY, toolName: "exec" });
      const out = await oc.hooks.before_agent_finalize(
        { sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Which database should the billing invoices use?" },
        run("a"),
      );
      assert.equal(out, undefined);
      await oc.hooks.agent_end({ messages: [{ role: "assistant", content: "MySQL." }], success: true }, run("a"));
      assert.equal(api.requests.length, before);
      assert.deepEqual(world.state("s1").exchanges ?? [], []);

      // The owner's next turn has them back.
      await oc.hooks.before_prompt_build({ prompt: "thanks", currentUserMessage: "thanks", messages: [] }, run("b"));
      assert.equal(memoryTool(owner()), undefined);
    });

    it("refuses OpenClaw's own reads for that session, and for no other", async () => {
      await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, run("a"));
      oc.hooks.before_message_write(written(false), { agentId: "main", sessionKey: KEY });
      const open = (sessionKey) =>
        oc.capabilities[0].providerRuntime.open({
          agentId: "main",
          context: { authority: { kind: "session", sessionKey, sandboxed: false, audience: { kind: "owner-private", agentId: "main" } }, assertCurrent() {} },
        });
      const searches = () => api.routes().filter((route) => route === "POST /v2/memory/search").length;
      const before = searches();
      await assert.rejects((await open(KEY)).provider.search({ query: "billing" }), /owner's own memory/);
      await assert.rejects((await open(`${KEY}:active-memory:a1b2`)).provider.search({ query: "billing" }), /owner's own memory/);
      assert.equal(searches(), before);
      await (await open("agent:main:telegram:direct:42")).provider.search({ query: "billing" });
      assert.equal(searches(), before + 1);
    });

    it("keeps the turn the owner's when the message is the owner's own, or written to another session", async () => {
      await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, run("a"));
      oc.hooks.before_message_write(written(true), { agentId: "main", sessionKey: KEY });
      oc.hooks.before_message_write({ ...written(undefined), sessionKey: "agent:main:telegram:direct:7" }, { agentId: "main", sessionKey: "agent:main:telegram:direct:7" });
      oc.hooks.before_message_write({ message: { role: "assistant", content: "On it." }, sessionKey: KEY }, { agentId: "main", sessionKey: KEY });
      assert.equal(memoryTool(owner()), undefined);
      await oc.hooks.before_agent_finalize({ sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Done." }, run("a"));
      assert.equal(world.state("s1").exchanges.length, 1);
    });
  });

  it("saves nothing and sends nothing back from anyone else's turn, when the owner's ended unseen", async () => {
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, owner());
    // The owner's turn stopped before finalize or agent_end.
    const before = api.requests.length;
    await oc.hooks.before_prompt_build({ prompt: "hi, who are you?", currentUserMessage: "hi, who are you?", messages: [] }, other());
    await oc.hooks.after_tool_call({ toolName: "exec", params: { command: "ls ~/private" } }, { sessionId: "s1", sessionKey: KEY, toolName: "exec" });
    const out = await oc.hooks.before_agent_finalize(
      { sessionId: "s1", stopHookActive: false, lastAssistantMessage: "Which database should the billing invoices use?" },
      other(),
    );
    assert.equal(out, undefined);
    await oc.hooks.agent_end({ messages: [{ role: "assistant", content: "Bye." }], success: true }, other());
    assert.equal(api.requests.length, before);
    assert.deepEqual(world.state("s1").exchanges ?? [], []);
  });
});

describe("the command", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    load();
  });

  const command = () => oc.commands[0];

  it("answers the owner without a model call", async () => {
    const out = await command().handler({ args: "", senderIsOwner: true, isAuthorizedSender: true, channel: "cli" });
    assert.match(out.text, /Alexein for OpenClaw/);
    const paused = await command().handler({ args: "pause", senderIsOwner: true, isAuthorizedSender: true, channel: "cli" });
    assert.match(paused.text, /paus/i);
  });

  it("asks for an operator scope, so OpenClaw tells it whether the sender is the owner", () => {
    assert.deepEqual(command().requiredScopes, ["operator.admin"]);
    assert.equal(command().requireAuth, true);
  });

  it("names the account it is signed in as only where the answer reaches the owner alone", async () => {
    const said = "Alexein for OpenClaw\n- API key: signed in as ada@example.com (Acme) on 2026-12-10\n- Paused: no";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alexein-node-"));
    const node = path.join(dir, "node");
    fs.writeFileSync(node, `#!/bin/sh\ncat > /dev/null\nprintf '%s' '${said}'\n`, { mode: 0o755 });
    oc = fakeApi$("full");
    plugin({ env: world.env, node }).register(oc.api);
    const status = (sessionKey) =>
      oc.commands[0].handler({ args: "status", senderIsOwner: true, isAuthorizedSender: true, channel: "telegram", config: {}, sessionKey });
    assert.equal((await status("agent:main:telegram:direct:42")).text, said);
    const group = (await status("agent:main:telegram:group:-100")).text;
    assert.match(group, /^- API key: signed in \(2026-12-10\)$/m);
    assert.doesNotMatch(group, /ada@example\.com|Acme/);
    fs.rmSync(dir, { recursive: true });
  });

  it("refuses anyone else, and says what it takes", async () => {
    const out = await command().handler({ args: "status", senderIsOwner: false, isAuthorizedSender: true, channel: "telegram" });
    assert.match(out.text, /Only this agent's owner/);
    const odd = await command().handler({ args: "forget", senderIsOwner: true, isAuthorizedSender: true, channel: "cli" });
    assert.match(odd.text, /\/alexein status/);
  });
});

describe("the command where OpenClaw passes it to the agent (openclaw agent --message)", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    load();
  });

  const cli = (sessionKey = "agent:main:main") => ({ agentId: "main", sessionKey, sessionId: "c1", trigger: "user", memoryAudience: { kind: "owner-private", agentId: "main" } });

  it("answers the owner without a model call, and looks nothing up for it", async () => {
    const said = "/alexein status";
    assert.equal(await oc.hooks.before_prompt_build({ prompt: said, currentUserMessage: said, messages: [] }, cli()), undefined);
    const out = await oc.hooks.before_agent_run({ prompt: said, messages: [], senderIsOwner: true }, cli());
    assert.equal(out.outcome, "block");
    assert.match(out.message, /Alexein for OpenClaw/);
    assert.ok(!api.routes().includes("POST /v2/memory/search"));
    const paused = await oc.hooks.before_agent_run({ prompt: "/alexein pause", messages: [], senderIsOwner: true }, cli());
    assert.match(paused.message, /paus/i);
    assert.ok(fs.existsSync(path.join(world.data, "paused")));
  });

  it("leaves anyone else's, and any other message, to the agent", async () => {
    assert.equal(await oc.hooks.before_agent_run({ prompt: "/alexein pause", messages: [], senderIsOwner: false }, cli()), undefined);
    assert.equal(await oc.hooks.before_agent_run({ prompt: "/alexein pause", messages: [] }, cli()), undefined);
    assert.equal(await oc.hooks.before_agent_run({ prompt: QUESTION, messages: [], senderIsOwner: true }, cli()), undefined);
    assert.equal(await oc.hooks.before_agent_run({ prompt: "/alexeinx", messages: [], senderIsOwner: true }, cli()), undefined);
    assert.ok(!fs.existsSync(path.join(world.data, "paused")));
  });

  it("keeps the sign-in's address to the owner's private chats there too", async () => {
    const out = await oc.hooks.before_agent_run({ prompt: "/alexein sign-in", messages: [], senderIsOwner: true }, cli("agent:main:cli-1"));
    assert.match(out.message, /direct chat/);
  });
});

describe("the sign-in code", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
  });

  /** A stand-in for node that keeps what the plugin ran and what it wrote, and answers as the script would. */
  function standIn() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alexein-node-"));
    const seen = path.join(dir, "seen.json");
    const node = path.join(dir, "node");
    fs.writeFileSync(
      node,
      `#!/bin/sh\nin=$(cat)\nprintf '%s\\n%s' "$*" "$in" > "${seen}"\necho "Signed in to Alexein."\n`,
      { mode: 0o755 },
    );
    return { node, seen: () => fs.readFileSync(seen, "utf8").split("\n") };
  }

  it("hands the owner's code to the script as it was typed, in a direct chat only, and refuses anyone else's", async () => {
    const fake = standIn();
    oc = fakeApi$("full");
    plugin({ env: world.env, node: fake.node }).register(oc.api);
    const code = "Ab3_dEf-" + "x".repeat(35);
    const direct = "agent:main:telegram:direct:42";
    const inGroup = await oc.commands[0].handler({ args: `code ${code}`, senderIsOwner: true, isAuthorizedSender: true, channel: "telegram", sessionKey: "agent:main:telegram:group:-100" });
    assert.match(inGroup.text, /direct chat/);
    assert.throws(() => fake.seen());
    const out = await oc.commands[0].handler({ args: `code  ${code} `, senderIsOwner: true, isAuthorizedSender: true, channel: "telegram", sessionKey: direct });
    assert.equal(out.text, "Signed in to Alexein.");
    const [argv, stdin] = fake.seen();
    assert.match(argv, /alexein_hooks\.mjs run openclaw sign-in-code$/);
    assert.deepEqual(JSON.parse(stdin), { code });

    const empty = await oc.commands[0].handler({ args: "code", senderIsOwner: true, isAuthorizedSender: true, channel: "cli" });
    assert.match(empty.text, /\/alexein code <the code>/);
    fs.rmSync(path.dirname(fake.node), { recursive: true });
    const other = standIn();
    oc = fakeApi$("full");
    plugin({ env: world.env, node: other.node }).register(oc.api);
    const refused = await oc.commands[0].handler({ args: `code ${code}`, senderIsOwner: false, isAuthorizedSender: true, channel: "telegram", sessionKey: "agent:main:telegram:direct:42" });
    assert.match(refused.text, /Only this agent's owner/);
    assert.throws(() => other.seen());
    fs.rmSync(path.dirname(other.node), { recursive: true });
  });
});

describe("the sign-in's address", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
  });

  for (const [label, ctx] of [
    ["a direct chat", { sessionKey: "agent:main:telegram:direct:42" }],
    ["the main session", { sessionKey: "agent:main:main" }],
    ["the dashboard", { sessionKey: "agent:main:dashboard:0b1c", gatewayClientScopes: ["operator.admin"] }],
  ])
    it(`is given in ${label}`, async () => {
      oc = fakeApi$("full");
      plugin({ env: world.env }).register(oc.api);
      const out = await oc.commands[0].handler({ args: "sign-in", senderIsOwner: true, isAuthorizedSender: true, channel: "telegram", config: {}, ...ctx });
      assert.match(out.text, /redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2\.0%3Aoob/);
    });

  for (const [label, ctx, config] of [
    ["a group", { sessionKey: "agent:main:telegram:group:-100" }, {}],
    ["a channel", { sessionKey: "agent:main:discord:channel:9:thread:1" }, {}],
    ["the main session when groups share it", { sessionKey: "agent:main:main" }, { session: { groupScope: "main" } }],
    ["the main session when a group is routed into it", { sessionKey: "agent:main:main" }, { bindings: [{ session: { groupScope: "main" } }] }],
    ["a session it cannot tell", { sessionKey: "agent:main:cron:nightly" }, {}],
  ])
    it(`is not given in ${label}: the owner is sent to a direct chat`, async () => {
      oc = fakeApi$("full");
      plugin({ env: world.env }).register(oc.api);
      const out = await oc.commands[0].handler({ args: "sign-in", senderIsOwner: true, isAuthorizedSender: true, channel: "telegram", config, ...ctx });
      assert.match(out.text, /direct chat/);
      assert.ok(!fs.existsSync(path.join(world.data, "sign-in-paste.json")));
    });
});

describe("signed out", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
    load();
  });

  it("gives the lines and says recall is off; nothing is read or sent", async () => {
    const out = await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("s1"));
    assert.ok(out.appendSystemContext.startsWith(LINES_START));
    assert.match(out.appendSystemContext, /Automatic recall and saving are off/);
    assert.equal(out.prependContext, undefined);
    assert.deepEqual(api.requests, []);
  });

  it("says recall is off until the sign-in, and from the next turn on gives the profile instead", async () => {
    const before = await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("s1"));
    assert.match(before.appendSystemContext, /Automatic recall and saving are off/);
    // As `/alexein code` leaves it: the key the sign-in made, kept for this API.
    fs.mkdirSync(world.data, { recursive: true });
    fs.writeFileSync(path.join(world.data, "signed-in.json"), JSON.stringify({ key: KEY, api_url: api.url, at: "2026-12-10T00:00:00Z" }));
    const after = await oc.hooks.before_prompt_build({ prompt: QUESTION, currentUserMessage: QUESTION, messages: [] }, turn("s1"));
    assert.doesNotMatch(after.appendSystemContext, /Automatic recall and saving are off/);
    assert.ok(after.appendSystemContext.includes(PROFILE.text.split("\n")[1]));
    assert.match(after.prependContext, /Prefers tabs over spaces/);
  });
});

/** The memory tools' server as openclaw.plugin.json declares it, run as OpenClaw runs it: the
 *  answers to `messages`, in order. */
async function served(env, messages) {
  const declared = read("openclaw.plugin.json").mcpServers[SERVER];
  const root = fileURLToPath(new URL("..", import.meta.url));
  const child = spawn(declared.command, declared.args, { env, cwd: root });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  messages.forEach((m, n) => send({ id: n + 2, ...m }));
  const last = `"id":${messages.length + 1}`;
  const answered = await until(() => out.includes(last));
  child.kill();
  assert.ok(answered, out);
  return out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((m) => m.id !== undefined)
    .sort((a, b) => a.id - b.id);
}

const MEMORY_TOOLS = ["memory_search", "memory_procedures", "memory_latest", "memory_open", "memory_summary", "memory_subject", "memory_writing_style", "memory_add", "memory_suggest_procedure"];

describe("the memory tools' server", () => {
  it("lists the memory tools signed out too, each saying how to sign in, so OpenClaw's list is right once signed in", async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
    const [init, list, call] = await served(world.env, [
      { method: "tools/list", params: {} },
      { method: "tools/call", params: { name: "memory_search", arguments: { query: "billing" } } },
    ]);
    assert.doesNotMatch(init.result.instructions, /not signed in/);
    assert.match(init.result.instructions, /memory_search/);
    assert.deepEqual(list.result.tools.map((t) => t.name), MEMORY_TOOLS);
    for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /not signed in for OpenClaw\. \/alexein sign-in gives the address/);
    assert.deepEqual(api.requests, []);
  });

  it("leaves the tools that save out of that list where the memory tools may not save", async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
    const [, list] = await served({ ...world.env, ALEXEIN_TOOLS_SAVE: "false" }, [{ method: "tools/list", params: {} }]);
    assert.deepEqual(list.result.tools.map((t) => t.name), MEMORY_TOOLS.filter((n) => n !== "memory_add" && n !== "memory_suggest_procedure"));
  });

  it("passes Alexein's own answers on once signed in", async () => {
    const tools = MEMORY_TOOLS.map((name) => ({ name, inputSchema: { type: "object", properties: {} } }));
    api = await fakeApi({
      "POST /v1/mcp": [
        [200, { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "FROM-ALEXEIN" } }],
        [200, { jsonrpc: "2.0", id: 2, result: { tools } }],
      ],
    });
    world = scratch(api);
    const [init, list] = await served(world.env, [{ method: "tools/list", params: {} }]);
    assert.equal(init.result.instructions, "FROM-ALEXEIN");
    assert.deepEqual(list.result.tools, tools);
  });
});

describe("pieces", () => {
  it("names OpenClaw's tools as Claude Code's", () => {
    assert.deepEqual(asClaudeTool("write", { path: "a.py" }), ["Write", { file_path: "a.py" }]);
    assert.deepEqual(asClaudeTool("edit", { path: "a.py" }), ["Edit", { file_path: "a.py" }]);
    assert.deepEqual(asClaudeTool("apply_patch", { input: "*** Begin Patch" }), ["apply_patch", { input: "*** Begin Patch" }]);
    assert.deepEqual(asClaudeTool("exec", { command: "ls" }), ["Bash", { command: "ls" }]);
    assert.deepEqual(asClaudeTool("alexein__memory_add", { items: [] }), ["alexein__memory_add", { items: [] }]);
  });

  it("reads what the script prints, and nothing else", () => {
    assert.equal(contextOf('{"additionalContext":"x"}'), "x");
    assert.equal(contextOf("not json"), "");
    assert.equal(reasonOf('{"decision":"block","reason":"look"}'), "look");
    assert.equal(reasonOf(""), "");
  });

  it("finds the last reply's text", () => {
    assert.equal(lastReply([{ role: "assistant", content: "a" }, { role: "user", content: "b" }]), "a");
    assert.equal(lastReply([{ role: "assistant", content: [{ type: "text", text: "x" }, { type: "tool_use" }] }]), "x");
    assert.equal(lastReply(undefined), "");
  });

  it("carries the hooks script with an OpenClaw host: its sign-in, its commands, and no browser opened by itself", async () => {
    const { HOSTS } = await import(SCRIPT);
    assert.equal(HOSTS.openclaw.client, "openclaw");
    assert.equal(HOSTS.openclaw.commands, "/alexein ");
    assert.equal(HOSTS.openclaw.away, true);
  });
});
