# 3. OpenClaw's own memory features read Alexein as it is

Status: accepted. Written down on 2026-12-31 from comments in the code.

## Context

OpenClaw has a memory slot, which its search, its recall and its save before compaction use. The slot expects a score
for each hit and a reference that opens each one. Alexein ranks what it finds but gives no scores, and a line made
from several facts has no reference of its own.

## Decision

The plugin fills the slot with Alexein's answers and does not invent what is missing. A hit has no score, so a request
with a minimum score gets none. A line with no reference gets one made from its text, and the hit already holds the
whole line. A reference that Alexein cannot open is reported as not found. What is saved before compaction has an id
made from that flush and the text, so a second attempt does not add copies.

## Where it applies

### `memory.js`

- `import { createHash } from "node:crypto";`: Alexein behind OpenClaw's own memory features, while this plugin holds the memory slot: providerRuntime what OpenClaw reads memory through (the Gateway's memory.search, memory.get and memory.status, `openclaw memory status`, Active Memory): a search, a memory opened by its ref, and whether the plugin is signed in recallToolNames the memory tools Active Memory's recall may call flush the turn before compaction saves what is worth keeping to Alexein, through a tool of this plugin's own that exists only in that turn The key, the API's address, and the check that the key is a personal one are the hooks script's own (`Config`, `checkKey`), so the memory slot reaches exactly the memory the hooks and the memory tools do. Only the owner's own turns and the Gateway's admins (`operator.admin`) may read it.
- `const QUERY_CHARS = 2000;`: the search API's limit on a query
- `export const KNOWN = "known:";`: The start of a reference made for a line with no ref of its own; Alexein's refs have no colon.
- `export function hitsOf(answer, maxResults) {`: A search's memories as hits, best first: each with its ref, as `get` opens it. A line memory worked out from several facts, or for this question, has no ref: its reference is made from its text (KNOWN), and the hit holds all of it. Alexein ranks what it finds and gives no scores, so a hit has none, and a `minScore` above 0 admits none.
- `const body = { query: stripSecrets(String(request.query)).slice(0, QUERY_CHARS) };`: `lexicalOnly` asks for the quick search, which is Alexein's default: never checked unless asked.
- `if (ref.startsWith(KNOWN)) return { status: "not_found" };`: A line with no ref of its own was given whole in its hit; Alexein cannot open it again.
- `if (status === 404 || status === 400 || status === 422) return { status: "not_found" };`: A ref Alexein cannot read as one of this person's memories names nothing here.
- `export function flushBody(flushId, texts) {`: The items a flush sends: each an assistant's note of this flush, its id the flush's and the text's, so a retry of the same flush sends the same items again, not new ones.
