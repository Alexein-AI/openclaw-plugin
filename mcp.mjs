import fs from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { Config, relay } from "./scripts/alexein_hooks.mjs";

export const HOST = "openclaw";
const SAVES = new Set(["memory_add", "memory_suggest_procedure"]);
const LISTED = JSON.parse(fs.readFileSync(new URL("./mcp-tools.json", import.meta.url), "utf8"));

export function signedOutTools(options = { host: HOST }) {
  const save = new Config(options).toolsSave;
  return LISTED.tools.filter((tool) => save || !SAVES.has(tool.name));
}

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
    if (message?.method === "initialize") await work;
  }
  await Promise.all(running);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) serve();
