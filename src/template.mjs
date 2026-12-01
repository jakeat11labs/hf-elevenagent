// The agent definition, built from the repo: the prompt sections in
// agent/prompt/NN-name.md (joined in file order with a blank line between),
// the settings in agent/settings.json, and the tool definitions in src/tools/.
// setup creates agents from this and syncs existing agents to it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toolDefinitions } from "./tools/index.mjs";

export const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agent");
export const PROMPT_DIR = path.join(AGENT_DIR, "prompt");
export const SETTINGS_FILE = path.join(AGENT_DIR, "settings.json");

// Prompt sections: [{ file, heading, text }] in order.
export function promptSections(dir = PROMPT_DIR) {
  return fs.readdirSync(dir).filter((f) => /^\d+-.*\.md$/.test(f)).sort().map((file) => {
    const text = fs.readFileSync(path.join(dir, file), "utf8").replace(/\n+$/, "");
    return { file, heading: (/^# (.*)/.exec(text) || [])[1] || file, text };
  });
}
export const joinPrompt = (sections) => sections.map((s) => s.text).join("\n\n");
// Split a prompt back into { heading → text } at its "# " headings, for drift reports.
export function splitPrompt(text) {
  const out = new Map();
  for (const part of String(text || "").split(/\n\n(?=# )/)) out.set((/^# (.*)/.exec(part) || [])[1] || "(before the first heading)", part);
  return out;
}

// JSON with sorted keys, so the hash ignores key order.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

export function loadTemplate() {
  const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  const t = {
    name: settings.name,
    tags: settings.tags,
    first_message: settings.first_message ?? "",
    language: settings.language,
    prompt: { prompt: joinPrompt(promptSections()), ...settings.prompt },
    tools: toolDefinitions(),
    conversation: settings.conversation,
    overrides: settings.overrides,
  };
  t.hash = crypto.createHash("sha256").update(canonical(t)).digest("hex").slice(0, 12);
  return t;
}
