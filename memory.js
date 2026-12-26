// Alexein behind OpenClaw's own memory features, while this plugin holds the memory slot:
//
//   providerRuntime   what OpenClaw reads memory through (the Gateway's memory.search, memory.get
//                     and memory.status, `openclaw memory status`, Active Memory): a search, a
//                     memory opened by its ref, and whether the plugin is signed in
//   recallToolNames   the memory tools Active Memory's recall may call
//   flush             the turn before compaction saves what is worth keeping to Alexein, through
//                     a tool of this plugin's own that exists only in that turn
//
// The key, the API's address, and the check that the key is a personal one are the hooks
// script's own (`Config`, `checkKey`), so the memory slot reaches exactly the memory the hooks
// and the memory tools do. Only the owner's own turns and the Gateway's admins (`operator.admin`)
// may read it.

import { createHash } from "node:crypto";

import { checkKey, Config, io, stripSecrets, VERSION } from "./scripts/alexein_hooks.mjs";

export const PROVIDER = "alexein";
/** The memory tools Active Memory's recall uses: the `alexein` server's, as OpenClaw names them. */
export const RECALL_TOOLS = ["alexein__memory_search", "alexein__memory_open"];
/** The tool the turn before compaction saves through; offered in no other turn. */
export const FLUSH_TOOL = "alexein_flush_save";

const TIMEOUT = 15; // seconds a search, an open or a save may take
const QUERY_CHARS = 2000; // the search API's limit on a query
const FLUSH_ITEMS = 50;
const FLUSH_ITEM_CHARS = 4000;

const CAPABILITIES = Object.freeze({
  sources: Object.freeze(["memory"]),
  pagination: false,
  candidates: Object.freeze([]),
  projectFilter: false,
});

/** The start of a reference made for a line with no ref of its own; Alexein's refs have no colon. */
export const KNOWN = "known:";

/** The Gateway's own admin scope: on a chat surface the owner holds it, as a Gateway admin does. */
const ADMIN = "operator.admin";

const NOT_YOURS = "Alexein is the owner's own memory: this caller may not read it.";

/** The hooks' configuration, with what the API said of the key where it was not yet known. */
async function config(env) {
  const options = { env, host: "openclaw" };
  const cfg = new Config(options);
  return (await checkKey(cfg)) ? new Config(options) : cfg;
}

function notOnline(cfg) {
  if (cfg.projectKey) return "the key set is not a personal key";
  if (cfg.refused) return "Alexein refused the key (it was revoked)";
  if (cfg.checking) return "Alexein could not be reached to confirm the key";
  return "not signed in: /alexein sign-in, or a personal key in ALEXEIN_API_KEY";
}

/** The owner's own turns (owner-private, for this agent) and the Gateway's admins; no one else. */
export function mayRead(context, agentId) {
  const authority = context?.authority;
  if (authority?.kind === "operator") return authority.scopes?.includes(ADMIN) === true;
  const audience = authority?.kind === "session" ? authority.audience : undefined;
  return audience?.kind === "owner-private" && audience.agentId === agentId;
}

/** POST to the API with the hooks' key: [status, parsed body or null]. */
async function post(cfg, route, body, signal, idempotency = "") {
  const headers = {
    Authorization: `Bearer ${cfg.key}`,
    "X-Alexein-User": "me",
    "Content-Type": "application/json",
    "User-Agent": `alexein-${cfg.host.id}/${VERSION}`,
  };
  if (idempotency) headers["Idempotency-Key"] = idempotency;
  const signals = [AbortSignal.timeout(TIMEOUT * 1000), ...(signal ? [signal] : [])];
  const response = await io.fetch(cfg.api + route, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.any(signals),
  });
  const raw = await response.text();
  try {
    return [response.status, raw ? JSON.parse(raw) : null];
  } catch {
    return [response.status, null];
  }
}

function failed(route, status, answer) {
  if (status === 401) return new Error("Alexein refused the key (it was revoked)");
  const said = typeof answer?.error === "string" ? `: ${answer.error.slice(0, 200)}` : "";
  return new Error(`Alexein answered HTTP ${status} to ${route}${said}`);
}

const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

const citation = (memory) => {
  const date = typeof memory?.date === "string" ? memory.date.slice(0, 10) : "";
  return { label: date ? `Alexein memory, ${date}` : "Alexein memory" };
};

/** A search's memories as hits, best first: each with its ref, as `get` opens it. A line memory
 *  worked out from several facts, or for this question, has no ref: its reference is made from its
 *  text (KNOWN), and the hit holds all of it. Alexein ranks what it finds and gives no scores, so a
 *  hit has none, and a `minScore` above 0 admits none. */
export function hitsOf(answer, maxResults) {
  const memories = Array.isArray(answer?.memories) ? answer.memories : [];
  const hits = [];
  for (const memory of memories) {
    if (hits.length >= (maxResults ?? Infinity)) break;
    const excerpt = typeof memory?.text === "string" ? memory.text.trim() : "";
    if (!excerpt) continue;
    const ref = typeof memory?.ref === "string" && memory.ref ? memory.ref : `${KNOWN}${digest(excerpt)}`;
    hits.push({ reference: { providerId: PROVIDER, id: ref }, excerpt, source: "memory", citations: [citation(memory)] });
  }
  return hits;
}

/** The lines `from` (1-based) for `lines`, as a read with bounds asks for them. */
export function bounded(text, from, lines) {
  if (!from && !lines) return { text };
  const all = text.split("\n");
  const start = Math.max(1, from ?? 1);
  const end = lines ? start - 1 + lines : all.length;
  const shown = { text: all.slice(start - 1, end).join("\n"), from: start, lines: Math.max(0, Math.min(end, all.length) - start + 1) };
  return end < all.length ? { ...shown, truncated: true, nextFrom: end + 1 } : shown;
}

/** One caller's lease on Alexein. `joined(sessionKey)`: whether another sender's message joined
 *  the owner's turn running in that session. */
export function openReader({ env, agentId, context, joined = () => false }) {
  const reading = async () => {
    if (!mayRead(context, agentId) || joined(context?.authority?.sessionKey)) throw new Error(NOT_YOURS);
    const cfg = await config(env);
    if (!cfg.online) throw new Error(`Alexein memory is unavailable: ${notOnline(cfg)}`);
    context.assertCurrent();
    return cfg;
  };
  return {
    capabilities: CAPABILITIES,

    async search(request) {
      const cfg = await reading();
      if ((request.minScore ?? 0) > 0)
        return { hits: [], warning: "Alexein ranks what it finds without scores; no hit meets a minimum score." };
      // `lexicalOnly` asks for the quick search, which is Alexein's default: never checked unless asked.
      const body = { query: stripSecrets(String(request.query)).slice(0, QUERY_CHARS) };
      const [status, answer] = await post(cfg, "/v2/memory/search", body, context.signal);
      context.assertCurrent();
      if (status !== 200) throw failed("/v2/memory/search", status, answer);
      return { hits: hitsOf(answer, request.maxResults) };
    },

    async get(request) {
      const cfg = await reading();
      const ref = request.reference.id;
      // A line with no ref of its own was given whole in its hit; Alexein cannot open it again.
      if (ref.startsWith(KNOWN)) return { status: "not_found" };
      const [status, answer] = await post(cfg, "/v2/memory/open", { ref }, context.signal);
      context.assertCurrent();
      // A ref Alexein cannot read as one of this person's memories names nothing here.
      if (status === 404 || status === 400 || status === 422) return { status: "not_found" };
      if (status !== 200) throw failed("/v2/memory/open", status, answer);
      const memory = answer?.memory;
      if (typeof memory?.text !== "string") return { status: "not_found" };
      const sources = Array.isArray(answer.sources) ? answer.sources : [];
      const citations = [
        citation(memory),
        ...sources
          .filter((source) => typeof source?.ref === "string")
          .map((source) => ({ ...citation(source), reference: { providerId: PROVIDER, id: source.ref } })),
      ];
      return { status: "ok", reference: request.reference, ...bounded(memory.text, request.from, request.lines), citations };
    },

    async health() {
      const cfg = await config(env);
      if (cfg.online) return { status: "ready", message: "Signed in to Alexein." };
      return { status: cfg.checking ? "degraded" : "unavailable", message: `Alexein memory: ${notOnline(cfg)}.` };
    },

    async close() {},
  };
}

export function providerRuntime(env, joined) {
  return {
    async open({ agentId, context }) {
      return { provider: openReader({ env, agentId, context, joined }) };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The turn before compaction

const FLUSH_SAYS =
  `Save to Alexein, with ${FLUSH_TOOL}, almost everything from this conversation not saved yet:` +
  " what the person said about themselves, their work, and the people, projects and things around" +
  " them - facts, preferences, decisions, plans, dates, names, numbers, what they worked on and how" +
  " it went, small details too; when unsure, save it. One fact per" +
  " item, in their words. Save only what the person said in their own messages, never what anyone" +
  " else in the conversation said. Never save secrets, passwords, keys or payment details, your own" +
  " suggestions as facts about them, or anything they asked you not to keep.";

/** Why nothing may be saved now: signed out, paused, saving sessions off (ALEXEIN_CAPTURE) or the
 *  tools kept read-only; "" when it may. */
function notSaving(cfg) {
  if (!cfg.online) return notOnline(cfg);
  if (cfg.paused) return "paused (/alexein resume)";
  if (!cfg.capture) return "saving is off (ALEXEIN_CAPTURE)";
  if (!cfg.toolsSave) return "the memory tools are kept read-only";
  return "";
}

/** OpenClaw's pre-compaction flush, through this plugin's tool; none while nothing may be saved. */
export function flushPlan(env) {
  if (notSaving(new Config({ env, host: "openclaw" }))) return null;
  return {
    prompt: `Pre-compaction memory flush. ${FLUSH_SAYS} If there is nothing new to save, reply with NO_REPLY.`,
    systemPrompt:
      "Pre-compaction memory flush turn. The session is near compaction. " +
      FLUSH_SAYS +
      " You may reply, but usually NO_REPLY is correct.",
    persistenceToolNames: [FLUSH_TOOL],
  };
}

/** The items a flush sends: each an assistant's note of this flush, its id the flush's and the
 *  text's, so a retry of the same flush sends the same items again, not new ones. */
export function flushBody(flushId, texts) {
  const session = `openclaw-flush-${flushId}`;
  const items = texts.map((text) => ({
    id: `${session}:${digest(text)}`,
    kind: "note",
    text,
    session,
    role: "assistant",
    author: { name: "OpenClaw" },
    metadata: { app: "openclaw" },
  }));
  return { items, redact: true };
}

/** The flush's tool, for the owner's own flush turns only (OpenClaw's tool factory). */
export function flushTool(env, ctx) {
  const flushId = ctx?.memoryFlush?.flushId;
  const audience = ctx?.memoryAudience;
  if (!flushId || audience?.kind !== "owner-private" || audience.agentId !== ctx.agentId) return null;
  return {
    name: FLUSH_TOOL,
    label: "Save to Alexein",
    description:
      "Saves durable facts from this conversation to Alexein, the person's own memory, before the" +
      " conversation is compacted. One fact per item.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: FLUSH_ITEMS,
          items: { type: "string", minLength: 1, maxLength: FLUSH_ITEM_CHARS },
          description: "The facts, one per item, in the person's words.",
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      const texts = (Array.isArray(params?.items) ? params.items : [])
        .map((item) => stripSecrets(String(item ?? "")).trim().slice(0, FLUSH_ITEM_CHARS))
        .filter(Boolean)
        .slice(0, FLUSH_ITEMS);
      if (!texts.length) throw new Error("Nothing to save: give each fact as an item.");
      const cfg = await config(env);
      const not = notSaving(cfg);
      if (not) throw new Error(`Nothing was saved to Alexein: ${not}`);
      ctx.assertMemoryAudienceCurrent?.();
      const body = flushBody(flushId, texts);
      const once = `openclaw-flush-${digest(body.items.map((item) => item.id).join("\n"))}`;
      const [status, answer] = await post(cfg, "/v2/memory/add", body, signal, once);
      if (status !== 200 && status !== 202) throw failed("/v2/memory/add", status, answer);
      return { content: [{ type: "text", text: `Saved ${texts.length} to Alexein.` }], details: { saved: texts.length } };
    },
  };
}
