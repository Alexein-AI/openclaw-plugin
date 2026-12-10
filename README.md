# Alexein AI for OpenClaw

Gives your OpenClaw agent your [Alexein](https://alexein.ai) memory: it searches what you have told Alexein before
answering, and saves new facts as you talk, so the next session, and your other apps, pick up where this one left
off.

The plugin fills OpenClaw's memory slot (`plugins.slots.memory`) in place of the built-in memory. It adds the memory
tools, as an MCP server named `alexein` that reaches Alexein at `https://api.alexein.ai/v1/mcp` with the plugin's own
sign-in; a skill, `alexein-memory`, that tells the agent when to search and when to save; and hooks that bring memory
into each of your sessions and save them as you go (below). It needs OpenClaw 2026.12.6 or newer and
[Node.js](https://nodejs.org) 20 or later on the Gateway's `PATH`. The full tool list is at
[docs.alexein.ai/mcp/tools](https://docs.alexein.ai/mcp/tools).

## One memory across your AI tools

Alexein is your own memory, not OpenClaw's. Connect it to the other AI tools you use too (Claude, ChatGPT, Cursor,
GitHub Copilot, OpenCode and more) and they all share it: a preference you mention in one, a decision you make in
another, or a detail about your project is there in OpenClaw the next time it matters, and the other way round. It
also holds what you chose to connect to Alexein, such as Slack, GitHub or email, so answers can come from your team's
conversations and past decisions, not only this chat.

## Only yours

Your memory is for you alone, even when your agent talks to other people. The plugin acts only on turns OpenClaw
marks as your own private chat: your direct chats with the agent and the dashboard. It decides again on every turn:
in a group, a channel, or a turn of anyone else's, nothing is looked up or saved, and the memory tools refuse to run.
Scheduled and heartbeat turns, and subagents' sessions, are not looked up or saved either.

From the terminal, `openclaw agent --message ...` runs a turn in a session of its own unless you name one, and OpenClaw
marks that session as your private chat only once it is one: so memory works there in a session you also use from a
direct chat or the dashboard (`openclaw agent --session-key <that session> --message ...`, or the agent's main session
once you have chatted in it), and not in a session only the terminal has used.

While one of your turns runs, OpenClaw can add a message someone else sends to the same session to that turn
(collaborative steering, on by default). From that message on, the turn is no longer yours alone: until it ends,
nothing more is looked up, the memory tools refuse to run, and the turn is not saved. What memory gave the turn before
their message is already in it, and the agent can still use it in its reply.

By default OpenClaw keeps every direct chat with an agent in one main session. If other people message your agent
directly, give each their own session: set `session.dmScope` to `"per-channel-peer"`, as OpenClaw recommends when
several people message one agent. In a shared session the agent still sees the history of your turns, and its
replies to them, on theirs. To keep other people's messages out of your running turns, set
`messages.queue.allowCollaborativeSteering` to `false`: each then waits for a turn of its own. That does not hold for a
Gateway client that connects with the Gateway's own token or password, so do not share a dashboard session with one
that lacks the `operator.admin` scope.

## Install

```
openclaw plugins install npm:@alexein/openclaw
```

That installs it, enables it, and switches `plugins.slots.memory` to `alexein`. OpenClaw asks you to confirm the
install from npm and to approve what the plugin may do: it reads your own conversations, to look them up and save
them. Where nobody can answer (a script, or a session with no terminal), give both answers up front:

```
openclaw plugins install npm:@alexein/openclaw --force --accept-capabilities
```

To go back to the built-in memory, set `plugins.slots.memory` to `memory-core`, or remove the plugin (`openclaw plugins uninstall alexein`).

If you added Alexein's server yourself before (`openclaw mcp set alexein ...`), your entry under `mcp.servers.alexein`
replaces the plugin's, and its memory tools keep their own sign-in. To use the plugin's, remove that entry.

## Sign in

The plugin signs in once, for the memory tools and the hooks together. Send `/alexein sign-in` in a direct chat with
your agent or the dashboard (or, from the terminal, `openclaw agent --message "/alexein sign-in"`): it answers with an
address. Open it in a browser on any computer, sign in (or
create a free account at [memory.alexein.ai](https://memory.alexein.ai)) and select **Allow**. The page shows a code,
which you send back with `/alexein code <the code>` within 10 minutes of selecting **Allow**, and at most 30 minutes
after you asked for the address. Recall, saving and the memory tools start with your next message, with no restart.
Until then the memory tools are listed but answer that Alexein is not signed in, and that `/alexein sign-in` gives the
address. The same sign-in turns on recall and saving your sessions (below), as the sign-in page
says; `ALEXEIN_CAPTURE=false` keeps recall and saves no session. To keep the memory tools read-only (no `memory_add`),
put `"tools_save": false` in `~/.config/alexein/hooks.json` (or set `ALEXEIN_TOOLS_SAVE=false`).

OpenClaw always signs in with a code, so the key the sign-in makes is a personal key labelled
**OpenClaw · signed in with a code**, listed under **My memory › Personal keys**, and kept in `~/.alexein/hooks/openclaw/`, readable only by you. Instead, a key of your
own can go in `api_key` in `~/.config/alexein/hooks.json` (a personal key from **My memory › Personal keys**, **Read
and write**; or `ALEXEIN_API_KEY` in the Gateway's environment). It is used only once Alexein says it is a personal key: a project's
key (the one your own app uses) would save your sessions to an app user of that project.

Everything saved can be seen, downloaded and erased in the Alexein app, under **My memory**. To disconnect, remove the
plugin, or revoke its key (**OpenClaw · signed in with a code**) under **My memory › Personal keys**.

## Recall and saving sessions

Until the plugin is signed in, each of your sessions starts with a short note on how to use the memory tools, and that
recall is off; nothing is read or sent.

Signed in, or with a key:

- **Profile.** Each session starts with what your memory always holds about you: how you asked to be helped, how you
  write, what you taught an assistant, and what is true now, up to about 2,000 tokens. It waits at most 2 seconds, and
  it is free on every plan. `ALEXEIN_SESSION_PROFILE=0` turns it off.
- **Recall.** The first message of each session is looked up in your memory, and the best matches are added before
  it. A later message that turns to a new topic is looked up too, and a reply that ends by asking you something memory
  may hold is sent back for one more pass, so the agent looks first. Each adds only what bears on what was asked, at
  most about 600 tokens, waits at most 2.5 seconds, and counts as one retrieval on your plan.
- **Saving sessions.** What you ask and the agent's final replies are saved to your memory, with the names of files
  changed and commands run (never their contents or output), five exchanges at a time; what is left goes when the
  session is compacted or ends, when the Gateway stops, or at a later session start. Anything that looks like a
  password, key or token is removed first. `ALEXEIN_CAPTURE=false` keeps recall and saves nothing.

`ALEXEIN_RECALL_EVERY_PROMPT=0` turns off the lookup of later messages and `ALEXEIN_ASK_CATCH=0` the check before
asking. Set these in the Gateway's environment.

`/alexein`, answered for you alone and without a model call. From the terminal, send it with
`openclaw agent --message "/alexein status"`: OpenClaw shows the plugin's answer as a message that could not be sent,
since it never reaches the agent.

- `/alexein status`: whether the plugin is signed in or a key is set, whether recall and saving are on or paused, and
  how many exchanges wait to be sent. It names the account it is signed in as only in a direct chat with your agent,
  the agent's main session, or the dashboard.
- `/alexein pause`: nothing is recorded or sent, and nothing is recalled, until you resume. The memory tools still
  work.
- `/alexein resume`: turns recall and saving back on.
- `/alexein sign-in`: gives the address to sign in at, in a browser on any computer. It answers only in a direct
  chat with your agent, the agent's main session, or the dashboard; in a group it asks you to send it there.
- `/alexein code <the code>`: finishes that sign-in with the code the page showed, in a direct chat.

## OpenClaw's own memory features

With the plugin in the memory slot, OpenClaw's own memory features read and save through Alexein, on your own
turns, and for the Gateway's admins, with the `operator.admin` scope (its `memory.search`, `memory.get` and
`memory.status`):

- **`openclaw memory status`** shows whether the plugin is signed in, and the Gateway's `memory.search` (version 2),
  `memory.get` and `memory.status` answer from your memory. Alexein ranks what it finds without scores, so a search
  with a minimum score finds nothing and says why.
- **Active Memory**, when you turn it on, looks things up with the memory tools before the agent replies. It needs the
  memory tools listed directly to the agent: set `tools.toolSearch` to `false`.
- **The memory flush before compaction** saves what you said that should last from the conversation to your memory,
  as notes, with the plugin's own `alexein_flush_save` tool. It runs on your own turns, when recall and saving are on
  and the memory tools may save, and saves nothing once you pause.

`openclaw memory search` stays with the built-in memory: OpenClaw runs it only for `memory-core`. Ask your agent, or
use the Gateway's `memory.search`, instead.

### What it does not do in OpenClaw

- **Recall before a file's first edit** (`ALEXEIN_RECALL_BEFORE_EDIT=1` in the other plugins) has no effect: OpenClaw's
  tool hooks cannot add context to the model's input.

The hooks and the memory tools' server are the same script as the Claude Code plugin's
([claude-plugins](https://github.com/Alexein-AI/claude-plugins)).

## Development

`make test` runs the tests with Node.js alone: the hooks script runs for real against a stand-in for Alexein's API on
`127.0.0.1`, and nothing beyond this computer is reached. With OpenClaw installed beside the plugin
(`npm install --no-save openclaw`), they also run `/alexein` through OpenClaw's own command handling, and a message
joining your turn through its message-write hook; without it, those tests are reported as skipped, and why. `make check`
also packs the package as npm would publish it, without publishing it.

## Help

[docs.alexein.ai](https://docs.alexein.ai) · zainali@alexein.ai · [Privacy](https://alexein.ai/legal/privacy) ·
[Terms](https://alexein.ai/legal/terms)
