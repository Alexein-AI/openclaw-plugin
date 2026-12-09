// The command through OpenClaw's own command handling, which decides what a plugin's handler is
// told: run when OpenClaw is installed beside the plugin (`npm install --no-save openclaw`), skipped
// otherwise. The hooks script runs for real against a stand-in API on 127.0.0.1.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { plugin } from "../index.js";
import { fakeApi, fakeApi$, scratch } from "./helpers.mjs";

const openclaw = await import("openclaw/plugin-sdk/plugin-runtime").catch(() => null);

let api;
let world;

beforeEach(async () => {
  api = await fakeApi();
  world = scratch(api);
});

afterEach(async () => {
  openclaw?.clearPluginCommands();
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

describe("in OpenClaw", { skip: !openclaw && "OpenClaw is not installed" }, () => {
  it("answers the owner in a direct chat", async () => {
    const out = await send("status", { channel: "telegram", senderId: "42", senderIsOwner: true, sessionKey: "agent:main:telegram:direct:42" });
    assert.match(out.text, /Alexein for OpenClaw/);
  });

  it("answers the owner on the dashboard", async () => {
    const out = await send("status", { channel: "webchat", senderIsOwner: true, gatewayClientScopes: ["operator.admin"], sessionKey: "agent:main:dashboard:0b1c" });
    assert.match(out.text, /Alexein for OpenClaw/);
  });

  it("refuses anyone else, on a chat surface or the Gateway", async () => {
    for (const sender of [
      { channel: "telegram", senderId: "7", senderIsOwner: false, sessionKey: "agent:main:main" },
      { channel: "webchat", senderIsOwner: false, gatewayClientScopes: ["operator.write"], sessionKey: "agent:main:dashboard:0b1c" },
    ]) {
      const out = await send("pause", sender);
      assert.doesNotMatch(out.text, /paus/i);
    }
    assert.ok(!fs.existsSync(path.join(world.data, "paused")));
  });

  it("sends the owner to a direct chat for the sign-in, from a group", async () => {
    const out = await send("sign-in", { channel: "telegram", senderId: "42", senderIsOwner: true, sessionKey: "agent:main:telegram:group:-100" });
    assert.match(out.text, /direct chat/);
  });
});
