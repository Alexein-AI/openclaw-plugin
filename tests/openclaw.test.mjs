// The command through OpenClaw's own command handling, which decides what a plugin's handler is
// told, and a message joining the owner's turn through OpenClaw's own message-write hook: run when
// OpenClaw is installed beside the plugin (`npm install --no-save openclaw`), each skipped otherwise.
// The hooks script runs for real against a stand-in API on 127.0.0.1.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { plugin } from "../index.js";
import { fakeApi, fakeApi$, scratch, turn } from "./helpers.mjs";

const openclaw = await import("openclaw/plugin-sdk/plugin-runtime").catch(() => null);
const hooks = await import("openclaw/plugin-sdk/hook-runtime").catch(() => null);
const harness = await import("openclaw/plugin-sdk/agent-harness-runtime").catch(() => null);
const skip = !(openclaw && hooks && harness) && "OpenClaw is not installed beside the plugin, so this did not run: npm install --no-save openclaw";

let api;
let world;

beforeEach(async () => {
  api = await fakeApi();
  world = scratch(api);
});

afterEach(async () => {
  openclaw?.clearPluginCommands();
  hooks?.resetGlobalHookRunner();
  await api.close();
  await world.remove();
});

/** `/alexein <args>` as OpenClaw runs it for a sender. */
async function send(args, sender) {
  const oc = fakeApi$("full");
  plugin({ env: world.env }).register(oc.api);
  openclaw.clearPluginCommands();
  assert.deepEqual(openclaw.registerPluginCommand("alexein", oc.commands[0]), { ok: true });
  const body = `/alexein ${args}`;
  const matched = openclaw.matchPluginCommand(body, { channel: sender.channel });
  return openclaw.executePluginCommand({ command: matched.command, args: matched.args, commandBody: body, config: {}, isAuthorizedSender: true, ...sender });
}

describe("in OpenClaw", () => {
  it("answers the owner in a direct chat", { skip }, async () => {
    const out = await send("status", { channel: "telegram", senderId: "42", senderIsOwner: true, sessionKey: "agent:main:telegram:direct:42" });
    assert.match(out.text, /Alexein for OpenClaw/);
  });

  it("answers the owner on the dashboard", { skip }, async () => {
    const out = await send("status", { channel: "webchat", senderIsOwner: true, gatewayClientScopes: ["operator.admin"], sessionKey: "agent:main:dashboard:0b1c" });
    assert.match(out.text, /Alexein for OpenClaw/);
  });

  it("refuses anyone else, on a chat surface or the Gateway", { skip }, async () => {
    for (const sender of [
      { channel: "telegram", senderId: "7", senderIsOwner: false, sessionKey: "agent:main:main" },
      { channel: "webchat", senderIsOwner: false, gatewayClientScopes: ["operator.write"], sessionKey: "agent:main:dashboard:0b1c" },
    ]) {
      const out = await send("pause", sender);
      assert.doesNotMatch(out.text, /paus/i);
    }
    assert.ok(!fs.existsSync(path.join(world.data, "paused")));
  });

  it("sends the owner to a direct chat for the sign-in, from a group", { skip }, async () => {
    const out = await send("sign-in", { channel: "telegram", senderId: "42", senderIsOwner: true, sessionKey: "agent:main:telegram:group:-100" });
    assert.match(out.text, /direct chat/);
  });

  it("ends the owner's hold on a turn another sender's message joins, as OpenClaw writes it", { skip }, async () => {
    const oc = fakeApi$("full");
    plugin({ env: world.env }).register(oc.api);
    hooks.initializeGlobalHookRunner({
      hooks: [],
      typedHooks: [{ pluginId: "alexein", hookName: "before_message_write", handler: oc.hooks.before_message_write, priority: 0, source: "test" }],
      plugins: [{ id: "alexein", status: "loaded" }],
    });
    const sessionKey = "agent:main:main";
    await oc.hooks.before_prompt_build({ prompt: "short", currentUserMessage: "short", messages: [] }, { ...turn("s1", { sessionKey }), runId: "a" });
    const memoryTool = () => oc.hooks.before_tool_call({ toolName: "alexein__memory_search", params: {} }, { sessionId: "s1", sessionKey, trigger: "user", runId: "a" });
    // A message as OpenClaw carries its sender over to the transcript.
    const write = (meta) => {
      const content = "which database do the billing invoices use?";
      const message = harness.restorePreparedUserTurnOperationalMetaForRuntime({
        runtimeMessage: { role: "user", content },
        preparedMessage: { role: "user", content, __openclaw: meta, provenance: { kind: "external_user" } },
      });
      return harness.runAgentHarnessBeforeMessageWriteHook({ message, agentId: "main", sessionKey });
    };
    write({ senderIsOwner: true, senderId: "gateway-owner" });
    assert.equal(memoryTool(), undefined);
    write({ senderId: "gateway-owner" });
    assert.equal(memoryTool().block, true);
  });
});
