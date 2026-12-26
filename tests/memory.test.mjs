// OpenClaw's own memory features through the plugin: the provider runtime OpenClaw reads memory
// through, the flush before compaction, and its tool, against a stand-in API on 127.0.0.1.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { plugin } from "../index.js";
import { bounded, FLUSH_TOOL, flushBody, flushPlan, flushTool, hitsOf, KNOWN, mayRead, providerRuntime, RECALL_TOOLS } from "../memory.js";
import { fakeApi, fakeApi$, KEY, scratch, SEARCH, turn } from "./helpers.mjs";

const OPENED = {
  memory: { type: "fact", ref: "r2", text: "The billing invoices use MySQL.\nChosen in March.\nKept since." },
  sources: [{ type: "excerpt", ref: "e9", text: "We will use MySQL for invoices.", date: "2026-03-02T10:00:00Z" }],
};

const owner = (agentId = "main") => ({ kind: "session", sessionKey: "agent:main:s1", sandboxed: false, audience: { kind: "owner-private", agentId } });
const callerOf = (authority, assertCurrent = () => {}) => ({ authority, assertCurrent });

let api;
let world;
let home;

async function reader(authority, options = {}) {
  const { provider } = await providerRuntime(world.env).open({ agentId: "main", context: callerOf(authority, options.assertCurrent) });
  return provider;
}

beforeEach(() => {
  // The hooks' settings file is read from the home directory: the scratch one, never the real one.
  home = process.env.HOME;
});

afterEach(async () => {
  process.env.HOME = home;
  if (api) await api.close();
  api = null;
  await world?.remove();
});

async function start(answers = {}, options = {}) {
  await world?.remove();
  api = await fakeApi({ "POST /v2/memory/open": [[200, OPENED]], ...answers });
  world = scratch(api, options);
  process.env.HOME = world.home;
}

describe("what the memory slot registers", () => {
  beforeEach(() => start());

  it("a provider runtime, the memory tools for Active Memory, the flush, and the flush's tool", async () => {
    const oc = fakeApi$();
    plugin({ env: world.env }).register(oc.api);
    const [capability] = oc.capabilities;
    assert.equal(typeof capability.providerRuntime.open, "function");
    assert.deepEqual(capability.recallToolNames, ["alexein__memory_search", "alexein__memory_open"]);
    assert.equal(typeof capability.providerFlushPlanResolver, "function");
    assert.deepEqual(oc.tools.map((t) => t.options), [{ name: FLUSH_TOOL }]);
    const declared = JSON.parse(fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    assert.deepEqual(declared.contracts.tools, [FLUSH_TOOL]);
  });

  it("only the provider runtime when OpenClaw loads it as a memory backend", () => {
    const oc = fakeApi$("memory-backend");
    plugin({ env: world.env }).register(oc.api);
    assert.equal(typeof oc.capabilities[0].providerRuntime.open, "function");
    assert.deepEqual(oc.tools, []);
  });

  it("declares what it can do: memory search, no pages, no automatic candidates, no writes", async () => {
    const provider = await reader(owner());
    assert.deepEqual(provider.capabilities, { sources: ["memory"], pagination: false, candidates: [], projectFilter: false });
    assert.equal(provider.store, undefined);
    assert.equal(provider.candidates, undefined);
  });
});

describe("search", () => {
  beforeEach(() => start());

  it("asks Alexein with the hooks' key and gives each memory with its ref", async () => {
    const page = await (await reader(owner())).search({ query: "Which database do invoices use?", maxResults: 1 });
    assert.deepEqual(page.hits, [
      {
        reference: { providerId: "alexein", id: "r1" },
        excerpt: "Prefers tabs over spaces.",
        source: "memory",
        citations: [{ label: "Alexein memory" }],
      },
    ]);
    const search = api.requests.find((r) => r.route === "POST /v2/memory/search");
    assert.deepEqual(search.body, { query: "Which database do invoices use?" });
    assert.equal(search.headers.authorization, `Bearer ${KEY}`);
    assert.equal(search.headers["x-alexein-user"], "me");
    assert.match(search.headers["user-agent"], /^alexein-openclaw\//);
  });

  it("keeps a line with no ref of its own, memory's answer to the question, with a reference made from its text", async () => {
    await api.close();
    const worked = { type: "known", text: "The billing invoices database is MySQL.", ref: null };
    await start({ "POST /v2/memory/search": [[200, { query: "q", memories: [worked, { type: "known", text: "Short answers." }, ...SEARCH.memories] }]] });
    const provider = await reader(owner());
    const page = await provider.search({ query: "What database do the invoices use?" });
    assert.equal(page.hits.length, 4);
    const [first, second] = page.hits;
    assert.equal(first.excerpt, worked.text);
    assert.match(first.reference.id, new RegExp(`^${KNOWN}[0-9a-f]{16}$`));
    assert.notEqual(second.reference.id, first.reference.id);
    assert.deepEqual((await provider.search({ query: "again" })).hits[0].reference, first.reference);
    // It was given whole: opening it again asks Alexein nothing.
    assert.deepEqual(await provider.get({ reference: first.reference }), { status: "not_found" });
    assert.ok(!api.routes().includes("POST /v2/memory/open"));
  });

  it("asks for the quick search, the default, when told words alone will do, and never sends a secret", async () => {
    await (await reader(owner())).search({ query: "deploy with token=abcdef0123456789", lexicalOnly: true });
    const search = api.requests.find((r) => r.route === "POST /v2/memory/search");
    assert.deepEqual(search.body, { query: "deploy with token=[secret]" });
  });

  it("finds nothing above a minimum score, since Alexein gives none, and asks for nothing", async () => {
    const page = await (await reader(owner())).search({ query: "anything", minScore: 0.3 });
    assert.deepEqual(page.hits, []);
    assert.match(page.warning, /without scores/);
    assert.ok(!api.routes().includes("POST /v2/memory/search"));
  });

  it("answers the Gateway's admins, and no other operator", async () => {
    const page = await (await reader({ kind: "operator", scopes: ["operator.admin"] })).search({ query: "invoices" });
    assert.equal(page.hits.length, 2);
    const other = await reader({ kind: "operator", scopes: ["operator.read", "operator.write"] });
    await assert.rejects(other.search({ query: "invoices" }), /owner's own memory/);
  });

  for (const [label, authority] of [
    ["a group or a chat with someone else", { kind: "session", sessionKey: "agent:main:g1", sandboxed: false, audience: { kind: "conversation", agentId: "main", sessionKey: "agent:main:g1", sessionId: "g1" } }],
    ["a session with no audience", { kind: "session", sessionKey: "agent:main:x", sandboxed: false }],
    ["the owner of another agent", owner("other")],
    ["a host operation", { kind: "host", operation: "status" }],
  ]) {
    it(`refuses ${label}, and asks Alexein nothing`, async () => {
      const provider = await reader(authority);
      await assert.rejects(provider.search({ query: "invoices" }), /owner's own memory/);
      await assert.rejects(provider.get({ reference: { providerId: "alexein", id: "r2" } }), /owner's own memory/);
      assert.deepEqual(api.requests, []);
    });
  }

  it("stops before asking when the caller is no longer current", async () => {
    const provider = await reader(owner(), {
      assertCurrent: () => {
        throw new Error("revoked");
      },
    });
    await assert.rejects(provider.search({ query: "invoices" }), /revoked/);
    assert.ok(!api.routes().includes("POST /v2/memory/search"));
  });

  it("fails, never an empty answer, when Alexein does not answer", async () => {
    await api.close();
    await start({ "POST /v2/memory/search": [[500, { error: "down" }]] });
    await assert.rejects((await reader(owner())).search({ query: "invoices" }), /HTTP 500 to \/v2\/memory\/search: down/);
  });

  it("fails when not signed in, and sends nothing", async () => {
    await api.close();
    await start({}, { key: false });
    await assert.rejects((await reader(owner())).search({ query: "invoices" }), /not signed in/);
    assert.deepEqual(api.requests, []);
  });
});

describe("get", () => {
  beforeEach(() => start());

  it("opens a memory by its ref, with what it was learned from as citations", async () => {
    const reference = { providerId: "alexein", id: "r2" };
    const got = await (await reader(owner())).get({ reference });
    assert.equal(got.status, "ok");
    assert.equal(got.text, OPENED.memory.text);
    assert.deepEqual(got.reference, reference);
    assert.deepEqual(got.citations, [
      { label: "Alexein memory" },
      { label: "Alexein memory, 2026-03-02", reference: { providerId: "alexein", id: "e9" } },
    ]);
    assert.deepEqual(api.requests.find((r) => r.route === "POST /v2/memory/open").body, { ref: "r2" });
  });

  it("reads within the lines asked for", async () => {
    const got = await (await reader(owner())).get({ reference: { providerId: "alexein", id: "r2" }, from: 2, lines: 1 });
    assert.equal(got.text, "Chosen in March.");
    assert.equal(got.truncated, true);
    assert.equal(got.nextFrom, 3);
  });

  it("says not found for a ref that names none of this person's memories", async () => {
    await api.close();
    await start({ "POST /v2/memory/open": [[404, { error: "unknown" }]] });
    assert.deepEqual(await (await reader(owner())).get({ reference: { providerId: "alexein", id: "zz" } }), { status: "not_found" });
  });

  it("fails on any other answer", async () => {
    await api.close();
    await start({ "POST /v2/memory/open": [[503, {}]] });
    await assert.rejects((await reader(owner())).get({ reference: { providerId: "alexein", id: "r2" } }), /HTTP 503/);
  });
});

describe("health", () => {
  it("is ready signed in, for any caller, the status check's included", async () => {
    await start();
    assert.equal((await (await reader({ kind: "host", operation: "status" })).health()).status, "ready");
  });

  it("is unavailable signed out, and says how to sign in", async () => {
    await start({}, { key: false });
    const health = await (await reader({ kind: "host", operation: "status" })).health();
    assert.equal(health.status, "unavailable");
    assert.match(health.message, /\/alexein sign-in/);
  });

  it("is unavailable when Alexein refuses the key", async () => {
    await start({ "GET /v1/me": [[401, {}]] });
    const health = await (await reader(owner())).health();
    assert.equal(health.status, "unavailable");
    assert.match(health.message, /refused/);
  });

  it("is degraded while the key cannot be confirmed", async () => {
    await start({ "GET /v1/me": [[503, {}]] });
    assert.equal((await (await reader(owner())).health()).status, "degraded");
  });
});

describe("the flush before compaction", () => {
  beforeEach(async () => {
    await start();
    // A key the API has said is personal, as the session's first hook leaves it.
    await (await reader(owner())).health();
  });

  it("asks the model to save through the plugin's own tool", () => {
    const plan = flushPlan(world.env);
    assert.deepEqual(plan.persistenceToolNames, [FLUSH_TOOL]);
    assert.match(plan.prompt, /^Pre-compaction memory flush\. Save to Alexein, with alexein_flush_save/);
    assert.match(plan.prompt, /reply with NO_REPLY\.$/);
    assert.match(plan.systemPrompt, /Never save secrets/);
    assert.match(plan.prompt, /never what anyone else in the conversation said/);
    assert.equal(plan.relativePath, undefined);
  });

  it("runs no flush while nothing may be saved", () => {
    assert.equal(flushPlan({ ...world.env, ALEXEIN_CAPTURE: "false" }), null);
    assert.equal(flushPlan({ ...world.env, ALEXEIN_TOOLS_SAVE: "false" }), null);
    fs.mkdirSync(world.data, { recursive: true });
    fs.writeFileSync(path.join(world.data, "paused"), "now\n");
    assert.equal(flushPlan(world.env), null);
    const { ALEXEIN_API_KEY: _key, ...signedOut } = world.env;
    assert.equal(flushPlan(signedOut), null);
  });
});

describe("the flush's tool", () => {
  const flushCtx = (over = {}) => ({
    agentId: "main",
    sessionKey: "agent:main:s1:flush",
    memoryFlush: { flushId: "f1" },
    memoryAudience: { kind: "owner-private", agentId: "main" },
    ...over,
  });

  beforeEach(() => start());

  it("exists only in the owner's own flush turn", () => {
    assert.equal(flushTool(world.env, { ...flushCtx(), memoryFlush: undefined }), null);
    assert.equal(flushTool(world.env, flushCtx({ memoryAudience: { kind: "conversation", agentId: "main", sessionKey: "k", sessionId: "s" } })), null);
    assert.equal(flushTool(world.env, flushCtx({ memoryAudience: undefined })), null);
    assert.equal(flushTool(world.env, flushCtx({ agentId: "other" })), null);
    assert.equal(flushTool(world.env, flushCtx()).name, FLUSH_TOOL);
  });

  it("saves each fact as a note of this flush, and the same facts again as the same items", async () => {
    const tool = flushTool(world.env, flushCtx());
    const out = await tool.execute("c1", { items: ["Prefers MySQL for invoices.", " ", "Uses api_key=abc123secret here."] });
    assert.deepEqual(out.details, { saved: 2 });
    await tool.execute("c2", { items: ["Prefers MySQL for invoices.", "Uses api_key=abc123secret here."] });
    const adds = api.requests.filter((r) => r.route === "POST /v2/memory/add");
    assert.equal(adds.length, 2);
    const [item, secret] = adds[0].body.items;
    assert.deepEqual(item, {
      id: item.id,
      kind: "note",
      text: "Prefers MySQL for invoices.",
      session: "openclaw-flush-f1",
      role: "assistant",
      author: { name: "OpenClaw" },
      metadata: { app: "openclaw" },
    });
    assert.match(item.id, /^openclaw-flush-f1:[0-9a-f]{16}$/);
    assert.equal(secret.text, "Uses api_key=[secret] here.");
    assert.equal(adds[0].body.redact, true);
    assert.deepEqual(adds[1].body, adds[0].body);
    assert.equal(adds[1].headers["idempotency-key"], adds[0].headers["idempotency-key"]);
  });

  it("saves nothing once paused or with saving off, after the flush began", async () => {
    const tool = flushTool(world.env, flushCtx());
    fs.mkdirSync(world.data, { recursive: true });
    fs.writeFileSync(path.join(world.data, "paused"), "now\n");
    await assert.rejects(tool.execute("c1", { items: ["A fact."] }), /paused/);
    fs.rmSync(path.join(world.data, "paused"));
    await assert.rejects(flushTool({ ...world.env, ALEXEIN_CAPTURE: "false" }, flushCtx()).execute("c1", { items: ["A fact."] }), /saving is off/);
    assert.ok(!api.routes().includes("POST /v2/memory/add"));
  });

  it("fails, so the flush is not counted as saved, when nothing could be", async () => {
    const tool = flushTool(world.env, flushCtx());
    await assert.rejects(tool.execute("c1", { items: [] }), /Nothing to save/);
    await api.close();
    await start({ "POST /v2/memory/add": [[500, {}]] });
    await assert.rejects(flushTool(world.env, flushCtx()).execute("c1", { items: ["A fact."] }), /HTTP 500/);
  });
});

describe("Active Memory's recall", () => {
  beforeEach(() => start());

  it("may call the memory tools in its own session under the owner's turn, and nowhere else", async () => {
    const oc = fakeApi$();
    plugin({ env: world.env }).register(oc.api);
    // Another plugin's prompt hook can run before this plugin's lookup is done: the turn is marked
    // the owner's first.
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, turn("s1"));
    const call = (sessionKey) =>
      oc.hooks.before_tool_call({ toolName: RECALL_TOOLS[0], params: {} }, { sessionKey, sessionId: "r1", toolName: RECALL_TOOLS[0] });
    assert.equal(call("agent:main:s1:active-memory:a1b2"), undefined);
    assert.equal(call("agent:main:g1:active-memory:a1b2").block, true);
    assert.equal(call("agent:main:s1:active-memory:a1b2:x").block, true);
    // Someone else's turn in the same session: its recall is refused.
    await oc.hooks.before_prompt_build({ prompt: "hi", currentUserMessage: "hi", messages: [] }, turn("s1", { audience: "conversation" }));
    assert.equal(call("agent:main:s1:active-memory:e5f6").block, true);
  });
});

describe("pieces", () => {
  it("reads who may read", () => {
    assert.equal(mayRead(callerOf(owner()), "main"), true);
    assert.equal(mayRead(callerOf({ kind: "operator", scopes: ["operator.admin"] }), "main"), true);
    assert.equal(mayRead(callerOf({ kind: "operator", scopes: ["operator.read"] }), "main"), false);
    assert.equal(mayRead(callerOf({ kind: "operator", scopes: [] }), "main"), false);
    assert.equal(mayRead(callerOf({ kind: "host", operation: "status" }), "main"), false);
    assert.equal(mayRead(undefined, "main"), false);
  });

  it("keeps the memories that have text, best first, as many as asked", () => {
    const answer = { memories: [...SEARCH.memories, { type: "known", text: "No ref." }, { ref: "r3", text: " " }] };
    const ids = hitsOf(answer).map((h) => h.reference.id);
    assert.deepEqual(ids.slice(0, 2), ["r1", "r2"]);
    assert.equal(ids.length, 3);
    assert.ok(ids[2].startsWith(KNOWN));
    assert.deepEqual(hitsOf(answer, 1).map((h) => h.reference.id), ["r1"]);
    assert.deepEqual(hitsOf(null), []);
  });

  it("cuts a text to the lines asked for", () => {
    assert.deepEqual(bounded("a\nb\nc", undefined, undefined), { text: "a\nb\nc" });
    assert.deepEqual(bounded("a\nb\nc", 2, undefined), { text: "b\nc", from: 2, lines: 2 });
    assert.deepEqual(bounded("a\nb\nc", 1, 2), { text: "a\nb", from: 1, lines: 2, truncated: true, nextFrom: 3 });
    assert.deepEqual(bounded("a\nb\nc", 5, 2), { text: "", from: 5, lines: 0 });
  });

  it("makes a flush's items from its id and each text", () => {
    const one = flushBody("f1", ["x"]).items[0].id;
    assert.equal(flushBody("f1", ["x"]).items[0].id, one);
    assert.notEqual(flushBody("f2", ["x"]).items[0].id, one);
  });
});
