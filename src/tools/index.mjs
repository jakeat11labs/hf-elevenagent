// Discovers the tool modules in this folder. Every *.mjs here except index.mjs
// and files starting with "_" is a tool module exporting:
//   definitions: compact tool definitions (see _define.mjs)
//   tools(project, ctx): { [name]: { step, run } }
//   order (optional): a number for where its tools sit in the agent's list (default 100)
// Adding a tool means adding a file; nothing else needs editing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expand } from "./_define.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));

const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".mjs") && !f.startsWith("_") && f !== "index.mjs").sort();
const loaded = [];
for (const file of files) {
  const mod = await import(pathToFileURL(path.join(DIR, file)).href);
  if (!Array.isArray(mod.definitions)) throw new Error(`src/tools/${file} must export a definitions array.`);
  if (typeof mod.tools !== "function") throw new Error(`src/tools/${file} must export a tools(project, ctx) function.`);
  loaded.push({ file, order: Number.isFinite(mod.order) ? mod.order : 100, mod });
}
loaded.sort((a, b) => a.order - b.order || a.file.localeCompare(b.file));

// name → { file, def }; a duplicate name is a hard error.
const DEFS = new Map();
for (const { file, mod } of loaded) {
  for (const def of mod.definitions) {
    const prior = DEFS.get(def?.name);
    if (prior) throw new Error(`Tool "${def.name}" is defined twice: in src/tools/${prior.file} and src/tools/${file}.`);
    DEFS.set(def?.name, { file, def });
  }
}
const EXPANDED = [...DEFS.values()].map(({ file, def }) => {
  try { return expand(def); } catch (e) { throw new Error(`src/tools/${file}: ${e.message}`); }
});

export const toolModules = () => loaded.map(({ file, order }) => ({ file, order }));

// The full ElevenLabs tool_config for every tool, in agent order. Fresh copies.
export function toolDefinitions() { return structuredClone(EXPANDED); }

// Every tool implementation, merged. Throws if a module implements a tool it
// does not define, defines one it does not implement, or two modules clash.
export function makeTools(project, ctx) {
  const all = {};
  const from = {};
  for (const { file, mod } of loaded) {
    const impl = mod.tools(project, ctx) || {};
    const defined = new Set(mod.definitions.map((d) => d.name));
    for (const [name, t] of Object.entries(impl)) {
      if (from[name]) throw new Error(`Tool "${name}" is implemented twice: in src/tools/${from[name]} and src/tools/${file}.`);
      if (!defined.has(name)) throw new Error(`src/tools/${file} implements "${name}" but has no definition for it.`);
      if (typeof t?.run !== "function") throw new Error(`src/tools/${file}: "${name}" needs a run(args) function.`);
      all[name] = t; from[name] = file;
    }
    for (const name of defined) if (!from[name]) throw new Error(`src/tools/${file} defines "${name}" but has no implementation for it.`);
  }
  return all;
}
