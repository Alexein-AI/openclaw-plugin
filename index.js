// Alexein for OpenClaw: the owner's own memory, in the memory slot.
//
// OpenClaw runs plugins in its Gateway and has no command hooks, so this plugin is the agent's side
// of Alexein's hooks script (`scripts/alexein_hooks.mjs`, the same file the Claude Code, Cursor,
// Copilot and Antigravity plugins carry). Each hook runs it as
// `node alexein_hooks.mjs run openclaw <action>`, with Claude Code's fields on stdin, and reads
// `{ additionalContext }` back:
//
//   before_prompt_build     a session's first turn starts it (session-start: how Alexein is used,
//                           and the owner's profile, into the system prompt); every turn's message
//                           is looked up (prompt) and what it finds goes before the message
//   before_message_write    another sender's message joining the owner's running turn ends the
//                           owner's hold on that turn
//   after_tool_call         a file changed or a command run (tool, tool-failed)
//   before_agent_finalize   the turn's reply is recorded (stop); a reply that asks what memory may
//                           hold is sent back for one more pass
//   agent_end               the same, for a harness that has no finalize step
//   before_compaction,      what the session has not sent goes (flush)
//   session_end, gateway_stop
//   before_agent_run        the owner's `/alexein ...` where OpenClaw passes it to the agent as a
//                           message (`openclaw agent --message`) is answered with no model call
//
// The memory tools are the script's own MCP server, on the same sign-in, through mcp.mjs (which
// keeps their list the same signed in or out), declared in openclaw.plugin.json with the memory
// skill. OpenClaw's own memory features (its memory search and
// status, Active Memory, the flush before compaction) read and save through memory.js.
//
// The owner's memory is theirs alone. OpenClaw decides whose each turn is, and a session the owner
// shares with others can hold turns of both. Only a turn OpenClaw marks as the owner's own
// (`memoryAudience.kind === "owner-private"`: the owner's direct chats, the CLI, the dashboard) is
// looked up or saved, and the memory tools run only while the session's current turn is one: a
// group, a channel, anyone else's turn, or an owner's turn another sender's message joined
// (OpenClaw's collaborative steering) never reads or writes it. Every hook fails quietly: a
// turn never waits on Alexein longer than the script's own budgets, and never stops on it.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { FLUSH_TOOL, flushPlan, flushTool, providerRuntime, RECALL_TOOLS } from "./memory.js";
import { Config } from "./scripts/alexein_hooks.mjs";

export const HOST = "openclaw";
/** The memory tools' server, as openclaw.plugin.json names it: its tools are `alexein__<tool>`. */
export const SERVER = "alexein";
export const SCRIPT = fileURLToPath(new URL("./scripts/alexein_hooks.mjs", import.meta.url));

/** Seconds each action may take before it is given up: the script's own budgets, and some room;
 *  all under OpenClaw's own hook budgets (15 seconds for prompt and finalize hooks). */
const BUDGET = { "session-start": 10, prompt: 10, stop: 10, tool: 5, "tool-failed": 5, flush: 4 };
const COMMAND_BUDGET = 15;
/** /alexein code: the script gives the code's exchange 30 seconds, so the key it makes is always kept. */
const CODE_BUDGET = 40;

/** OpenClaw's tools by Claude Code's names, which the script reads. */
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

/**
 * One action of the script, `payload` as its JSON input; what it printed ("" on any failure). The
 * script is run with `node` from PATH (Node.js 20 or later), as every Alexein plugin runs it.
 */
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

/** What an action handed back for the model; "" for nothing. */
export function contextOf(out) {
  try {
    const parsed = JSON.parse(out);
    return typeof parsed?.additionalContext === "string" ? parsed.additionalContext : "";
  } catch {
    return "";
  }
}

/** The reason a turn's end sends the agent back once; "" lets it end. */
export function reasonOf(out) {
  try {
    const parsed = JSON.parse(out);
    return parsed?.decision === "block" && typeof parsed.reason === "string" ? parsed.reason : "";
  } catch {
    return "";
  }
}

/** The text of the last assistant message in a turn's messages, for a harness with no finalize. */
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
/** Whether OpenClaw says of the turn a hook runs in that it is not the owner's. */
const notOwners = (ctx) => (ctx?.memoryAudience !== undefined && !isOwner(ctx)) || ctx?.requester?.senderIsOwner === false;
/** Active Memory's recall runs in a session of its own under the turn's: `<turn's key>:active-memory:<id>`. */
const RECALL_SESSION = /^(.+):active-memory:[^:]+$/;
/** The session whose turn a key's reads are for: a recall session's are its turn's. */
const turnOf = (key) => RECALL_SESSION.exec(String(key ?? ""))?.[1] ?? String(key ?? "");
/** A subagent's turns are the agent's own messages, not the owner's. */
const isSubagent = (ctx) => /:subagent:/.test(String(ctx?.sessionKey ?? ""));
/** Scheduled and heartbeat turns are not the owner talking. */
const isUserTurn = (ctx) => !ctx?.trigger || ctx.trigger === "user";

const PEERS = { direct: "direct", dm: "direct", group: "group", channel: "group" };

/** The conversation a session key names, as OpenClaw makes them: "direct" (`...:direct:<peer>`),
 *  "group" (`...:group:<id>`, `...:channel:<id>`), "main" (`agent:<id>:<main key>`), or "". */
function chatOf(sessionKey, mainKey = "main") {
  const [agent, id, ...rest] = String(sessionKey ?? "").toLowerCase().replace(/:thread:.*$/, "").split(":");
  if (agent !== "agent" || !id) return "";
  if (rest.length === 1) return rest[0] === String(mainKey).toLowerCase() ? "main" : "";
  const at = [0, 1, 2].find((n) => PEERS[rest[n]]);
  return at !== undefined && rest[at + 1] ? PEERS[rest[at]] : "";
}

/** Whether a command's answer reaches the owner alone: a direct chat; the main session, unless
 *  groups are routed into it (`groupScope: "main"`); or a Gateway client's own session, such as
 *  the dashboard's. */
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

/** A status with the account it is signed in as left out, for a chat others may read. */
export function withoutAccount(status) {
  return status.replace(/^(- API key: )signed in as .+?(?: on (\d{4}-\d{2}-\d{2}))?$/m, (_, line, at) => `${line}signed in${at ? ` (${at})` : ""}`);
}

/** What follows `/alexein` in a message that is that command; null for any other message. */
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
      /** How memory stands for the hooks, as the files the script keeps say: signed in, a key being
       *  checked, or neither. */
      const standing = () => {
        try {
          const cfg = new Config({ env, host: HOST });
          return cfg.online ? "online" : cfg.checking ? "checking" : "off";
        } catch {
          return "off";
        }
      };
      /** What each session holds between its hooks, by session id. */
      const sessions = new Map();
      /** The session keys and ids whose current turn is the owner's own. */
      const owned = new Set();
      /** By session key: the owner's latest turn there ({ run, sid }), and the run of theirs another
       *  sender's message joined. */
      const turns = new Map();
      const joined = new Map();
      /** The session keys whose current turn OpenClaw placed in no conversation (ownTurn). */
      const unplaced = new Set();
      const idOf = (ctx, event) => String(event?.sessionId ?? ctx?.sessionId ?? ctx?.sessionKey ?? "");
      const cwdOf = (ctx, event) => String(event?.cwd ?? ctx?.workspaceDir ?? process.cwd());
      /** Whether the turn a hook runs in is the owner's own, as its session's last prompt build said. */
      const ownersNow = (sid, ctx) => owned.has(sid) && !notOwners(ctx);
      const toolsAllowed = (ctx) => {
        if (ctx?.requester?.senderIsOwner === false) return false;
        const key = String(ctx?.sessionKey ?? "");
        const under = RECALL_SESSION.exec(key)?.[1];
        if (under) return owned.has(under);
        return isUserTurn(ctx) && [key, ctx?.sessionId].some((id) => id && owned.has(String(id)));
      };

      // The slot's owner: OpenClaw reads memory through Alexein, Active Memory recalls with the
      // memory tools, and the turn before compaction saves through this plugin's flush tool.
      api.registerMemoryCapability?.({
        providerRuntime: providerRuntime(env, (key) => joined.has(turnOf(key))),
        recallToolNames: RECALL_TOOLS,
        providerFlushPlanResolver: () => flushPlan(env),
      });
      // A passive memory backend load honours only the memory capability. Registering the hooks
      // starts nothing: the script runs only when a hook fires.
      if (api.registrationMode === "memory-backend") return;

      api.registerTool?.((ctx) => flushTool(env, ctx), { name: FLUSH_TOOL });

      // Decided again on every turn: a session the owner shares holds other people's turns too.
      const ownTurn = (ctx) => {
        const key = String(ctx?.sessionKey ?? "");
        const run = ctx?.runId;
        const mine = isOwner(ctx) && !isSubagent(ctx) && isUserTurn(ctx) && !(run && joined.get(key) === run);
        for (const id of [ctx?.sessionKey, ctx?.sessionId]) if (id) owned[mine ? "add" : "delete"](String(id));
        // A turn OpenClaw gave no memory audience at all: not a group's, but not a chat it knows as
        // the owner's either, such as `openclaw agent` in a session no chat has used.
        unplaced[ctx?.memoryAudience === undefined && !isSubagent(ctx) && isUserTurn(ctx) ? "add" : "delete"](key);
        if (mine) {
          turns.set(key, { run, sid: ctx?.sessionId });
          joined.delete(key);
        } else turns.delete(key);
        return mine;
      };
      // Before any other plugin's prompt hook, so the memory tools answer Active Memory's recall
      // in the turn's first prompt build, and refuse it in anyone else's.
      api.on("before_prompt_build", (_event, ctx) => void ownTurn(ctx), { priority: 100 });

      api.on("before_prompt_build", async (event, ctx) => {
        if (!ownTurn(ctx)) return;
        const sid = idOf(ctx);
        const said = String(event?.currentUserMessage ?? event?.prompt ?? "");
        // A `/alexein` command passed to the agent is answered before the model (before_agent_run).
        if (!sid || commandArgs(said) !== null) return;
        const cwd = cwdOf(ctx);
        let state = sessions.get(sid);
        const jobs = [];
        if (!state) {
          state = { start: "", standing: "", turnEnded: false, caught: false, cwd };
          sessions.set(sid, state);
        }
        // The session's note on how memory stands, again once that changed: a sign-in in the
        // session, say, turns its "recall is off" into the profile from the next turn on.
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

      // OpenClaw's collaborative steering adds a message sent while a turn runs to that turn, with
      // no new prompt build. One not marked as the owner's makes the turn no longer theirs alone: to
      // its end nothing is looked up or saved, and the memory tools refuse.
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
        // The memory tools answer only in the owner's own turns.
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
        // One more pass: the turn is not over, and its next end is recorded.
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
        // For a harness that does not run before_agent_finalize: the turn is recorded here.
        const sid = idOf(ctx);
        const state = sessions.get(sid);
        if (!state || state.turnEnded || !ownersNow(sid, ctx)) return;
        state.caught = true; // too late to send the agent back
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

      /** `/alexein <args>` from the owner: the answer's text. `ctx` says where it was sent. */
      const command = async (args, ctx) => {
        const [word, ...rest] = String(args ?? "").trim().split(/\s+/);
        const asked = word.toLowerCase() || "status";
        // The code the sign-in page shows where no browser can open here, as it was typed.
        if (asked === "code") {
          const code = rest.join("");
          if (!code) return "Give the code the sign-in page showed: /alexein code <the code>.";
          if (!privateChat(ctx)) return "Send /alexein code in a direct chat with your agent: its answer names your account.";
          const said = await runs("sign-in-code", { code }, CODE_BUDGET);
          return said || "Alexein did not answer; try again in a moment.";
        }
        const action = SUBCOMMANDS[asked];
        if (!action) return "Use /alexein status, /alexein pause, /alexein resume, /alexein sign-in or /alexein code.";
        // The sign-in's address is for the owner's eyes only.
        if (action === "sign-in" && !privateChat(ctx))
          return "Send /alexein sign-in in a direct chat with your agent: its answer is for you alone.";
        const said = await runs(action, {}, COMMAND_BUDGET);
        if (!said) return "Alexein did not answer; try again in a moment.";
        // So is the account it is signed in as: a status elsewhere leaves it out.
        return action === "status" && !privateChat(ctx) ? withoutAccount(said) : said;
      };

      api.registerCommand?.({
        name: "alexein",
        description: "Alexein memory: status, pause, resume, sign-in, or code (the sign-in page's code).",
        acceptsArgs: true,
        requireAuth: true,
        // OpenClaw tells an outside plugin's command whether the sender is the owner only when it
        // asks for an operator scope; on a chat surface the owner holds it, as a Gateway admin does.
        requiredScopes: ["operator.admin"],
        handler: async (ctx) => {
          if (ctx?.senderIsOwner !== true) return { text: "Only this agent's owner can manage its Alexein memory." };
          return { text: await command(ctx?.args, ctx) };
        },
      });

      // A turn OpenClaw runs without its command handling, `openclaw agent --message` above all,
      // passes `/alexein ...` to the agent as a message. The owner's (OpenClaw's own sender bit)
      // is answered here instead, with no model call; anyone else's goes on as any message does.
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
