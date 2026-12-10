// What the tests share: a stand-in for Alexein's API on 127.0.0.1 that keeps each request and
// answers by route, and a scratch home for the hooks script's state. The script runs for real, as
// OpenClaw runs it; nothing beyond this computer is reached, and no browser is ever opened.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const KEY = "tm_testkey_0123456789abcdef";

export const SEARCH = {
  query: "q",
  memories: [
    { type: "known", text: "Prefers tabs over spaces.", ref: "r1" },
    { type: "fact", text: "The billing invoices use MySQL.", ref: "r2" },
  ],
  notes: [],
};
export const PROFILE = { text: "How they asked to be helped:\n- Short answers, no preamble." };

/**
 * The stand-in API. `answers` maps "METHOD /path" to a list of [status, body] given in turn (the
 * last one again once the list runs out); unknown routes answer 404. A personal key, by default.
 */
export async function fakeApi(answers = {}) {
  const routes = {
    "GET /v1/me": [[200, { kind: "key", org: "o", project: "_abcdefghij" }]],
    "POST /v2/memory/profile": [[200, PROFILE]],
    "POST /v2/memory/search": [[200, SEARCH]],
    "POST /v2/memory/add": [[202, {}]],
    ...answers,
  };
  const api = { requests: [] };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const route = `${req.method} ${req.url.split("?")[0]}`;
      api.requests.push({ route, headers: req.headers, body });
      const list = routes[route];
      const [status, answer] = list ? (list.length > 1 ? list.shift() : list[0]) : [404, { error: "no route" }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.close = () => new Promise((resolve) => server.close(resolve));
  api.routes = () => api.requests.map((r) => r.route);
  return api;
}

/** A scratch home, and the environment the script runs in: the key in ALEXEIN_API_KEY unless
 *  `key` is false, the stand-in's address, and never a browser sign-in. */
export function scratch(api, { key = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "alexein-openclaw-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ALEXEIN_API_URL: api ? api.url : "http://127.0.0.1:9",
    ALEXEIN_SIGN_IN: "0",
    CI: "1",
    ...(key ? { ALEXEIN_API_KEY: KEY } : {}),
  };
  const data = path.join(home, ".alexein", "hooks", "openclaw");
  return {
    home,
    env,
    data,
    state: (sid) => JSON.parse(fs.readFileSync(path.join(data, "sessions", `${sid}.json`), "utf8")),
    // Once the detached sender, which can still be finishing as a test ends, has let go.
    remove: async () => {
      await until(() => !fs.existsSync(path.join(data, "send.lock")), 3000);
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

/** Waits until `check()` is true, for at most `ms`. */
export async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** OpenClaw's plugin API as far as this plugin uses it: each hook's handlers run in turn, highest
 *  priority first, as OpenClaw runs them, the last answer kept; and the command, tools and memory
 *  capability it registers. */
export function fakeApi$(registrationMode = "full") {
  const hooks = {};
  const handlers = {};
  const commands = [];
  const tools = [];
  const capabilities = [];
  const api = {
    registrationMode,
    on(name, handler, options = {}) {
      (handlers[name] ??= []).push({ handler, priority: options.priority ?? 0 });
      handlers[name].sort((a, b) => b.priority - a.priority);
      const listed = handlers[name];
      hooks[name] =
        listed.length === 1
          ? handler
          : async (event, ctx) => {
              let answer;
              for (const { handler: run } of listed) answer = (await run(event, ctx)) ?? answer;
              return answer;
            };
    },
    registerCommand: (command) => commands.push(command),
    registerTool: (factory, options) => tools.push({ factory, options }),
    registerMemoryCapability: (capability) => capabilities.push(capability),
  };
  return { api, hooks, commands, tools, capabilities };
}

/** The agent context of a turn: the owner's own direct chat unless `audience` says otherwise. */
export function turn(sessionId, { audience = "owner-private", sessionKey = `agent:main:${sessionId}`, trigger = "user" } = {}) {
  const memoryAudience =
    audience === "owner-private"
      ? { kind: "owner-private", agentId: "main" }
      : audience === "conversation"
        ? { kind: "conversation", agentId: "main", sessionKey, sessionId }
        : undefined;
  return { agentId: "main", sessionId, sessionKey, workspaceDir: "/work/billing", trigger, memoryAudience };
}
