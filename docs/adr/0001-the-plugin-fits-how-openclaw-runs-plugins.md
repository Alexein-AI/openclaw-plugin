# 1. The plugin is the OpenClaw side of one shared hooks script

Status: accepted. Written down on 2026-12-31 from comments in the code.

## Context

OpenClaw runs plugins inside its Gateway and has no command hooks. It gives a prompt hook 15 seconds. It asks a
plugin's tool server for its tools once and keeps that list for up to 10 minutes, so a list that changes at sign-in
would be wrong for some time. Some ways to run the agent have no finalize step or no command handling.

## Decision

Each OpenClaw hook runs the same script that the other agents' plugins carry, with Claude Code's fields, and gives it
less time than OpenClaw's own limit. The tool server shows the same tools signed in or out, and signed out each one
says how to sign in. The end of a turn is recorded from `agent_end` where there is no finalize step. A `/alexein`
command that reaches the agent as a message is answered with no model call. The command asks for an operator scope,
because OpenClaw only then tells a plugin whether the sender is the owner.

## Where it applies

### `index.js`

- `import { spawn } from "node:child_process";`: Alexein for OpenClaw: the owner's own memory, in the memory slot. OpenClaw runs plugins in its Gateway and has no command hooks, so this plugin is the agent's side of Alexein's hooks script (`scripts/alexein_hooks.mjs`, the same file the Claude Code, Cursor, Copilot and Antigravity plugins carry). Each hook runs it as `node alexein_hooks.mjs run openclaw <action>`, with Claude Code's fields on stdin, and reads `{ additionalContext }` back: before_prompt_build a session's first turn starts it (session-start: how Alexein is used, and the owner's profile, into the system prompt); every turn's message is looked up (prompt) and what it finds goes before the message before_message_write another sender's message joining the owner's running turn ends the owner's hold on that turn after_tool_call a file changed or a command run (tool, tool-failed) before_agent_finalize the turn's reply is recorded (stop); a reply that asks what memory may hold is sent back for one more pass agent_end the same, for a harness that has no finalize step before_compaction, what the session has not sent goes (flush) session_end, gateway_stop before_agent_run the owner's `/alexein ...` where OpenClaw passes it to the agent as a message (`openclaw agent --message`) is answered with no model call The memory tools are the script's own MCP server, on the same sign-in, through mcp.mjs (which keeps their list the same signed in or out), declared in openclaw.plugin.json with the memory skill. OpenClaw's own memory features (its memory search and status, Active Memory, the flush before compaction) read and save through memory.js. The owner's memory is theirs alone. OpenClaw decides whose each turn is, and a session the owner shares with others can hold turns of both. Only a turn OpenClaw marks as the owner's own (`memoryAudience.kind === "owner-private"`: the owner's direct chats, the CLI, the dashboard) is looked up or saved, and the memory tools run only while the session's current turn is one: a group, a channel, anyone else's turn, or an owner's turn another sender's message joined (OpenClaw's collaborative steering) never reads or writes it. Every hook fails quietly: a turn never waits on Alexein longer than the script's own budgets, and never stops on it.
- `const BUDGET = { "session-start": 10, prompt: 10, stop: 10, tool: 5, "tool-failed": 5, flu`: Seconds each action may take before it is given up: the script's own budgets, and some room; all under OpenClaw's own hook budgets (15 seconds for prompt and finalize hooks).
- `const CODE_BUDGET = 40;`: /alexein code: the script gives the code's exchange 30 seconds, so the key it makes is always kept.
- `const RECALL_SESSION = /^(.+):active-memory:[^:]+$/;`: Active Memory's recall runs in a session of its own under the turn's: `<turn's key>:active-memory:<id>`.
- `function chatOf(sessionKey, mainKey = "main") {`: The conversation a session key names, as OpenClaw makes them: "direct" (`...:direct:<peer>`), "group" (`...:group:<id>`, `...:channel:<id>`), "main" (`agent:<id>:<main key>`), or "".
- `if (api.registrationMode === "memory-backend") return;`: A passive memory backend load honours only the memory capability. Registering the hooks starts nothing: the script runs only when a hook fires.
- `if (!state.standing || state.standing !== standing()) {`: The session's note on how memory stands, again once that changed: a sign-in in the session, say, turns its "recall is off" into the profile from the next turn on.
- `const sid = idOf(ctx);`: For a harness that does not run before_agent_finalize: the turn is recorded here.
- `requiredScopes: ["operator.admin"],`: OpenClaw tells an outside plugin's command whether the sender is the owner only when it asks for an operator scope; on a chat surface the owner holds it, as a Gateway admin does.
- `api.on("before_agent_run", async (event, ctx) => {`: A turn OpenClaw runs without its command handling, `openclaw agent --message` above all, passes `/alexein ...` to the agent as a message. The owner's (OpenClaw's own sender bit) is answered here instead, with no model call; anyone else's goes on as any message does.

### `mcp.mjs`

- `import fs from "node:fs";`: The memory tools' server for OpenClaw: the hooks script's own (`relay`), with one difference. OpenClaw lists a plugin's stdio server once for the whole Gateway, stops the process, and keeps that list for up to 10 minutes (a session starts a process of its own only to call a tool), so a server whose tools change on sign-in is still shown as signed out long after it is signed in. Here the tools are the same either way: signed out, the list is the memory tools as Alexein lists them for a personal key (mcp-tools.json), each answering that it is not signed in and how to sign in; signed in, everything is Alexein's own answer, passed on by the script.
