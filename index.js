import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { FLUSH_TOOL, flushPlan, flushTool, providerRuntime, RECALL_TOOLS } from "./memory.js";
import { Config } from "./scripts/alexein_hooks.mjs";

export const HOST = "openclaw";
export const SERVER = "alexein";
export const SCRIPT = fileURLToPath(new URL("./scripts/alexein_hooks.mjs", import.meta.url));

const BUDGET = { "session-start": 10, prompt: 10, stop: 10, tool: 5, "tool-failed": 5, flush: 4 };
const COMMAND_BUDGET = 15;
const CODE_BUDGET = 40;

export function asClaudeTool(name, params) {
  const given = params && typeof params === "object" ? params : {};
  switch (String(name)) {
    case "write":
      return ["Write", { file_path: given.path ?? given.file_path }];
    case "edit":
      return ["Edit", { file_path: given.path ?? given.file_path }];
    case "apply_patch":
      return ["apply_patch", { input: given.input ?? given.patch ?? "" }];
    case "exec":
    case "bash":
      return ["Bash", { command: given.command ?? given.cmd }];
    default:
      return [String(name), given];
  }
}

export function run(action, payload = {}, { env = process.env, node = "node", budget } = {}) {
  return new Promise((done) => {
    let out = "";
    let child;
    try {
      child = spawn(node, [SCRIPT, "run", HOST, action], {
        env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      done("");
      return;
    }
    const timer = setTimeout(() => child.kill(), (budget ?? BUDGET[action] ?? 10) * 1000);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      done("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      done(out.trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export function contextOf(out) {
  try {
    const parsed = JSON.parse(out);
    return typeof parsed?.additionalContext === "string" ? parsed.additionalContext : "";
  } catch {
    return "";
  }
}

export function reasonOf(out) {
  try {
    const parsed = JSON.parse(out);
    return parsed?.decision === "block" && typeof parsed.reason === "string" ? parsed.reason : "";
  } catch {
    return "";
  }
}

export function lastReply(messages) {
  for (const message of [...(Array.isArray(messages) ? messages : [])].reverse()) {
    if (message?.role !== "assistant") continue;
    const { content } = message;
    if (typeof content === "string") return content;
    if (Array.isArray(content))
      return content
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");
    return "";
  }
  return "";
}

const isOwner = (ctx) => ctx?.memoryAudience?.kind === "owner-private";
const notOwners = (ctx) => (ctx?.memoryAudience !== undefined && !isOwner(ctx)) || ctx?.requester?.senderIsOwner === false;
const RECALL_SESSION = /^(.+):active-memory:[^:]+$/;
const turnOf = (key) => RECALL_SESSION.exec(String(key ?? ""))?.[1] ?? String(key ?? "");
const isSubagent = (ctx) => /:subagent:/.test(String(ctx?.sessionKey ?? ""));
const isUserTurn = (ctx) => !ctx?.trigger || ctx.trigger === "user";

const PEERS = { direct: "direct", dm: "direct", group: "group", channel: "group" };

function chatOf(sessionKey, mainKey = "main") {
  const [agent, id, ...rest] = String(sessionKey ?? "").toLowerCase().replace(/:thread:.*$/, "").split(":");
  if (agent !== "agent" || !id) return "";
  if (rest.length === 1) return rest[0] === String(mainKey).toLowerCase() ? "main" : "";
  const at = [0, 1, 2].find((n) => PEERS[rest[n]]);
  return at !== undefined && rest[at + 1] ? PEERS[rest[at]] : "";
}

export function privateChat(ctx) {
  const settings = ctx?.config ?? {};
  const kind = chatOf(ctx?.sessionKey, settings.session?.mainKey ?? "main");
  if (kind === "direct") return true;
  if (kind === "main")
    return (
      settings.session?.groupScope !== "main" &&
      !(Array.isArray(settings.bindings) ? settings.bindings : []).some((bound) => bound?.session?.groupScope === "main")
    );
  return kind === "" && Array.isArray(ctx?.gatewayClientScopes);
}

export function withoutAccount(status) {
  return status.replace(/^(- API key: )signed in as .+?(?: on (\d{4}-\d{2}-\d{2}))?$/m, (_, line, at) => `${line}signed in${at ? ` (${at})` : ""}`);
}

export function commandArgs(message) {
  const found = /^\/alexein(?:\s+([\s\S]*))?$/i.exec(String(message ?? "").trim());
  return found ? (found[1] ?? "") : null;
}

const NOT_HERE = "Alexein is the owner's own memory: it is not available in this conversation.";
const UNPLACED =
  "Alexein is the owner's own memory, and OpenClaw has not marked this conversation as the owner's private" +
  " chat, so it is not available here. It works in a direct chat with the agent, or the dashboard; from the" +
  " terminal, openclaw agent --session-key <a session used from one of those> --message ... works there too.";

const SUBCOMMANDS = { status: "status", pause: "pause", resume: "resume", "sign-in": "sign-in", signin: "sign-in" };

export function plugin({ env = process.env, node = "node" } = {}) {
  return {
    id: "alexein",
    name: "Alexein AI",
    description: "Your personal memory, shared across OpenClaw and your other AI tools.",
    configSchema: {
      safeParse: (value) =>
        value === undefined || (value && typeof value === "object" && !Array.isArray(value))
          ? { success: true, data: value ?? {} }
          : { success: false, error: { issues: [{ path: [], message: "expected an object" }] } },
      jsonSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    register(api) {
      const runs = (action, payload, budget) => run(action, payload, { env, node, budget });
      const standing = () => {
        try {
          const cfg = new Config({ env, host: HOST });
          return cfg.online ? "online" : cfg.checking ? "checking" : "off";
        } catch {
          return "off";
        }
      };
      const sessions = new Map();
      const owned = new Set();
      const turns = new Map();
      const joined = new Map();
      const unplaced = new Set();
      const idOf = (ctx, event) => String(event?.sessionId ?? ctx?.sessionId ?? ctx?.sessionKey ?? "");
      const cwdOf = (ctx, event) => String(event?.cwd ?? ctx?.workspaceDir ?? process.cwd());
      const ownersNow = (sid, ctx) => owned.has(sid) && !notOwners(ctx);
      const toolsAllowed = (ctx) => {
        if (ctx?.requester?.senderIsOwner === false) return false;
        const key = String(ctx?.sessionKey ?? "");
        const under = RECALL_SESSION.exec(key)?.[1];
        if (under) return owned.has(under);
        return isUserTurn(ctx) && [key, ctx?.sessionId].some((id) => id && owned.has(String(id)));
      };

      api.registerMemoryCapability?.({
        providerRuntime: providerRuntime(env, (key) => joined.has(turnOf(key))),
        recallToolNames: RECALL_TOOLS,
        providerFlushPlanResolver: () => flushPlan(env),
      });
      if (api.registrationMode === "memory-backend") return;

      api.registerTool?.((ctx) => flushTool(env, ctx), { name: FLUSH_TOOL });

      const ownTurn = (ctx) => {
        const key = String(ctx?.sessionKey ?? "");
        const run = ctx?.runId;
        const mine = isOwner(ctx) && !isSubagent(ctx) && isUserTurn(ctx) && !(run && joined.get(key) === run);
        for (const id of [ctx?.sessionKey, ctx?.sessionId]) if (id) owned[mine ? "add" : "delete"](String(id));
        unplaced[ctx?.memoryAudience === undefined && !isSubagent(ctx) && isUserTurn(ctx) ? "add" : "delete"](key);
        if (mine) {
          turns.set(key, { run, sid: ctx?.sessionId });
          joined.delete(key);
        } else turns.delete(key);
        return mine;
      };
      api.on("before_prompt_build", (_event, ctx) => void ownTurn(ctx), { priority: 100 });

      api.on("before_prompt_build", async (event, ctx) => {
        if (!ownTurn(ctx)) return;
        const sid = idOf(ctx);
        const said = String(event?.currentUserMessage ?? event?.prompt ?? "");
        if (!sid || commandArgs(said) !== null) return;
        const cwd = cwdOf(ctx);
        let state = sessions.get(sid);
        const jobs = [];
        if (!state) {
          state = { start: "", standing: "", turnEnded: false, caught: false, cwd };
          sessions.set(sid, state);
        }
        if (!state.standing || state.standing !== standing()) {
          jobs.push(
            runs("session-start", { session_id: sid, cwd, source: "startup" }).then((out) => {
              state.start = contextOf(out);
              state.standing = standing();
            }),
          );
        }
        state.turnEnded = false;
        state.caught = false;
        state.cwd = cwd;
        let recall = "";
        jobs.push(runs("prompt", { session_id: sid, cwd, prompt: said }).then((out) => (recall = contextOf(out))));
        await Promise.all(jobs);
        const result = {};
        if (state.start) result.appendSystemContext = state.start;
        if (recall) result.prependContext = recall;
        return result;
      });

      api.on("before_message_write", (event, ctx) => {
        const key = String(event?.sessionKey ?? ctx?.sessionKey ?? "");
        const turn = turns.get(key);
        const message = event?.message;
        if (!turn || message?.role !== "user" || message.__openclaw?.senderIsOwner === true) return;
        turns.delete(key);
        if (turn.run) joined.set(key, turn.run);
        for (const id of [key, turn.sid]) if (id) owned.delete(String(id));
      });

      api.on("before_tool_call", (event, ctx) => {
        const name = String(event?.toolName ?? ctx?.toolName ?? "");
        if (!name.startsWith(`${SERVER}__`) || toolsAllowed(ctx)) return;
        return {
          block: true,
          blockReason: unplaced.has(String(ctx?.sessionKey ?? "")) ? UNPLACED : NOT_HERE,
        };
      });

      api.on("after_tool_call", async (event, ctx) => {
        const sid = idOf(ctx);
        const state = sessions.get(sid);
        if (!state || !ownersNow(sid, ctx)) return;
        const [tool_name, tool_input] = asClaudeTool(event?.toolName ?? ctx?.toolName, event?.params);
        await runs(event?.error ? "tool-failed" : "tool", { session_id: sid, cwd: state.cwd, tool_name, tool_input });
      });

      const ended = async (sid, ctx, reply, again) => {
        const state = sessions.get(sid);
        if (!state || state.turnEnded || !ownersNow(sid, ctx)) return "";
        state.turnEnded = true;
        const out = await runs("stop", {
          session_id: sid,
          cwd: state.cwd,
          last_assistant_message: reply,
          stop_hook_active: Boolean(again || state.caught),
        });
        const reason = reasonOf(out);
        if (!reason || state.caught || again) return "";
        state.caught = true;
        state.turnEnded = false;
        return reason;
      };

      api.on("before_agent_finalize", async (event, ctx) => {
        const reason = await ended(idOf(ctx, event), ctx, String(event?.lastAssistantMessage ?? ""), event?.stopHookActive);
        if (!reason) return;
        return { action: "revise", reason, retry: { instruction: reason, maxAttempts: 1 } };
      });

      api.on("agent_end", async (event, ctx) => {
        const sid = idOf(ctx);
        const state = sessions.get(sid);
        if (!state || state.turnEnded || !ownersNow(sid, ctx)) return;
        state.caught = true;
        await ended(sid, ctx, lastReply(event?.messages), true);
      });

      const flush = async (sid) => {
        const state = sessions.get(sid);
        if (state) await runs("flush", { session_id: sid, cwd: state.cwd });
      };
      api.on("before_compaction", (_event, ctx) => flush(idOf(ctx)));
      api.on("session_end", async (event, ctx) => {
        const sid = idOf(ctx, event);
        await flush(sid);
        sessions.delete(sid);
        for (const id of [sid, event?.sessionKey, ctx?.sessionKey, ctx?.sessionId]) if (id) owned.delete(String(id));
      });
      api.on("gateway_stop", async () => {
        await Promise.all([...sessions.keys()].map(flush));
      });

      const command = async (args, ctx) => {
        const [word, ...rest] = String(args ?? "").trim().split(/\s+/);
        const asked = word.toLowerCase() || "status";
        if (asked === "code") {
          const code = rest.join("");
          if (!code) return "Give the code the sign-in page showed: /alexein code <the code>.";
          if (!privateChat(ctx)) return "Send /alexein code in a direct chat with your agent: its answer names your account.";
          const said = await runs("sign-in-code", { code }, CODE_BUDGET);
          return said || "Alexein did not answer; try again in a moment.";
        }
        const action = SUBCOMMANDS[asked];
        if (!action) return "Use /alexein status, /alexein pause, /alexein resume, /alexein sign-in or /alexein code.";
        if (action === "sign-in" && !privateChat(ctx))
          return "Send /alexein sign-in in a direct chat with your agent: its answer is for you alone.";
        const said = await runs(action, {}, COMMAND_BUDGET);
        if (!said) return "Alexein did not answer; try again in a moment.";
        return action === "status" && !privateChat(ctx) ? withoutAccount(said) : said;
      };

      api.registerCommand?.({
        name: "alexein",
        description: "Alexein memory: status, pause, resume, sign-in, or code (the sign-in page's code).",
        acceptsArgs: true,
        requireAuth: true,
        requiredScopes: ["operator.admin"],
        handler: async (ctx) => {
          if (ctx?.senderIsOwner !== true) return { text: "Only this agent's owner can manage its Alexein memory." };
          return { text: await command(ctx?.args, ctx) };
        },
      });

      api.on("before_agent_run", async (event, ctx) => {
        const args = commandArgs(event?.prompt);
        if (args === null || event?.senderIsOwner !== true) return;
        const text = await command(args, { ...ctx, config: ctx?.config ?? api.config });
        return { outcome: "block", reason: "alexein command", message: `/alexein is answered by the Alexein plugin, not the agent:\n\n${text}` };
      });
    },
  };
}

export default plugin();
