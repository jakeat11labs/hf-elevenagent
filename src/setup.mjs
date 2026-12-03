// `hf-elevenagent setup`: a guided install for someone new, and the way to update.
//   1. checks the computer (Node, HyperFrames)
//   2. finds or asks for an ElevenLabs API key, checks it, and sees what it can use
//   3. finds the HyperFrames agent in their workspace, brings it up to date, or creates it
//      (`--agent <id>` connects to that agent instead of searching)
//   4. installs the bridge and a launcher HyperFrames can run
//   5. adds it to HyperFrames' agent list, or shows exactly what to type there
// Run with --yes (or without a terminal) to accept every default. Running it
// again reinstalls the bridge and brings the agent up to date.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  AGENT_TAG, CONFIG, GITHUB_REPO, INSTALL_DIR, KEY_FILE, LAUNCHER, HOME_DIR, api, config, hfDataDir, keySources, out, saveConfig, clip,
} from "./core.mjs";
import { c, card, pickList, textInput, message, session, withSpinner } from "./tui.mjs";
import { canonical, loadTemplate } from "./template.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = loadTemplate();
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
const HF_APP = ["/Applications/HyperFrames.app", path.join(os.homedir(), "Applications", "HyperFrames.app")].find((p) => fs.existsSync(p));
const tilde = (p) => p.replace(os.homedir(), "~");
export const KEY_PAGE = "https://elevenlabs.io/app/settings/api-keys";

// ---------- ElevenLabs checks ----------
async function checkKey(key) {
  try {
    await api("GET", "/v1/convai/agents?page_size=1", { key, timeoutMs: 15_000 });
    return { ok: true };
  } catch (e) {
    return { ok: false, why: e.status === 401 && !/permission/i.test(e.message) ? "ElevenLabs rejected this key (invalid or expired)." : e.status === 401 || e.status === 403 ? "This key can't use Agents. Give it the Agents permission." : e.message };
  }
}

// What the key may use, for the permissions the agent's tools need. Only free
// checks: each request below is refused before anything is generated, and the
// kind of refusal tells us whether the key got past its permission check.
// Music and Image & Video have no such request (ElevenLabs reads the request
// before the key there, and a real image request is the only way to learn
// whether the workspace approved the model), so they stay "unchecked".
export const KEY_PERMISSIONS = [
  { name: "Agents", for: "required" },
  { name: "Text to Speech", for: "narration" },
  { name: "Sound Effects", for: "sound effects" },
  { name: "Speech to Text", for: "captions from audio" },
  { name: "Music", for: "music" },
  { name: "Image & Video", for: "images and video clips" },
];
const deniedPermission = (e) => (e.status === 401 || e.status === 403) && /permission/i.test(e.message || "");
async function probe(call, passed) {
  try { await call(); return "yes"; } // shouldn't happen; nothing below can succeed
  catch (e) { return passed(e) ? "yes" : deniedPermission(e) ? "no" : "unchecked"; }
}
export async function keyAccess(key) {
  const call = (method, url, opts) => () => api(method, url, { key, timeoutMs: 10_000, ...opts });
  const sttForm = () => { const f = new FormData(); f.append("model_id", "scribe_v1"); return f; };
  const [tts, sfx, stt] = await Promise.all([
    // A voice that doesn't exist: ElevenLabs checks the key, then finds no voice.
    probe(call("POST", "/v1/text-to-speech/zzzzzzzzzzzzzzzzzzzz", { body: { text: "a", model_id: "eleven_flash_v2_5" } }), (e) => e.status === 404 && /voice/i.test(e.message)),
    // Here the key is checked before the request, and a request with no text is refused.
    probe(call("POST", "/v1/sound-generation", { body: {} }), (e) => e.status === 422),
    // No file attached: the key is checked, then there is nothing to transcribe.
    probe(call("POST", "/v1/speech-to-text", { form: sttForm() }), (e) => e.status === 400 && /file|url/i.test(e.message)),
  ]);
  const state = { Agents: "yes", "Text to Speech": tts, "Sound Effects": sfx, "Speech to Text": stt };
  return KEY_PERMISSIONS.map((p) => ({ ...p, state: state[p.name] || "unchecked" }));
}
// One line: "✓ Agents  ✓ Text to Speech  ✗ Music  · Image & Video not checked"
export function accessLine(access) {
  const mark = { yes: c.green("✓ "), no: c.red("✗ "), unchecked: c.gray("· ") };
  const known = access.filter((a) => a.state !== "unchecked").map((a) => mark[a.state] + a.name);
  const rest = access.filter((a) => a.state === "unchecked").map((a) => a.name);
  return [...known, ...(rest.length ? [mark.unchecked + c.gray(`${rest.join(", ")} not checked`)] : [])].join("  ");
}

async function findAgents(key) {
  const seen = new Map();
  const add = (list) => (list || []).forEach((a) => seen.set(a.agent_id, a));
  try { add((await api("GET", `/v1/convai/agents?page_size=50&tags=${AGENT_TAG}`, { key })).agents); } catch {}
  try { add((await api("GET", `/v1/convai/agents?page_size=50&search=HyperFrames`, { key })).agents); } catch {}
  const found = [];
  for (const a of seen.values()) {
    try { found.push(evaluate(await api("GET", `/v1/convai/agents/${a.agent_id}`, { key }))); } catch {}
  }
  // Ready ones first, then most recently updated.
  return found.filter((f) => f.candidate).sort((x, y) => (y.issues.length === 0) - (x.issues.length === 0));
}

// ---------- comparing a live agent with the repo definition ----------
// The repo (agent/prompt, agent/settings.json, src/tools) is the source of truth.
// evaluate() says how a live agent differs; syncAgent() brings it in line.
// An agent's own model choices are its owner's: never compared, never changed.
const OWNER_SETTINGS = new Set(["llm", "reasoning_effort", "max_tokens", "temperature"]);
const FILE_TOOLS = ["list_files", "read_file", "search_files", "write_file", "edit_file"];
const plain = (k) => k.replace(/_/g, " ");
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// The agent carries the version of hf-elevenagent that last wrote it as a tag,
// so an older copy on a teammate's Mac never rolls a shared agent back.
const VERSION_TAG = "hf-elevenagent-v";
export const writtenBy = (tags = []) => tags.find((t) => t.startsWith(VERSION_TAG))?.slice(VERSION_TAG.length) || null;
export const stampTags = (tags = [], version = VERSION) => [...tags.filter((t) => !t.startsWith(VERSION_TAG)), VERSION_TAG + version];
export function isNewer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
const newerNote = (v) => `set up by hf-elevenagent ${v}, newer than this copy (${VERSION}): run hf-elevenagent update`;

// Does `have` carry every value `want` sets? Extra keys in `have` are fine;
// lists of plain values compare as sets.
export function covers(want, have) {
  if (Array.isArray(want)) {
    if (!Array.isArray(have)) return false;
    const flat = (a) => a.every((x) => !x || typeof x !== "object");
    return flat(want) && flat(have) ? canonical([...want].sort()) === canonical([...have].sort()) : canonical(want) === canonical(have);
  }
  if (isObj(want)) return isObj(have) && Object.keys(want).every((k) => covers(want[k], have[k]));
  return want === have;
}
function mergeDeep(base, over) {
  const outv = isObj(base) ? structuredClone(base) : {};
  for (const [k, v] of Object.entries(over)) outv[k] = isObj(v) ? mergeDeep(outv[k], v) : structuredClone(v);
  return outv;
}

// What the model sees of a parameter schema, ignoring server bookkeeping fields.
function schemaView(p) {
  if (!isObj(p)) return null;
  const type = p.type ?? (p.properties ? "object" : undefined);
  const v = { type, description: p.description ?? "" };
  if (type === "array") v.items = schemaView(p.items);
  else if (type === "object") {
    v.required = [...(p.required || [])].sort();
    v.properties = Object.fromEntries(Object.keys(p.properties || {}).sort().map((k) => [k, schemaView(p.properties[k])]));
  } else v.enum = p.enum?.length ? [...p.enum] : null;
  return v;
}
// How a live client tool differs from its definition: [] or some of "description", "parameters", "settings".
export function toolDiff(want, have) {
  const what = [];
  if ((have?.description ?? "") !== want.description) what.push("description");
  if (canonical(schemaView(have?.parameters)) !== canonical(schemaView(want.parameters))) what.push("parameters");
  const keys = Object.keys(want).filter((k) => !["name", "description", "parameters"].includes(k));
  if (keys.some((k) => canonical(want[k]) !== canonical(have?.[k]))) what.push("settings");
  return what;
}

// Settings drift as plain-English notes, in the order setup shows them.
function settingIssues(agent) {
  const cc = agent.conversation_config || {};
  const p = cc.agent?.prompt || {};
  const conv = cc.conversation || {};
  const want = TEMPLATE;
  const issues = [];
  for (const [k, v] of Object.entries(want.conversation)) {
    if (k === "max_duration_seconds") {
      const have = conv.max_duration_seconds || 600;
      if (have < v) issues.push(`requests stop after ${Math.round(have / 60)} min`);
    } else if (k === "text_only") { if (!covers(v, conv.text_only)) issues.push("not text-only"); }
    else if (!covers(v, conv[k])) issues.push(`${plain(k)} setting differs`);
  }
  const ov = agent.platform_settings?.overrides || {};
  const po = ov.conversation_config_override?.agent?.prompt || {};
  if (!po.llm || !po.reasoning_effort) issues.push("model switching is off");
  const otherOverrides = structuredClone(want.overrides);
  delete otherOverrides.conversation_config_override?.agent?.prompt?.llm;
  delete otherOverrides.conversation_config_override?.agent?.prompt?.reasoning_effort;
  if (!covers(otherOverrides, ov)) issues.push("override settings differ");
  for (const [k, v] of Object.entries(want.prompt)) {
    if (k === "prompt" || OWNER_SETTINGS.has(k)) continue;
    if (k === "cascade_timeout_seconds") { if ((p.cascade_timeout_seconds ?? 4) < v) issues.push("slow models time out"); }
    else if (k === "backup_llm_config") {
      if (p.backup_llm_config?.preference === "disabled") issues.push("no backup model");
      else if (!covers(v, p.backup_llm_config)) issues.push("different backup models");
    } else if (!covers(v, p[k])) issues.push(`${plain(k)} differs`);
  }
  return issues;
}

export function evaluate(agent) {
  const cc = agent.conversation_config || {};
  const p = cc.agent?.prompt || {};
  const live = new Map((p.tools || []).filter((t) => t.type === "client").map((t) => [t.name, t]));
  const names = new Set(TEMPLATE.tools.map((t) => t.name));
  const missing = TEMPLATE.tools.filter((t) => !live.has(t.name)).map((t) => t.name);
  const changed = TEMPLATE.tools.filter((t) => live.has(t.name)).map((t) => ({ name: t.name, what: toolDiff(t, live.get(t.name)) })).filter((x) => x.what.length);
  const extra = [...live.keys()].filter((n) => !names.has(n));
  const promptDiffers = (p.prompt || "") !== TEMPLATE.prompt.prompt;
  const settings = settingIssues(agent);
  const issues = [
    ...settings,
    ...(missing.length ? [`missing tools: ${missing.join(", ")}`] : []),
    ...(changed.length ? [`tools out of date: ${changed.map((x) => x.name).join(", ")}`] : []),
    ...(extra.length ? [`retired tools attached: ${extra.join(", ")}`] : []),
    ...(promptDiffers ? ["older instructions"] : []),
  ];
  const by = writtenBy(agent.tags);
  return {
    id: agent.agent_id, name: agent.name, model: p.llm, effort: p.reasoning_effort,
    newer: by && isNewer(by, VERSION) ? by : null,
    candidate: (agent.tags || []).includes(AGENT_TAG) || FILE_TOOLS.every((n) => live.has(n)),
    missing, changed, extra, promptDiffers, settings, issues, overrides: agent.platform_settings?.overrides || {},
  };
}

// Bring an existing agent in line with the repo: add missing tools, update
// changed ones in place, attach them, detach (never delete) client tools the
// repo no longer has, and push the instructions and settings. Keeps the agent's
// model, effort, max tokens and temperature. On failure the agent is left as it
// was: new tools are deleted again and updated tools get their old definition.
export async function syncAgent(key, found, onStep = () => {}) {
  onStep("Reading the agent");
  const agent = await api("GET", `/v1/convai/agents/${found.id}`, { key });
  const by = writtenBy(agent.tags);
  if (by && isNewer(by, VERSION)) throw new Error(`it was ${newerNote(by)}`);
  const ids = agent.conversation_config?.agent?.prompt?.tool_ids || [];
  const attached = [];
  for (const id of ids) {
    try { attached.push({ id, config: (await api("GET", `/v1/convai/tools/${id}`, { key })).tool_config }); }
    catch (e) { if (e.status === 404) attached.push({ id, config: null }); else throw e; } // a dangling id: leave it alone
  }
  const byName = new Map();
  for (const a of attached) if (a.config?.type === "client" && !byName.has(a.config.name)) byName.set(a.config.name, a);
  const names = new Set(TEMPLATE.tools.map((t) => t.name));
  const retired = attached.filter((a) => a.config?.type === "client" && !names.has(a.config.name));

  const created = [], updated = [];
  try {
    for (const t of TEMPLATE.tools) {
      const have = byName.get(t.name);
      if (!have) {
        onStep(`Adding tool ${t.name}`);
        const r = await api("POST", "/v1/convai/tools", { key, body: { tool_config: t } });
        created.push({ id: r.id || r.tool_id, name: t.name });
      } else if (toolDiff(t, have.config).length) {
        onStep(`Updating tool ${t.name}`);
        await api("PATCH", `/v1/convai/tools/${have.id}`, { key, body: { tool_config: t } });
        updated.push({ id: have.id, name: t.name, before: have.config });
      }
    }
    // One PATCH attaches the new tools and detaches retired ones together, so the
    // agent never runs without a tool it still needs.
    const toolIds = [...attached.filter((a) => !retired.includes(a)).map((a) => a.id), ...created.map((c) => c.id)];
    const settings = Object.fromEntries(Object.entries(TEMPLATE.prompt).filter(([k]) => k !== "prompt" && !OWNER_SETTINGS.has(k)));
    onStep("Updating the agent");
    await api("PATCH", `/v1/convai/agents/${found.id}`, { key, body: {
      tags: stampTags(agent.tags),
      conversation_config: {
        conversation: TEMPLATE.conversation,
        agent: { prompt: { ...settings, prompt: TEMPLATE.prompt.prompt, tool_ids: toolIds } },
      },
      platform_settings: { overrides: mergeDeep(agent.platform_settings?.overrides, TEMPLATE.overrides) },
    } });
  } catch (e) {
    for (const u of updated) await api("PATCH", `/v1/convai/tools/${u.id}`, { key, body: { tool_config: u.before } }).catch(() => {});
    for (const c of created) await api("DELETE", `/v1/convai/tools/${c.id}`, { key }).catch(() => {});
    throw e;
  }
  return { created: created.map((c) => c.name), updated: updated.map((u) => u.name), detached: retired.map((a) => a.config.name) };
}

// name/tags default to the repo's; tests pass their own so scratch agents are easy to spot.
export async function createAgent(key, onStep = () => {}, { name = TEMPLATE.name, tags = TEMPLATE.tags } = {}) {
  const toolIds = [];
  try {
    for (const [i, tool] of TEMPLATE.tools.entries()) {
      onStep(`Creating tool ${i + 1} of ${TEMPLATE.tools.length}: ${tool.name}`);
      const r = await api("POST", "/v1/convai/tools", { key, body: { tool_config: tool } });
      toolIds.push(r.id || r.tool_id);
    }
    onStep("Creating the agent");
    const r = await api("POST", "/v1/convai/agents/create", { key, body: {
      name,
      tags: stampTags(tags),
      conversation_config: {
        agent: { first_message: TEMPLATE.first_message, language: TEMPLATE.language, prompt: { ...TEMPLATE.prompt, tool_ids: toolIds } },
        conversation: TEMPLATE.conversation,
      },
      platform_settings: { overrides: TEMPLATE.overrides },
    } });
    return r.agent_id;
  } catch (e) {
    // Leave nothing half-made behind.
    for (const id of toolIds) await api("DELETE", `/v1/convai/tools/${id}`, { key }).catch(() => {});
    throw e;
  }
}

// ---------- local install ----------
const LAUNCHER_SCRIPT = `#!/bin/zsh -f
# hf-elevenagent launcher: finds Node 22+ even when HyperFrames starts it with a
# bare PATH, then runs the bridge. Installed by \`hf-elevenagent setup\`.
emulate -L zsh
setopt null_glob
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
node_bin=""
for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node $HOME/.nvm/versions/node/*/bin/node(On) $HOME/.volta/bin/node $HOME/.local/share/fnm/node-versions/*/installation/bin/node(On); do
  [[ -x "$c" ]] || continue
  major=$("$c" -p 'process.versions.node.split(".")[0]' 2>/dev/null)
  if [[ -n "$major" && "$major" -ge 22 ]]; then node_bin="$c"; break; fi
done
if [[ -z "$node_bin" ]]; then
  print "hf-elevenagent needs Node 22 or newer (brew install node)."
  exit 127
fi
export PATH="\${node_bin:h}:$PATH"
exec "$node_bin" "${INSTALL_DIR}/bin/hf-elevenagent.mjs" "$@"
`;

function install() {
  if (path.resolve(PKG_ROOT) !== path.resolve(INSTALL_DIR)) {
    fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
    fs.mkdirSync(INSTALL_DIR, { recursive: true });
    for (const part of ["bin", "src", "agent", "package.json", "README.md"]) {
      const from = path.join(PKG_ROOT, part);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(INSTALL_DIR, part), { recursive: true });
    }
  }
  // An early single-file version lived one folder up; remove it.
  fs.rmSync(path.join(path.dirname(INSTALL_DIR), "bridge.mjs"), { force: true });
  fs.mkdirSync(path.dirname(LAUNCHER), { recursive: true });
  fs.writeFileSync(LAUNCHER, LAUNCHER_SCRIPT, { mode: 0o755 });
  fs.chmodSync(LAUNCHER, 0o755);
}
const onPath = () => (process.env.PATH || "").split(":").some((p) => path.resolve(p) === path.dirname(LAUNCHER));

// ---------- HyperFrames' list of custom agents ----------
// HyperFrames keeps custom agents in custom-harnesses.json in its settings
// folder ({ harnesses: [{ id, label, command, args }] }) and the chosen agent in
// harness.json ({ engine: id }). From the app itself (build b1415): it reads both
// files fresh whenever it lists agents or starts a run, and writes them only when
// someone adds, removes or picks an agent there. It keeps no other record of a
// custom agent: the warning it shows when you add one by hand isn't stored. An
// entry counts when its id starts with "custom:", label and command are text and
// args is a list. We add or remove only our own entry, keep every other entry
// and field, back the file up first, and replace it in one step.
export const HF_LABEL = "ElevenAgents";
const harnessFile = () => path.join(hfDataDir(), "custom-harnesses.json");
const choiceFile = () => path.join(hfDataDir(), "harness.json");
export const HF_BACKUP = ".hf-elevenagent-backup"; // appended to the file name

function readHF(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? { exists: false, data: {} } : { error: e.message }; }
  try { const data = JSON.parse(text); return isObj(data) ? { exists: true, data } : { error: "not a settings file" }; }
  catch { return { error: "not valid JSON" }; }
}
function writeHF(file, data) {
  let mode = 0o644;
  try { mode = fs.statSync(file).mode & 0o777; } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, file);
}
function backupHF(file) {
  if (!fs.existsSync(file)) return null;
  fs.copyFileSync(file, file + HF_BACKUP);
  return file + HF_BACKUP;
}
// The id HyperFrames itself would give this label: "custom:" plus a slug, with -2, -3… if taken.
export function hfEntryId(label, taken = []) {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  let id = `custom:${slug}`;
  for (let i = 2; taken.includes(id); i++) id = `custom:${slug}-${i}`;
  return id;
}
const entries = (data) => (Array.isArray(data?.harnesses) ? data.harnesses : []);
export const hfFolderExists = () => fs.existsSync(hfDataDir());
export const hyperFramesEntry = (launcher = LAUNCHER) => entries(readHF(harnessFile()).data).find((h) => h?.command === launcher) || null;
export const hyperFramesChoice = () => readHF(choiceFile()).data?.engine ?? null;
export const hyperFramesOpen = () => spawnSync("pgrep", ["-x", "HyperFrames"]).status === 0;

// Returns { ok, entry, already, backup } or { ok: false, why }.
export function addToHyperFrames({ launcher = LAUNCHER, label = HF_LABEL } = {}) {
  if (!hfFolderExists()) return { ok: false, why: "HyperFrames hasn't been opened on this Mac yet" };
  const file = harnessFile();
  const r = readHF(file);
  if (r.error) return { ok: false, why: `couldn't read ${tilde(file)} (${r.error})` };
  if (r.data.harnesses !== undefined && !Array.isArray(r.data.harnesses)) return { ok: false, why: `${tilde(file)} isn't laid out as expected` };
  const list = entries(r.data);
  const have = list.find((h) => h?.command === launcher);
  if (have) return { ok: true, entry: have, already: true };
  const entry = { id: hfEntryId(label, list.map((h) => h?.id)), label, command: launcher, args: [] };
  const backup = backupHF(file);
  writeHF(file, { ...r.data, harnesses: [...list, entry] });
  return { ok: true, entry, backup };
}

// Makes our entry the agent HyperFrames picks for chats (projects that have
// their own pick keep it). Only ever called after the user said yes.
export function chooseInHyperFrames(id) {
  const file = choiceFile();
  const r = readHF(file);
  if (r.error) return { ok: false, why: `couldn't read ${tilde(file)} (${r.error})` };
  const backup = backupHF(file);
  writeHF(file, { ...r.data, engine: id });
  return { ok: true, backup };
}

// Removes only entries whose command is our launcher. If one was the chosen
// agent, marks the choice "removed:<label>", as HyperFrames does itself.
export function removeFromHyperFrames({ launcher = LAUNCHER } = {}) {
  const file = harnessFile();
  const r = readHF(file);
  if (r.error) return { removed: [], why: `couldn't read ${tilde(file)} (${r.error})` };
  const ours = entries(r.data).filter((h) => h?.command === launcher);
  if (!ours.length) return { removed: [] };
  const backup = backupHF(file);
  writeHF(file, { ...r.data, harnesses: entries(r.data).filter((h) => h?.command !== launcher) });
  const choice = readHF(choiceFile());
  const chosen = ours.find((h) => h.id === choice.data?.engine);
  if (chosen && !choice.error) { backupHF(choiceFile()); writeHF(choiceFile(), { ...choice.data, engine: `removed:${chosen.label}` }); }
  return { removed: ours, backup, wasChosen: !!chosen };
}

const copyToClipboard = (text) => { try { return spawnSync("pbcopy", { input: text }).status === 0; } catch { return false; } };
const openApp = () => { try { spawn("open", ["-a", HF_APP || "HyperFrames"], { stdio: "ignore", detached: true }).unref(); } catch {} };
const openUrl = (url) => { try { spawn("open", [url], { stdio: "ignore", detached: true }).unref(); } catch {} };

// ---------- the wizard ----------
export function parseArgs(argv) {
  const o = { yes: argv.includes("--yes") || argv.includes("-y"), agent: null };
  const i = argv.findIndex((a) => a === "--agent" || a.startsWith("--agent="));
  if (i >= 0) o.agent = (argv[i].includes("=") ? argv[i].split("=")[1] : argv[i + 1]) || "";
  return o;
}

export async function setup(argv) {
  const opts = parseArgs(argv);
  if (opts.agent !== null && !/^[\w-]{6,}$/.test(opts.agent)) { out("Usage: hf-elevenagent setup --agent <agent_id>   (the ID from the agent's page in ElevenLabs)"); return 2; }
  const auto = opts.yes || !process.stdin.isTTY || !process.stdout.isTTY;
  return auto ? setupAuto(opts) : setupInteractive(opts);
}

const STEPS = ["Computer", "API key", "Agent", "Install", "HyperFrames"];
function header(stepsDone, current) {
  const line = STEPS.map((s, i) => (i < stepsDone ? c.green("✓ " + s) : i === stepsDone ? c.accentBold("◆ " + s) : c.faint("○ " + s))).join(c.faint("  ─  "));
  return card("ElevenAgents for HyperFrames", `setup · v${VERSION}`, [line, ...(current ? [c.gray(current)] : [])]);
}

// The agent to connect: the one named with --agent, else the one this computer
// already uses (so running setup again updates it), else a search.
async function getAgent(key, id) {
  try { return { found: evaluate(await api("GET", `/v1/convai/agents/${encodeURIComponent(id)}`, { key })) }; }
  catch (e) { return { why: e.status === 404 || e.status === 422 ? "there's no agent with that ID in this key's workspace" : e.message }; }
}

async function setupInteractive(opts) {
  const result = await session(async () => {
    // 1. Computer
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    const checks = [
      [nodeMajor >= 22, `Node ${process.versions.node}`, "needs Node 22 or newer (brew install node)"],
      [!!HF_APP, HF_APP ? `HyperFrames app found` : "HyperFrames app not found", "install it from hyperframes.dev, then rerun setup"],
      [process.platform === "darwin", process.platform === "darwin" ? "macOS" : process.platform, "built and tested on macOS"],
    ];
    const ok = await message({ header: header(0, "Checking this computer"), body: [
      ...checks.map(([pass, label, fix]) => "  " + (pass ? c.green("✓ ") + label : c.yellow("! ") + label + c.gray("  — " + fix))),
      "",
      "  " + c.gray("This sets up an ElevenLabs agent as a HyperFrames custom agent: it edits your"),
      "  " + c.gray("project, runs checks and renders, and can make narration, music and sound effects."),
    ], hint: [["⏎", "continue"], ["esc", "quit"]] });
    if (!ok || nodeMajor < 22) return { cancelled: true };

    // 2. API key
    let key = null, keyFrom = null;
    const sources = keySources();
    for (const s of sources) {
      const chk = await withSpinner(header(1), `Checking the key from ${s.from}…`, () => checkKey(s.key));
      if (!chk.ok) continue;
      const use = await pickList({ header: header(1, "ElevenLabs API key"), items: [
        { value: "use", label: "Use this key", detail: c.gray(`${s.from}  ·  …${s.key.slice(-4)}`) },
        { value: "new", label: "Enter a different key", detail: c.gray("for another workspace") },
      ], hint: [["↑↓", "move"], ["⏎", "choose"], ["esc", "quit"]] });
      if (use === undefined) return { cancelled: true };
      if (use === "use") { key = s.key; keyFrom = s.from; }
      break;
    }
    if (!key) {
      const how = await pickList({ header: header(1, "ElevenLabs API key"), items: [
        { value: "open", label: "Open the API keys page", detail: c.gray("in your browser, to create a key") },
        { value: "paste", label: "I have a key to paste", detail: "" },
      ], footer: [
        "  " + c.bold("The key needs these permissions:"),
        "  " + c.gray("Agents") + "  " + c.faint("required"),
        "  " + c.gray("Text to Speech, Sound Effects, Music, Speech to Text, Image & Video"),
        "  " + c.faint("for narration, sound effects, music, captions, and images and video"),
        "",
      ], hint: [["↑↓", "move"], ["⏎", "choose"], ["esc", "quit"]] });
      if (how === undefined) return { cancelled: true };
      if (how === "open") openUrl(KEY_PAGE);
    }
    while (!key) {
      const entered = await textInput({ header: header(1, "ElevenLabs API key"), label: "Paste your ElevenLabs API key", mask: true,
        hint: "elevenlabs.io → Developers → API Keys. It needs Agents, plus Text to Speech, Sound Effects, Music, Speech to Text and Image & Video for those features.",
        validate: (v) => (!v ? "Paste a key first." : !v.startsWith("sk_") ? "ElevenLabs keys start with sk_" : null) });
      if (entered === undefined) return { cancelled: true };
      const chk = await withSpinner(header(1), "Checking the key with ElevenLabs…", () => checkKey(entered));
      if (!chk.ok) { await message({ header: header(1, "ElevenLabs API key"), body: ["  " + c.red("✗ " + chk.why)], hint: [["⏎", "try again"]] }); continue; }
      fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(KEY_FILE, entered + "\n", { mode: 0o600 });
      key = entered; keyFrom = tilde(KEY_FILE);
    }
    const access = await withSpinner(header(1), "Checking what this key can use…", () => keyAccess(key));

    // 3. Agent
    let f = null, agentNote = "";
    if (opts.agent) {
      const got = await withSpinner(header(2), "Looking up that agent…", () => getAgent(key, opts.agent));
      if (!got.found) { await message({ header: header(2), body: ["  " + c.red(`✗ Couldn't use agent ${opts.agent}: ${got.why}.`)], hint: [["⏎", "quit"]] }); return { cancelled: true }; }
      f = got.found;
      if (!f.candidate) {
        const go = await pickList({ header: header(2, `“${f.name}” doesn't look like a HyperFrames agent`), items: [
          { value: true, label: "Turn it into the HyperFrames agent", detail: c.yellow("replaces its instructions and adds the tools") },
          { value: false, label: "Quit", detail: c.gray("nothing is changed") },
        ] });
        if (!go) return { cancelled: true };
      }
    } else {
      const current = config().agent_id;
      const found = await withSpinner(header(2), "Looking for the HyperFrames agent in your workspace…", async () => {
        const list = await findAgents(key);
        if (current && !list.some((x) => x.id === current)) { const got = await getAgent(key, current); if (got.found) list.unshift(got.found); }
        return list.sort((x, y) => (y.id === current) - (x.id === current));
      });
      const items = found.map((x) => ({
        value: x.id, label: clip(x.name, 34), labelWidth: 36, marked: x.id === current ? "in use here" : undefined,
        detail: x.issues.length && x.newer ? c.yellow(newerNote(x.newer)) : x.issues.length ? c.yellow("needs an update: " + x.issues.join(", ")) : c.green("ready") + c.gray(`  ${x.model}${x.effort ? " · " + x.effort : ""}`),
      }));
      items.push({ value: "__create__", label: found.length ? "Create a fresh copy" : "Create it in my workspace", labelWidth: 36,
        detail: c.gray(`adds the agent and its ${TEMPLATE.tools.length} tools`), group: found.length ? "Or" : undefined });
      const choice = await pickList({ header: header(2, found.length ? `Found ${found.length} matching agent${found.length > 1 ? "s" : ""} in this workspace` : "No HyperFrames agent in this workspace yet"),
        items, hint: [["↑↓", "move"], ["⏎", "choose"], ["esc", "quit"]] });
      if (choice === undefined) return { cancelled: true };
      f = found.find((x) => x.id === choice) || null;
    }
    let agentId;
    if (!f) {
      let step = "Setting up the agent in your workspace…";
      try {
        agentId = await withSpinner(header(2), () => step, () => createAgent(key, (s) => (step = s)));
        agentNote = `created “${TEMPLATE.name}”`;
      } catch (e) {
        await message({ header: header(2), body: ["  " + c.red("✗ Couldn't create the agent: " + e.message), "", "  " + c.gray(`(last step: ${step})`)], hint: [["⏎", "quit"]] });
        return { cancelled: true };
      }
    } else {
      agentId = f.id; agentNote = `using “${f.name}”`;
      if (f.issues.length && f.newer) agentNote += `, left as is (${newerNote(f.newer)})`;
      else if (f.issues.length) {
        const fix = await pickList({ header: header(2, `“${f.name}” ${f.issues.join(", ")}`), items: [
          { value: true, label: "Update it", detail: c.gray("current tools, instructions and settings; keeps its model") },
          { value: false, label: "Leave it as is", detail: c.gray("it still works, with those limits") },
        ] });
        if (fix === undefined) return { cancelled: true };
        if (fix) {
          let step = "Updating the agent…";
          try {
            await withSpinner(header(2), () => step, () => syncAgent(key, f, (s) => (step = s)));
            agentNote += ", updated";
          } catch (e) {
            await message({ header: header(2), body: ["  " + c.red("✗ Couldn't update the agent: " + e.message), "", "  " + c.gray(`(last step: ${step}). It was left as it was.`)], hint: [["⏎", "continue"]] });
            agentNote += ", not updated";
          }
        }
      }
    }

    // 4. Install
    await withSpinner(header(3), "Installing the bridge…", async () => install());
    saveConfig({ agent_id: agentId });
    let pathNote = null;
    if (!onPath()) {
      const add = await pickList({ header: header(3, `${tilde(path.dirname(LAUNCHER))} isn't on your terminal PATH`), items: [
        { value: true, label: "Add it to ~/.zshrc", detail: c.gray("so `hf-elevenagent` works in new terminals") },
        { value: false, label: "Skip", detail: c.gray("HyperFrames doesn't need it") },
      ] });
      if (add) { fs.appendFileSync(path.join(os.homedir(), ".zshrc"), `\n# hf-elevenagent\nexport PATH="$HOME/.local/bin:$PATH"\n`); pathNote = "added ~/.local/bin to ~/.zshrc (open a new terminal)"; }
    }

    // 5. HyperFrames
    const hf = { entry: hyperFramesEntry() };
    if (!hf.entry && hfFolderExists()) {
      const add = await pickList({ header: header(4, "Add it to HyperFrames"), items: [
        { value: true, label: "Add it for me", detail: c.gray(`puts “${HF_LABEL}” in HyperFrames' agent list`) },
        { value: false, label: "I'll add it myself", detail: c.gray("shows what to type in HyperFrames") },
      ], footer: [
        "  " + c.gray("Setup adds one entry to HyperFrames' list of custom agents. It runs"),
        "  " + c.accent(LAUNCHER),
        "  " + c.gray("Your other agents stay as they are, and the list is backed up first."),
        "  " + c.gray("HyperFrames can stay open."),
        "",
      ] });
      if (add) {
        const r = addToHyperFrames();
        if (r.ok) Object.assign(hf, { entry: r.entry, added: true });
        else hf.why = r.why;
      }
    } else if (!hf.entry) hf.why = "HyperFrames hasn't been opened on this Mac yet";
    if (hf.entry && hyperFramesChoice() !== hf.entry.id) {
      const pick = await pickList({ header: header(4, `Make “${hf.entry.label}” the agent HyperFrames uses?`), items: [
        { value: true, label: "Yes, use it", detail: c.gray("unless a project has its own pick") },
        { value: false, label: "Not now", detail: c.gray("pick it yourself in the chat's agent menu") },
      ] });
      if (pick) { const r = chooseInHyperFrames(hf.entry.id); hf.chosen = r.ok; if (!r.ok) hf.why = r.why; }
    }
    if (!hf.entry) {
      hf.copied = copyToClipboard(LAUNCHER);
      const open = await pickList({ header: header(4, "Add it in HyperFrames"), items: [
        { value: true, label: "Open HyperFrames", detail: c.gray("then: agent picker → Add your own agent…") },
        { value: false, label: "Not now", detail: "" },
      ], footer: [
        "  " + c.gray("Name       ") + HF_LABEL,
        "  " + c.gray("Command    ") + c.accent(LAUNCHER) + (hf.copied ? c.gray("  (copied)") : ""),
        "  " + c.gray("Arguments  ") + c.faint("(leave empty)"),
        "",
      ] });
      if (open) openApp();
    }
    return { key, keyFrom, access, agentId, agentNote, pathNote, hf };
  });
  if (result.cancelled) { out(c.gray("Setup stopped. Nothing else was changed.")); return 1; }
  return finish(result);
}

async function setupAuto(opts) {
  out(c.bold(`hf-elevenagent setup v${VERSION}`) + c.gray(" (automatic)"));
  if (Number(process.versions.node.split(".")[0]) < 22) { out("Needs Node 22 or newer."); return 1; }
  let key = null, keyFrom = null;
  for (const s of keySources()) { if ((await checkKey(s.key)).ok) { key = s.key; keyFrom = s.from; break; } }
  if (!key) {
    out("No working ElevenLabs API key found. Run setup in a terminal to paste one, or set ELEVENLABS_API_KEY.");
    out(`Create a key at ${KEY_PAGE}`);
    out("It needs Agents, plus Text to Speech, Sound Effects, Music, Speech to Text and Image & Video for those features.");
    return 1;
  }
  out(`  ✓ key from ${keyFrom}`);
  const access = await keyAccess(key);
  out("    " + accessLine(access));

  let f = null, agentNote;
  if (opts.agent) {
    const got = await getAgent(key, opts.agent);
    if (!got.found) { out(`  ✗ Couldn't use agent ${opts.agent}: ${got.why}.`); return 1; }
    if (!got.found.candidate) { out(`  ✗ “${got.found.name}” doesn't look like a HyperFrames agent, so setup won't change it on its own. Run setup in a terminal to choose.`); return 1; }
    f = got.found;
  } else {
    const current = config().agent_id;
    const got = current ? await getAgent(key, current) : {};
    if (got.found?.candidate) f = got.found;
    else {
      if (current) out("  · the agent this computer used isn't in this key's workspace any more; looking for another");
      const found = await findAgents(key);
      f = found.find((x) => !x.issues.length) || found[0] || null;
    }
  }
  let agentId;
  if (f) {
    agentId = f.id; agentNote = `using “${f.name}”`;
    if (f.issues.length) {
      try { await syncAgent(key, f, (s) => out("  · " + s)); agentNote += ", updated"; }
      catch (e) { out(`  ! Couldn't update it (${clip(e.message, 200)}); it was left as it was.`); agentNote += ", not updated"; }
    }
  } else {
    agentId = await createAgent(key, (s) => out("  · " + s)); agentNote = `created “${TEMPLATE.name}”`;
  }
  out(`  ✓ agent ${agentNote}`);
  install();
  saveConfig({ agent_id: agentId });
  out(`  ✓ installed ${tilde(LAUNCHER)}`);
  const hf = { entry: hyperFramesEntry() };
  if (!hf.entry) {
    const r = addToHyperFrames();
    if (r.ok) Object.assign(hf, { entry: r.entry, added: true });
    else hf.why = r.why;
  }
  return finish({ key, keyFrom, access, agentId, agentNote, pathNote: onPath() ? null : `add ${tilde(path.dirname(LAUNCHER))} to your PATH to run it by name`, hf });
}

async function finish({ key, keyFrom, access, agentId, agentNote, pathNote, hf }) {
  let reach = true;
  try { await api("GET", `/v1/convai/conversation/get-signed-url?agent_id=${agentId}`, { key }); } catch { reach = false; }
  const missing = (access || []).filter((a) => a.state === "no");
  const lines = [
    "",
    c.green("✓ ") + c.bold("Set up") + c.gray(`  ·  key from ${keyFrom}  ·  ${agentNote}`),
    reach ? c.green("✓ ") + "The agent answers on this key" : c.red("✗ ") + "Couldn't open a conversation with the agent on this key",
    ...(access ? ["  " + c.gray("Key: ") + accessLine(access)] : []),
    ...(missing.length ? [c.yellow("! ") + `This key can't use ${missing.map((a) => a.name).join(", ")}. Add ${missing.length > 1 ? "them" : "it"} at ${KEY_PAGE}`] : []),
    ...(pathNote ? [c.yellow("! ") + pathNote] : []),
    "",
  ];
  if (hf.entry) {
    lines.push(c.green("✓ ") + (hf.added ? `Added to HyperFrames as “${hf.entry.label}”` : `In HyperFrames as “${hf.entry.label}”`)
      + (hf.chosen ? c.gray("  ·  now the agent it uses") : c.gray("  ·  pick it in the chat's agent menu")));
    if (hf.added && hyperFramesOpen()) lines.push(c.gray("  HyperFrames is open. If the agent menu doesn't show it yet, click another app and back, or restart HyperFrames."));
    if (hf.why) lines.push(c.yellow("! ") + `Couldn't make it the agent HyperFrames uses: ${hf.why}`);
  } else {
    lines.push(c.bold("Add it to HyperFrames") + c.gray("  (agent picker → Add your own agent…)") + (hf.why ? c.gray(`  ·  ${hf.why}`) : ""),
      "",
      "  " + c.gray("Name       ") + HF_LABEL,
      "  " + c.gray("Command    ") + c.accent(LAUNCHER) + (hf.copied ? c.gray("  (on your clipboard)") : ""),
      "  " + c.gray("Arguments  ") + c.faint("(leave empty)"),
      "",
      c.gray("  Then click ") + "Add Agent" + c.gray(" on the warning and pick it in the chat."),
      c.gray("  Or run ") + "hf-elevenagent setup" + c.gray(" again after opening HyperFrames once, and it adds it for you."));
  }
  lines.push("",
    c.bold("Handy commands"),
    "  " + c.accent("hf-elevenagent         ") + c.gray("pick the model and effort"),
    "  " + c.accent("hf-elevenagent watch   ") + c.gray("follow the agent live while HyperFrames works"),
    "  " + c.accent("hf-elevenagent doctor  ") + c.gray("check everything is working"),
    "  " + c.accent("hf-elevenagent update  ") + c.gray("get the latest version and update the agent"),
    "");
  out(lines.join("\n"));
  return reach ? 0 : 1;
}

// ---------- update ----------
// Fetches the latest version from GitHub and runs its setup, which reinstalls
// the bridge and brings the agent up to date. HF_ELEVENAGENT_REF pins a branch,
// tag or commit.
export function update(argv) {
  const ref = process.env.HF_ELEVENAGENT_REF || "main";
  const spec = `github:${GITHUB_REPO}#${ref}`;
  const npx = [path.join(path.dirname(process.execPath), "npx"), "npx"].find((p) => p === "npx" || fs.existsSync(p));
  out(c.gray(`Getting hf-elevenagent from GitHub (${GITHUB_REPO}, ${ref})…`));
  const r = spawnSync(npx, ["--yes", "--package", spec, "hf-elevenagent", "setup", "--yes", ...argv], { stdio: "inherit" });
  if (r.status === 0) return 0;
  out("");
  out("The update didn't finish. If it couldn't download from GitHub:");
  out(`  · Check your internet connection and that git works (xcode-select --install), then try again.`);
  out("  · Or, in a copy of the repository: git pull, then node bin/hf-elevenagent.mjs setup");
  return r.status || 1;
}

// ---------- uninstall ----------
export function uninstall(argv) {
  const hf = removeFromHyperFrames();
  fs.rmSync(LAUNCHER, { force: true });
  fs.rmSync(path.dirname(INSTALL_DIR), { recursive: true, force: true });
  if (argv.includes("--all")) fs.rmSync(HOME_DIR, { recursive: true, force: true });
  out("Removed the bridge and launcher" + (argv.includes("--all") ? ", plus settings, history and the usage log." : ". Settings and usage log are kept in ~/.hf-elevenagent (add --all to remove them)."));
  if (hf.removed.length) out(`Removed “${hf.removed.map((h) => h.label).join("”, “")}” from HyperFrames' agent list${hf.wasChosen ? ", so pick another agent there" : ""} (backup: ${tilde(hf.backup)}).`);
  else if (hf.why) out(`Couldn't update HyperFrames' agent list: ${hf.why}. Remove the agent from its agent picker.`);
  out("The agent in your ElevenLabs workspace was not touched.");
  return 0;
}

// ---------- doctor ----------
export async function doctor() {
  const cfg = config();
  const src = keySources()[0];
  const row = (ok, label, detail = "") => out(`  ${ok === null ? c.gray("·") : ok ? c.green("✓") : c.red("✗")} ${label}${detail ? c.gray("  " + detail) : ""}`);
  out(c.accentBold("◆ ") + c.bold("hf-elevenagent doctor") + c.gray(`  v${VERSION}`));
  row(fs.existsSync(LAUNCHER), "Launcher", tilde(LAUNCHER));
  row(!!HF_APP, "HyperFrames app", HF_APP ? tilde(HF_APP) : "not found");
  const inHF = hyperFramesEntry();
  const chosen = inHF && hyperFramesChoice() === inHF.id;
  row(inHF ? true : null, "Added in HyperFrames", inHF ? `as “${inHF.label}”${chosen ? ", the agent it uses" : ""}` : "not yet: run hf-elevenagent setup, or agent picker → Add your own agent…");
  if (!src) { row(false, "API key", "none found: run hf-elevenagent setup"); return 1; }
  const chk = await checkKey(src.key);
  row(chk.ok, "API key", chk.ok ? `${src.from} …${src.key.slice(-4)}` : chk.why);
  if (!chk.ok) return 1;
  const access = await keyAccess(src.key);
  const missing = access.filter((a) => a.state === "no");
  row(missing.length ? false : null, "Key can use", accessLine(access) + (missing.length ? c.gray(`  ·  add the missing ones at ${KEY_PAGE}`) : ""));
  if (!cfg.agent_id) { row(false, "Agent", "not chosen: run hf-elevenagent setup"); return 1; }
  let f;
  try {
    f = evaluate(await api("GET", `/v1/convai/agents/${cfg.agent_id}`, { key: src.key }));
    const drift = !f.issues.length ? "" : f.newer ? "  ·  " + newerNote(f.newer) : "  ·  " + f.issues.join(", ") + "  ·  run hf-elevenagent setup to update it";
    row(!f.issues.length, "Agent", `${f.name}  ·  ${f.model}${f.effort ? " · " + f.effort : ""}${drift}`);
  } catch (e) { row(false, "Agent", e.status === 404 ? "not found in this key's workspace: run hf-elevenagent setup" : e.message); return 1; }
  row(cfg.model ? true : null, "Model", cfg.model ? `${cfg.model}${cfg.effort ? " · " + cfg.effort : ""}` : "agent default (run hf-elevenagent to change)");
  // Medium and high effort often miss ElevenLabs' 15-second start limit before a whole composition is written.
  const effort = cfg.model ? cfg.effort : f.effort;
  const effortModel = cfg.model || f.model;
  if (effort === "medium" || effort === "high") row(null, "Effort", `${effort}: low is recommended for building videos (hf-elevenagent use ${effortModel} low)`);
  row(cfg.asset_tools !== false, "Audio and images", cfg.asset_tools === false ? "off (hf-elevenagent assets on)" : "on: narration, music, sound effects and images use this key's credits");
  if (cfg.asset_tools !== false) row(null, "Image model", `${cfg.image_model}: a workspace admin must approve it for API use, or set image_model in ${tilde(CONFIG)}`);
  row(cfg.video_tools === true ? true : null, "Video clips", cfg.video_tools === true ? "on: each clip can cost thousands of credits (hf-elevenagent video off)" : "off (hf-elevenagent video on)");
  return 0;
}
