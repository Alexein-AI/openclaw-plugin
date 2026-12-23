// The memory tools' server for OpenClaw: the hooks script's own (`relay`), with one difference.
//
// OpenClaw lists a plugin's stdio server once for the whole Gateway, stops the process, and keeps
// that list for up to 10 minutes (a session starts a process of its own only to call a tool), so
// a server whose tools change on sign-in is still shown as signed out long after it is signed in.
// Here the tools are the same either way: signed out, the list is the memory tools as Alexein
// lists them for a personal key (mcp-tools.json), each answering that it is not signed in and how
// to sign in; signed in, everything is Alexein's own answer, passed on by the script.

import fs from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { Config, relay } from "./scripts/alexein_hooks.mjs";

export const HOST = "openclaw";
/** The tools that write: left out where the memory tools may not save, as the script leaves them. */
const SAVES = new Set(["memory_add", "memory_suggest_procedure"]);
const LISTED = JSON.parse(fs.readFileSync(new URL("./mcp-tools.json", import.meta.url), "utf8"));

/** The memory tools as listed signed out, for this computer's choice of saving or not. */
export function signedOutTools(options = { host: HOST }) {
  const save = new Config(options).toolsSave;
  return LISTED.tools.filter((tool) => save || !SAVES.has(tool.name));
}

/** One message and what it is answered, as lines to write back. */
export async function answer(options, message, session) {
  const lines = await relay(options, message, session);
  if (!session.unsigned) return lines;
  const method = message && typeof message === "object" ? message.method : "";
  if (method !== "initialize" && method !== "tools/list") return lines;
  return lines.map((line) => {
    const parsed = JSON.parse(line);
    if (!parsed.result) return line;
    if (method === "initialize") parsed.result.instructions = LISTED.instructions;
    else parsed.result.tools = signedOutTools(options);
    return JSON.stringify(parsed);
  });
}

/** The stdio server: one message a line in, each answer a line out, until OpenClaw closes it. */
export async function serve(options = { host: HOST }) {
  const session = { version: "", id: "", unsigned: false };
  const write = (line) => process.stdout.write(line + "\n");
  const running = new Set();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      continue;
    }
    const work = answer(options, message, session)
      .then((answers) => answers.forEach(write))
      .catch(() => {})
      .finally(() => running.delete(work));
    running.add(work);
    // `initialize` is answered before anything after it is passed on.
    if (message?.method === "initialize") await work;
  }
  await Promise.all(running);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) serve();
