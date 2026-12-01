// Shared pieces every tool module uses: the project sandbox, text reading, the
// `npx hyperframes` runner, render jobs, asset files and the asset ledger, and
// drafted files. Tool modules live in src/tools/; see docs/tool-authoring.md.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { stripAnsi, tail } from "./core.mjs";

export const SKIP_DIRS = new Set(["node_modules", ".git", ".hyperframes", ".cache", ".next", "dist", ".DS_Store"]);
export const SECRET_RE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_rsa.*|\.npmrc|credentials\.json)$/i;
export const CHECKS = ["lint", "check", "timeline", "info", "compositions", "keyframes"];
export const TOOL_BUDGET_MS = 110_000; // the agent waits 120s for each client tool

// ---------- project sandbox ----------
export class Project {
  constructor(root, { readOnly = false, guidePaths = new Set() } = {}) {
    this.root = root;
    this.readOnly = readOnly;
    this.guidePaths = guidePaths; // absolute .md files the request named
    this.skillRoots = [path.join(os.homedir(), ".claude", "skills"), path.join(os.homedir(), ".agents", "skills")];
    // HyperFrames' own bundled guides are read-only reference material too.
    this.guideRoots = [...this.skillRoots, path.join(os.homedir(), "Library", "Application Support", "HyperFrames", "guides")];
  }
  inside(abs) { return abs === this.root || abs.startsWith(this.root + path.sep); }
  // Resolve a project-relative path; follows symlinks of existing parents.
  resolve(p, { write = false } = {}) {
    if (typeof p !== "string" || !p.trim()) throw new Error("A relative path is required.");
    if (path.isAbsolute(p)) throw new Error("Use a project-relative path, not an absolute one.");
    const abs = path.resolve(this.root, p);
    let probe = abs;
    while (!fs.existsSync(probe) && probe !== this.root) probe = path.dirname(probe);
    const real = path.join(fs.realpathSync(probe), path.relative(probe, abs));
    if (!this.inside(real)) throw new Error(`${p} is outside the project.`);
    const rel = path.relative(this.root, real).split(path.sep).join("/");
    if (SECRET_RE.test(rel)) throw new Error(`${p} looks like a secrets file; it is off limits.`);
    if (write && rel.split("/").some((seg) => SKIP_DIRS.has(seg))) throw new Error(`${p} is inside a protected folder.`);
    return { abs: real, rel: rel || "." };
  }
  // read_file also accepts @reference/ guides and installed Markdown guide paths.
  resolveReadable(p) {
    if (typeof p === "string" && (p.startsWith("@reference/") || path.isAbsolute(p)) && isHeygenMediaGuide(p)) {
      throw new Error("The media-use guide is for HeyGen's media tools, which this setup doesn't use. Use the ElevenLabs tools instead (create_narration, create_music, create_sound_effect, transcribe_media, create_image).");
    }
    if (typeof p === "string" && p.startsWith("@reference/")) {
      const sub = p.slice("@reference/".length);
      if (!sub.endsWith(".md") || sub.includes("..")) throw new Error("Only Markdown guides can be read from @reference/.");
      for (const r of this.skillRoots) {
        const abs = path.join(r, sub);
        if (fs.existsSync(abs)) return { abs, rel: p };
      }
      throw new Error(`No guide at ${p}.`);
    }
    if (typeof p === "string" && path.isAbsolute(p)) {
      const abs = path.resolve(p); // not realpath: installed skills are often symlinks
      const ok = abs.endsWith(".md") && (this.guidePaths.has(abs) || this.guideRoots.some((r) => abs.startsWith(r + path.sep)));
      if (!ok) throw new Error("Absolute paths are limited to Markdown guides: the ones named in the request, installed skills, and HyperFrames' own guides.");
      if (!fs.existsSync(abs)) throw new Error(`No guide at ${p}.`);
      return { abs, rel: p };
    }
    return this.resolve(p);
  }
  walk(dirAbs, onFile, limit = 4000) {
    let n = 0;
    const stack = [dirAbs];
    while (stack.length && n < limit) {
      const d = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const abs = path.join(d, e.name);
        const rel = path.relative(this.root, abs).split(path.sep).join("/");
        if (SECRET_RE.test(rel)) continue;
        if (e.isDirectory()) stack.push(abs);
        else if (e.isFile()) { n++; if (onFile(abs, rel) === false) return; }
      }
    }
  }
}

// Guards tools call first thing in run().
export function needWrite(project) {
  if (project.readOnly) throw new Error("Read-only mode: writes and commands are not allowed.");
}
export function needAssets(ctx) {
  if (!ctx.assets) throw new Error("Asset tools are off on this computer. The user can turn them on by running: hf-elevenagent assets on");
}

export function readText(abs) {
  const st = fs.statSync(abs);
  if (st.size > 3_000_000) throw new Error("File is too large to read as text.");
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error("File is binary, not UTF-8 text.");
  return buf.toString("utf8");
}

// Lines numbered the way read_file shows them: "12<tab>text". lineMax clips
// any single line longer than that many characters.
export function numberLines(lines, start = 1, lineMax = Infinity) {
  return lines.map((l, i) => `${start + i}\t${l.length > lineMax ? l.slice(0, lineMax) + " …[line clipped]" : l}`).join("\n");
}

// ---------- the authoring guide ----------
// Absolute Markdown paths named in text such as app_rules, in order of first
// appearance, that exist on disk. Paths can hold spaces ("Application Support")
// and sit in backticks, quotes or plain prose, so for each ".md" the longest
// start on its line that names a real file wins.
export function namedMarkdownPaths(text) {
  const found = [];
  for (const line of String(text || "").split("\n")) {
    for (const m of line.matchAll(/\.md\b/g)) {
      const end = m.index + 3;
      for (let s = 0; s < end; s++) {
        const ch = line[s];
        if (ch !== "/" && !(ch === "~" && line[s + 1] === "/")) continue;
        if (s > 0 && !/[\s`'"(\[<=:]/.test(line[s - 1])) continue;
        let p = line.slice(s, end);
        if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
        if (/[`"'<>|]/.test(p)) continue;
        p = path.resolve(p);
        try { if (fs.statSync(p).isFile()) { if (!found.includes(p)) found.push(p); break; } } catch {}
      }
    }
  }
  return found;
}

const HF_GUIDES = path.join(os.homedir(), "Library", "Application Support", "HyperFrames", "guides");
// HyperFrames' media-use guide is written around HeyGen's media tools, which this
// product never uses (ElevenLabs makes every sound, image and video), so it is
// neither offered nor readable.
export const isHeygenMediaGuide = (p) => /(^|[\\/@])media-use([\\/]|$)/.test(String(p));
const isMainGuide = (abs) => /(^|[\\/])(hyperframes|hyperframes-core)[\\/]SKILL\.md$/.test(abs);

// The guide the agent must follow before changing a composition, as
// { abs, ref } where ref is the path read_file accepts. In order: the HyperFrames
// guide app_rules names, any other SKILL.md it names, HyperFrames' own bundled
// guide, then installed skills. null when none exist.
export function pickGuide(project, named = []) {
  const skills = named.filter((p) => p.endsWith("SKILL.md") && !isHeygenMediaGuide(p));
  const fromRules = skills.find(isMainGuide) || skills[0];
  if (fromRules) return { abs: fromRules, ref: fromRules };
  for (const abs of [path.join(HF_GUIDES, "studio-plugin", "skills", "hyperframes", "SKILL.md"), path.join(HF_GUIDES, ".claude", "skills", "hyperframes-core", "SKILL.md")]) {
    if (fs.existsSync(abs)) return { abs, ref: abs };
  }
  for (const name of ["hyperframes", "hyperframes-core"]) {
    for (const r of project.skillRoots) {
      const abs = path.join(r, name, "SKILL.md");
      if (fs.existsSync(abs)) return { abs, ref: `@reference/${name}/SKILL.md` };
    }
  }
  return null;
}

// Guides worth knowing about beside the required one: its own references/ and
// the other installed HyperFrames skills, as paths read_file accepts. Never a
// HeyGen media guide (see isHeygenMediaGuide).
export function otherGuides(project, guide, max = 24) {
  const list = [];
  if (guide) {
    const dir = path.join(path.dirname(guide.abs), "references");
    const base = guide.ref.startsWith("@reference/") ? guide.ref.slice(0, -"SKILL.md".length) + "references/" : dir + path.sep;
    try { for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) list.push(base + f); } catch {}
  }
  const seen = new Set();
  for (const r of project.skillRoots) {
    let names = [];
    try { names = fs.readdirSync(r).filter((n) => /^hyperframes(-[\w-]+)?$/.test(n)).sort(); } catch {}
    for (const n of names) {
      const ref = `@reference/${n}/SKILL.md`;
      if (seen.has(n) || ref === guide?.ref || !fs.existsSync(path.join(r, n, "SKILL.md"))) continue;
      seen.add(n); list.push(ref);
    }
  }
  return list.slice(0, max);
}

// ---------- HyperFrames commands ----------
// This product uses ElevenLabs for every generated sound, image and video, so a
// tool may start only the HyperFrames commands below. Everything else is refused
// before a process starts: signing in, cloud render, publish, share, billing, and
// HyperFrames' own AI media (tts, transcribe, remove-background, snapshot
// --describe, audio --quality best). test/boundary.test.mjs holds this in place.
export const HF_COMMANDS = Object.freeze([
  "lint", "check", "timeline", "info", "compositions", "keyframes", // run_check
  "catalog", "add", // search_registry, add_registry_item
  "audio", "normalize-audio", "beats", // analyze_audio, match_loudness, find_beats
  "capture", "history", "render", "snapshot", // capture_website, project_history, start_render, look_at_frames
]);
// Flags no tool may pass, whatever the command: they upload, sign in, send media
// to an AI service, or overwrite the user's edits.
const HF_DENIED_FLAGS = /^--(describe|on-device|human-friendly|force|yes|cloud|lambda|cloudrun|publish|share|upload|login|auth|docker)(=|$)/;

// Throws unless args is a HyperFrames command a tool may run.
export function checkHyperframesArgs(args) {
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === "string")) throw new Error("Refused: not a HyperFrames command.");
  const [cmd, ...rest] = args;
  if (!HF_COMMANDS.includes(cmd)) throw new Error(`Refused: "hyperframes ${cmd}" is not available here. Generated media comes from the ElevenLabs tools.`);
  const bad = rest.find((a) => HF_DENIED_FLAGS.test(a));
  if (bad) throw new Error(`Refused: hyperframes ${cmd} ${bad.split("=")[0]} is not available here.`);
  const positional = rest.filter((a, i) => !a.startsWith("-") && !(i > 0 && VALUE_FLAGS.has(rest[i - 1])));
  const qi = rest.findIndex((a) => a === "--quality" || a.startsWith("--quality="));
  const quality = qi < 0 ? null : rest[qi].includes("=") ? rest[qi].split("=")[1] : rest[qi + 1];
  if (cmd === "audio" && quality != null && !["local", "fast"].includes(quality)) throw new Error("Refused: hyperframes audio runs only on this machine (--quality local or fast).");
  if (cmd === "capture" && !rest.includes("--skip-vision")) throw new Error("Refused: hyperframes capture must run with --skip-vision.");
  if (NO_POSITIONAL.has(cmd) && positional.length) {
    throw new Error(`Refused: hyperframes ${cmd} ${positional[0]} is not available here.`);
  }
  if (cmd === "history" && positional.length && !["show", "undo"].includes(positional[0])) throw new Error(`Refused: hyperframes history ${positional[0]} is not available here.`);
  return true;
}
// Commands whose positional arguments would be subcommands (timeline's edits, for one).
const NO_POSITIONAL = new Set(["lint", "check", "timeline", "info", "compositions", "keyframes", "catalog", "render", "snapshot"]);
// Flags written as two arguments ("--output x"): their value is not a positional argument.
const VALUE_FLAGS = new Set(["--output", "--format", "--quality", "--fps", "--budget", "--only", "--hop-ms", "--target", "--reference", "--lufs", "--limit", "--dir", "--at", "--frames", "--zoom", "--composition", "--range", "--element", "--type", "--tag", "--query", "--timeout"]);

// The environment every HyperFrames command runs with: plain output, and no
// usage telemetry from these runs (HYPERFRAMES_NO_TELEMETRY is the CLI's own
// documented opt-out; it applies to this process only and changes no settings).
export const HF_ENV = () => ({ ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1", HYPERFRAMES_NO_TELEMETRY: "1" });

// The HyperFrames CLI version these tools were written against. A bare
// `npx hyperframes` runs whatever copy is installed globally or left in npx's
// cache, which can be far older and lack the commands and --json output the
// tools read. So a version is always named: the one the project's own scripts
// pin (HyperFrames writes `hyperframes@X.Y.Z` into package.json) when that is
// this version or newer, otherwise this one.
export const HF_CLI_VERSION = "0.9.86";
const newerOrSame = (a, b) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
};
export function hyperframesSpec(cwd) {
  let pinned = null;
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).scripts || {};
    for (const v of Object.values(scripts)) {
      const m = String(v).match(/\bhyperframes@(\d+\.\d+\.\d+)(?![\w.-])/);
      if (m && (!pinned || newerOrSame(m[1], pinned))) pinned = m[1];
    }
  } catch {}
  return `hyperframes@${pinned && newerOrSame(pinned, HF_CLI_VERSION) ? pinned : HF_CLI_VERSION}`;
}

// Start `npx --yes hyperframes@<version> <args>` after checking it against the
// list above. Throws on a refused command; the caller owns the child process.
export function spawnHyperframes(args, cwd) {
  checkHyperframesArgs(args);
  return spawn("npx", ["--yes", hyperframesSpec(cwd), ...args], { cwd, env: HF_ENV(), stdio: ["ignore", "pipe", "pipe"], detached: true });
}

// Run `npx --yes hyperframes@<version> <args>` in cwd and collect its output. Never throws:
// resolves { code, text }, with code 127 if npx could not start and 126 if the
// command is not one a tool may run.
export function runHyperframes(args, cwd, { timeoutMs = TOOL_BUDGET_MS - 5_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnHyperframes(args, cwd); } catch (e) { return resolve({ code: 126, text: e.message }); }
    let mixed = "", out = "", err = "", note = "";
    child.stdout.on("data", (d) => { mixed += d; out += d; });
    child.stderr.on("data", (d) => { mixed += d; err += d; });
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGTERM"); } catch {} note = "\n[stopped: took longer than the tool time limit]"; }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, text: `Could not start npx: ${e.message}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, text: stripAnsi(commandOutput(args, { mixed, out, err }) + note) }); });
  });
}

// What a tool reads back from a command. Output normally stays in the order it
// arrived. With --json, HyperFrames prints the JSON on stdout and its log lines
// on stderr, and the two arrive in no fixed order, so a log line can land after
// or inside the JSON. Put the log lines first and the JSON last, whole.
export function commandOutput(args, { mixed = "", out = "", err = "" } = {}) {
  if (!args.includes("--json")) return mixed;
  return err && out ? `${err}${err.endsWith("\n") ? "" : "\n"}${out}` : err || out;
}

// Render jobs run in the background for the whole bridge process; render_status
// polls them. startRenderJob() in src/tools/_hyperframes.mjs adds to it.
export const renders = new Map();
export function stopRenders() { for (const j of renders.values()) if (j.status === "running") try { process.kill(-j.child.pid, "SIGTERM"); } catch {} }

// ---------- generated assets ----------
// A new file under assets/ with one of the allowed extensions; throws if the
// name is wrong or the file already exists. Default: assets/NAME.mp3.
export function assetTarget(project, output, { exts = ["mp3"] } = {}) {
  const list = exts.map((e) => String(e).replace(/^\./, "").toLowerCase());
  const re = new RegExp(`^assets\\/[\\w.\\-\\/ ]+\\.(${list.map((e) => e.replace(/[^\w]/g, "")).join("|")})$`, "i");
  if (typeof output !== "string" || !re.test(output)) {
    throw new Error(`output must be a new file like assets/NAME.${list[0]}${list.length > 1 ? ` (allowed: ${list.map((e) => "." + e).join(", ")})` : ""}.`);
  }
  const t = project.resolve(output, { write: true });
  if (fs.existsSync(t.abs)) throw new Error(`${output} already exists; choose a new filename.`);
  return t;
}

export function mp3Seconds(abs) {
  return new Promise((resolve) => {
    const p = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", abs], { stdio: ["ignore", "pipe", "ignore"] });
    let s = ""; p.stdout.on("data", (d) => (s += d));
    p.on("error", () => resolve(null));
    p.on("close", () => { const v = parseFloat(s); resolve(Number.isFinite(v) ? Math.round(v * 100) / 100 : null); });
  });
}

// Character timings from ElevenLabs → [{ text, start, end }] per word.
export function wordTimings(al) {
  if (!al?.characters?.length) return [];
  const words = [];
  let cur = null;
  al.characters.forEach((ch, i) => {
    const s = al.character_start_times_seconds[i], e = al.character_end_times_seconds[i];
    if (/\s/.test(ch)) { if (cur) { words.push(cur); cur = null; } return; }
    if (!cur) cur = { text: "", start: s, end: e };
    cur.text += ch; cur.end = e;
  });
  if (cur) words.push(cur);
  return words.map((w) => ({ text: w.text, start: Math.round(w.start * 1000) / 1000, end: Math.round(w.end * 1000) / 1000 }));
}

// Write audio bytes to a target from assetTarget(). Returns { text, seconds }:
// text is the line to hand back to the agent, seconds the measured length or null.
export async function saveAudio(target, buf) {
  await fsp.mkdir(path.dirname(target.abs), { recursive: true });
  await fsp.writeFile(target.abs, buf);
  const seconds = await mp3Seconds(target.abs);
  return { text: `Saved ${target.rel} (${(buf.length / 1024).toFixed(0)} KB${seconds ? `, ${seconds}s long` : ""}).`, seconds };
}

// The asset ledger: assets/assets.json in the project, one entry per generated
// file with the inputs that produced it, so later requests can reuse a voice or
// regenerate one clip. Bookkeeping only: never added to ctx.changed, never throws.
export const ASSET_LEDGER = "assets/assets.json";
export function recordAsset(project, ctx, entry) {
  try {
    if (project.readOnly) return false;
    const t = project.resolve(ASSET_LEDGER, { write: true });
    let list = [];
    try { const j = JSON.parse(fs.readFileSync(t.abs, "utf8")); if (Array.isArray(j)) list = j; } catch {} // missing or corrupt: start fresh
    list.push({ file: entry?.file, kind: entry?.kind, created_at: new Date().toISOString(), ...entry });
    fs.mkdirSync(path.dirname(t.abs), { recursive: true });
    const tmp = t.abs + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(list, null, 1) + "\n");
    fs.renameSync(tmp, t.abs);
    return true;
  } catch { return false; }
}

// ---------- drafted files ----------
// Files the agent writes in its reply text as ```lang file=path blocks.
export class Drafts {
  constructor() { this.blocks = new Map(); this.saved = new Set(); this.waiters = new Map(); }
  static norm(p) { return String(p).trim().replace(/^["']|["']$/g, "").replace(/^\.\//, ""); }
  // Pull drafted blocks out of a reply; returns the reply with each block replaced by a short note.
  take(text) {
    const found = [];
    const shown = text.replace(/```[^\n`]*?\bfile=("[^"]+"|'[^']+'|[^\s`]+)[^\n]*\n([\s\S]*?)\n?```/g, (_, p, body) => {
      const rel = Drafts.norm(p);
      this.blocks.set(rel, body.endsWith("\n") ? body : body + "\n");
      this.saved.delete(rel);
      found.push({ rel, lines: body.split("\n").length });
      for (const w of this.waiters.get(rel) || []) w();
      this.waiters.delete(rel);
      return "";
    });
    return { shown, found };
  }
  wait(rel, ms) {
    if (this.blocks.has(rel)) return Promise.resolve(this.blocks.get(rel));
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.blocks.get(rel) ?? null), ms);
      const list = this.waiters.get(rel) || [];
      list.push(() => { clearTimeout(t); resolve(this.blocks.get(rel)); });
      this.waiters.set(rel, list);
    });
  }
  unsaved() { return [...this.blocks.keys()].filter((r) => !this.saved.has(r)); }
}
