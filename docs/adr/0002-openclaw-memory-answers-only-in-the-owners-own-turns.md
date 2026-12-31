# 2. Memory answers only in the owner's own turns

Status: accepted. Written down on 2026-12-31 from comments in the code.

## Context

An OpenClaw agent can be reached from chat apps, and other people can write to it in groups and channels, or in the
session that its owner uses. The memory is the owner's private memory. OpenClaw says for each turn whose it is, and
can add another person's message to a turn that is running.

## Decision

Whose turn it is is decided again on every turn, before any other plugin's prompt hook runs. Only a turn that OpenClaw
marks as the owner's own is looked up or saved, and the memory tools refuse in every other turn, those of subagents
and schedules among them. When another person's message joins the owner's turn, that turn counts as shared until it
ends. The sign-in address and the name of the account are given only in a private chat. Trusting the session, and not
the turn, was turned down.

## Where it applies

### `index.js`

- `const isSubagent = (ctx) => /:subagent:/.test(String(ctx?.sessionKey ?? ""));`: A subagent's turns are the agent's own messages, not the owner's.
- `const isUserTurn = (ctx) => !ctx?.trigger || ctx.trigger === "user";`: Scheduled and heartbeat turns are not the owner talking.
- `export function privateChat(ctx) {`: Whether a command's answer reaches the owner alone: a direct chat; the main session, unless groups are routed into it (`groupScope: "main"`); or a Gateway client's own session, such as the dashboard's.
- `export function withoutAccount(status) {`: A status with the account it is signed in as left out, for a chat others may read.
- `const ownTurn = (ctx) => {`: Decided again on every turn: a session the owner shares holds other people's turns too.
- `unplaced[ctx?.memoryAudience === undefined && !isSubagent(ctx) && isUserTurn(ctx) ? "add" `: A turn OpenClaw gave no memory audience at all: not a group's, but not a chat it knows as the owner's either, such as `openclaw agent` in a session no chat has used.
- `api.on("before_prompt_build", (_event, ctx) => void ownTurn(ctx), { priority: 100 });`: Before any other plugin's prompt hook, so the memory tools answer Active Memory's recall in the turn's first prompt build, and refuse it in anyone else's.
- `api.on("before_message_write", (event, ctx) => {`: OpenClaw's collaborative steering adds a message sent while a turn runs to that turn, with no new prompt build. One not marked as the owner's makes the turn no longer theirs alone: to its end nothing is looked up or saved, and the memory tools refuse.
- `const name = String(event?.toolName ?? ctx?.toolName ?? "");`: The memory tools answer only in the owner's own turns.
- `if (action === "sign-in" && !privateChat(ctx))`: The sign-in's address is for the owner's eyes only.
- `return action === "status" && !privateChat(ctx) ? withoutAccount(said) : said;`: So is the account it is signed in as: a status elsewhere leaves it out.

### `memory.js`

- `const ADMIN = "operator.admin";`: The Gateway's own admin scope: on a chat surface the owner holds it, as a Gateway admin does.
- `export function mayRead(context, agentId) {`: The owner's own turns (owner-private, for this agent) and the Gateway's admins; no one else.

### `tests/plugin.test.mjs`

- `const KEY = "agent:main:main";`: OpenClaw's default keeps every direct chat in the agent's main session: the owner's turns and anyone else's can follow each other there.
- `const run = (id) => ({ ...owner(), runId: id });`: OpenClaw's collaborative steering: the message is written to the session while the owner's run goes on, with no new prompt build.
