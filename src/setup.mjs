// `hf-elevenagent setup`: a guided install for someone new.
//   1. checks the computer (Node, HyperFrames)
//   2. finds or asks for an ElevenLabs API key and checks it
//   3. finds the HyperFrames agent in their workspace, tunes it up, or creates it
//   4. installs the bridge and a launcher HyperFrames can run
//   5. shows exactly what to type into HyperFrames
// Run with --yes (or without a terminal) to accept every default.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_TAG, CONFIG, INSTALL_DIR, KEY_FILE, LAUNCHER, HOME_DIR, api, keySources, out, readJson, saveConfig, writeJson, clip,
} from "./core.mjs";
import { c, card, pickList, textInput, message, session, withSpinner } from "./tui.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "agent", "template.json"), "utf8"));
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
const HF_APP = ["/Applications/HyperFrames.app", path.join(os.homedir(), "Applications", "HyperFrames.app")].find((p) => fs.existsSync(p));
const HF_HARNESSES = path.join(os.homedir(), "Library", "Application Support", "HyperFrames", "custom-harnesses.json");
const tilde = (p) => p.replace(os.homedir(), "~");

// ---------- ElevenLabs checks ----------
async function checkKey(key) {
  try {
    await api("GET", "/v1/convai/agents?page_size=1", { key, timeoutMs: 15_000 });
    return { ok: true };
  } catch (e) {
    return { ok: false, why: e.status === 401 ? "ElevenLabs rejected this key (invalid or expired)." : e.status === 403 ? "This key can't use Agents. Give it Agents (ElevenAgents) access." : e.message };
  }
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
  return found.filter((f) => f.compatible).sort((x, y) => (y.issues.length === 0) - (x.issues.length === 0));
}

// When the chosen model takes longer than 15s to start a reply (slow-thinking
// models at high effort, on a big context), ElevenLabs hands that one turn to
// these instead of ending the conversation.
export const BACKUP_LLMS = { preference: "override", order: ["claude-sonnet-5-5", "gemini-3.8-flash"] };

// Present in the current instructions; an agent without it gets the template's.
const PROMPT_MARK = "ElevenLabs is the only source for generated media here.";

export function evaluate(agent) {
  const cc = agent.conversation_config || {};
  const have = new Set((cc.agent?.prompt?.tools || []).map((t) => t.name));
  const missing = TEMPLATE.tools.map((t) => t.name).filter((n) => !have.has(n));
  const ov = agent.platform_settings?.overrides?.conversation_config_override || {};
  const issues = [];
  if ((cc.conversation?.max_duration_seconds || 600) < 7200) issues.push(`requests stop after ${Math.round((cc.conversation?.max_duration_seconds || 600) / 60)} min`);
  if (!ov.agent?.prompt?.llm || !ov.agent?.prompt?.reasoning_effort) issues.push("model switching is off");
  if (!cc.conversation?.text_only) issues.push("not text-only");
  if ((cc.agent?.prompt?.cascade_timeout_seconds ?? 4) < 15) issues.push("slow models time out");
  if (cc.agent?.prompt?.backup_llm_config?.preference === "disabled") issues.push("no backup model");
  if (!(cc.agent?.prompt?.prompt || "").includes(PROMPT_MARK)) issues.push("older instructions");
  return {
    id: agent.agent_id, name: agent.name, model: cc.agent?.prompt?.llm, effort: cc.agent?.prompt?.reasoning_effort,
    compatible: missing.length === 0, missing, issues, overrides: agent.platform_settings?.overrides || {},
  };
}

export async function tuneUp(key, found) {
  const overrides = structuredClone(found.overrides || {});
  overrides.conversation_config_override ??= {};
  const o = overrides.conversation_config_override;
  o.agent ??= {}; o.agent.prompt ??= {}; o.conversation ??= {};
  o.agent.prompt.llm = true; o.agent.prompt.reasoning_effort = true; o.conversation.text_only = true;
  await api("PATCH", `/v1/convai/agents/${found.id}`, { key, body: {
    conversation_config: {
      conversation: { text_only: true, max_duration_seconds: 7200 },
      agent: { prompt: { cascade_timeout_seconds: 15, backup_llm_config: BACKUP_LLMS,
        ...(found.issues?.includes("older instructions") ? { prompt: TEMPLATE.prompt.prompt } : {}) } },
    },
    platform_settings: { overrides },
  } });
}

export async function createAgent(key, onStep = () => {}) {
  const toolIds = [];
  try {
    for (const [i, tool] of TEMPLATE.tools.entries()) {
      onStep(`Creating tool ${i + 1} of ${TEMPLATE.tools.length}: ${tool.name}`);
      const r = await api("POST", "/v1/convai/tools", { key, body: { tool_config: tool } });
      toolIds.push(r.id || r.tool_id);
    }
    onStep("Creating the agent");
    const r = await api("POST", "/v1/convai/agents/create", { key, body: {
      name: TEMPLATE.name,
      tags: TEMPLATE.tags,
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
const alreadyInHyperFrames = () => (readJson(HF_HARNESSES, {}).harnesses || []).find((h) => h.command === LAUNCHER);

// ---------- the wizard ----------
export async function setup(argv) {
  const auto = argv.includes("--yes") || !process.stdin.isTTY || !process.stdout.isTTY;
  return auto ? setupAuto() : setupInteractive();
}

function header(stepsDone, current) {
  const steps = ["Computer", "API key", "Agent", "Install"];
  const line = steps.map((s, i) => (i < stepsDone ? c.green("✓ " + s) : i === stepsDone ? c.accentBold("◆ " + s) : c.faint("○ " + s))).join(c.faint("  ─  "));
  return card("ElevenAgents for HyperFrames", `setup · v${VERSION}`, [line, ...(current ? [c.gray(current)] : [])]);
}

async function setupInteractive() {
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
    while (!key) {
      const entered = await textInput({ header: header(1, "ElevenLabs API key"), label: "Paste your ElevenLabs API key", mask: true,
        hint: "elevenlabs.io → Developers → API Keys. It needs Agents access, plus Text to Speech, Sound Effects and Music for audio.",
        validate: (v) => (!v ? "Paste a key first." : !v.startsWith("sk_") ? "ElevenLabs keys start with sk_" : null) });
      if (entered === undefined) return { cancelled: true };
      const chk = await withSpinner(header(1), "Checking the key with ElevenLabs…", () => checkKey(entered));
      if (!chk.ok) { await message({ header: header(1, "ElevenLabs API key"), body: ["  " + c.red("✗ " + chk.why)], hint: [["⏎", "try again"]] }); continue; }
      fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(KEY_FILE, entered + "\n", { mode: 0o600 });
      key = entered; keyFrom = tilde(KEY_FILE);
    }

    // 3. Agent
    let agentId = null, agentNote = "";
    const found = await withSpinner(header(2), "Looking for the HyperFrames agent in your workspace…", () => findAgents(key));
    const items = found.map((f) => ({
      value: f.id, label: clip(f.name, 34), labelWidth: 36,
      detail: f.issues.length ? c.yellow("needs a tune-up: " + f.issues.join(", ")) : c.green("ready") + c.gray(`  ${f.model}${f.effort ? " · " + f.effort : ""}`),
    }));
    items.push({ value: "__create__", label: found.length ? "Create a fresh copy" : "Create it in my workspace", labelWidth: 36,
      detail: c.gray(`adds the agent and its ${TEMPLATE.tools.length} tools`), group: found.length ? "Or" : undefined });
    const choice = await pickList({ header: header(2, found.length ? `Found ${found.length} matching agent${found.length > 1 ? "s" : ""} in this workspace` : "No HyperFrames agent in this workspace yet"),
      items, hint: [["↑↓", "move"], ["⏎", "choose"], ["esc", "quit"]] });
    if (choice === undefined) return { cancelled: true };
    if (choice === "__create__") {
      let step = "Setting up the agent in your workspace…";
      try {
        agentId = await withSpinner(header(2), () => step, () => createAgent(key, (s) => (step = s)));
        agentNote = `created “${TEMPLATE.name}”`;
      } catch (e) {
        await message({ header: header(2), body: ["  " + c.red("✗ Couldn't create the agent: " + e.message), "", "  " + c.gray(`(last step: ${step})`)], hint: [["⏎", "quit"]] });
        return { cancelled: true };
      }
    } else {
      const f = found.find((x) => x.id === choice);
      agentId = f.id; agentNote = `using “${f.name}”`;
      if (f.issues.length) {
        const fix = await pickList({ header: header(2, `“${f.name}” ${f.issues.join(", ")}`), items: [
          { value: true, label: "Fix it", detail: c.gray("2-hour limit, model switching, 15s wait for slow models") },
          { value: false, label: "Leave it as is", detail: c.gray("it still works, with those limits") },
        ] });
        if (fix === undefined) return { cancelled: true };
        if (fix) { await withSpinner(header(2), "Updating the agent…", () => tuneUp(key, f)); agentNote += ", tuned up"; }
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
    return { key, keyFrom, agentId, agentNote, pathNote };
  });
  if (result.cancelled) { out(c.gray("Setup stopped. Nothing else was changed.")); return 1; }
  return finish(result);
}

async function setupAuto() {
  out(c.bold(`hf-elevenagent setup v${VERSION}`) + c.gray(" (automatic)"));
  if (Number(process.versions.node.split(".")[0]) < 22) { out("Needs Node 22 or newer."); return 1; }
  let key = null, keyFrom = null;
  for (const s of keySources()) { if ((await checkKey(s.key)).ok) { key = s.key; keyFrom = s.from; break; } }
  if (!key) { out("No working ElevenLabs API key found. Set ELEVENLABS_API_KEY or run setup in a terminal."); return 1; }
  out(`  ✓ key from ${keyFrom}`);
  const found = await findAgents(key);
  let agentId, agentNote;
  const ready = found.find((f) => !f.issues.length) || found[0];
  if (ready) {
    agentId = ready.id; agentNote = `using “${ready.name}”`;
    if (ready.issues.length) { await tuneUp(key, ready); agentNote += ", tuned up"; }
  } else {
    agentId = await createAgent(key, (s) => out("  · " + s)); agentNote = `created “${TEMPLATE.name}”`;
  }
  out(`  ✓ agent ${agentNote}`);
  install();
  saveConfig({ agent_id: agentId });
  return finish({ key, keyFrom, agentId, agentNote, pathNote: onPath() ? null : `add ${tilde(path.dirname(LAUNCHER))} to your PATH to run it by name` });
}

async function finish({ key, keyFrom, agentId, agentNote, pathNote }) {
  let reach = true;
  try { await api("GET", `/v1/convai/conversation/get-signed-url?agent_id=${agentId}`, { key }); } catch { reach = false; }
  const inHF = alreadyInHyperFrames();
  const lines = [
    "",
    c.green("✓ ") + c.bold("Set up") + c.gray(`  ·  key from ${keyFrom}  ·  ${agentNote}`),
    reach ? c.green("✓ ") + "The agent answers on this key" : c.red("✗ ") + "Couldn't open a conversation with the agent on this key",
    ...(pathNote ? [c.yellow("! ") + pathNote] : []),
    "",
  ];
  if (inHF) {
    lines.push(c.green("✓ ") + `Already added in HyperFrames as “${inHF.label}”. You're ready to go.`);
  } else {
    lines.push(c.bold("Add it to HyperFrames") + c.gray("  (agent picker → Add your own agent…)"),
      "",
      "  " + c.gray("Name       ") + "ElevenAgents",
      "  " + c.gray("Command    ") + c.accent(LAUNCHER),
      "  " + c.gray("Arguments  ") + c.faint("(leave empty)"),
      "",
      c.gray("  Then click ") + "Add Agent" + c.gray(" on the warning and pick it in the chat."));
  }
  lines.push("",
    c.bold("Handy commands"),
    "  " + c.accent("hf-elevenagent         ") + c.gray("pick the model and effort"),
    "  " + c.accent("hf-elevenagent usage   ") + c.gray("credits and tokens per day"),
    "  " + c.accent("hf-elevenagent doctor  ") + c.gray("check everything is working"),
    "");
  out(lines.join("\n"));
  return reach ? 0 : 1;
}

// ---------- uninstall ----------
export function uninstall(argv) {
  fs.rmSync(LAUNCHER, { force: true });
  fs.rmSync(path.dirname(INSTALL_DIR), { recursive: true, force: true });
  if (argv.includes("--all")) fs.rmSync(HOME_DIR, { recursive: true, force: true });
  out("Removed the bridge and launcher" + (argv.includes("--all") ? ", plus settings, history and the usage log." : ". Settings and usage log are kept in ~/.hf-elevenagent (add --all to remove them)."));
  out("The agent in your ElevenLabs workspace was not touched. Remove the custom agent in HyperFrames from its agent picker.");
  return 0;
}

// ---------- doctor ----------
export async function doctor() {
  const cfg = readJson(CONFIG, {});
  const src = keySources()[0];
  const row = (ok, label, detail = "") => out(`  ${ok === null ? c.gray("·") : ok ? c.green("✓") : c.red("✗")} ${label}${detail ? c.gray("  " + detail) : ""}`);
  out(c.accentBold("◆ ") + c.bold("hf-elevenagent doctor") + c.gray(`  v${VERSION}`));
  row(fs.existsSync(LAUNCHER), "Launcher", tilde(LAUNCHER));
  row(!!HF_APP, "HyperFrames app", HF_APP ? tilde(HF_APP) : "not found");
  const inHF = alreadyInHyperFrames();
  row(inHF ? true : null, "Added in HyperFrames", inHF ? `as “${inHF.label}”` : "not yet: agent picker → Add your own agent…");
  if (!src) { row(false, "API key", "none found: run hf-elevenagent setup"); return 1; }
  const chk = await checkKey(src.key);
  row(chk.ok, "API key", chk.ok ? `${src.from} …${src.key.slice(-4)}` : chk.why);
  if (!chk.ok) return 1;
  if (!cfg.agent_id) { row(false, "Agent", "not chosen: run hf-elevenagent setup"); return 1; }
  try {
    const f = evaluate(await api("GET", `/v1/convai/agents/${cfg.agent_id}`, { key: src.key }));
    row(f.compatible && !f.issues.length, "Agent", `${f.name}  ·  ${f.model}${f.effort ? " · " + f.effort : ""}${f.issues.length ? "  ·  " + f.issues.join(", ") : ""}${f.missing.length ? "  ·  missing tools: " + f.missing.join(", ") : ""}`);
  } catch (e) { row(false, "Agent", e.status === 404 ? "not found in this key's workspace: run hf-elevenagent setup" : e.message); return 1; }
  row(cfg.model ? true : null, "Model", cfg.model ? `${cfg.model}${cfg.effort ? " · " + cfg.effort : ""}` : "agent default (run hf-elevenagent to change)");
  row(cfg.asset_tools !== false, "Audio generation", cfg.asset_tools === false ? "off (hf-elevenagent assets on)" : "on: narration, music and sound effects use this key's credits");
  return 0;
}
