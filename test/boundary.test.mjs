// The ElevenLabs-only boundary, proved in code. This product makes every sound,
// image and video with ElevenLabs. It must never start HyperFrames' sign-in,
// cloud, publish, share or billing commands, or its own AI media commands
// (tts, transcribe, remove-background, snapshot --describe, audio --quality best).
// Every HyperFrames command goes through one guarded function in src/project.mjs;
// these tests check the guard, that nothing goes around it, and that every tool's
// real command passes it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Drafts, HF_CLI_VERSION, HF_COMMANDS, Project, checkHyperframesArgs, runHyperframes, CHECKS } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import { CHECK_ARGS } from "../src/tools/_hyperframes.mjs";
import { snapshotArgs } from "../src/tools/_frames.mjs";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

// A fake `npx` on PATH that records each command line and whether telemetry was off.
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-boundary-bin-"));
const LOG = path.join(BIN, "calls.jsonl");
fs.writeFileSync(path.join(BIN, "npx"), `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ args, telemetryOff: process.env.HYPERFRAMES_NO_TELEMETRY === "1" }) + "\\n");
process.stdout.write(args[2] === "catalog" ? JSON.stringify([{ name: "grain-overlay", type: "component", tags: ["overlay"] }]) : "{}\\n");
`, { mode: 0o755 });
const ORIGINAL_PATH = process.env.PATH;
const calls = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

const FORBIDDEN = [
  ["auth", "login"], ["auth", "status"], ["login"], ["cloud", "render"], ["publish"], ["share"], ["billing"], ["lambda", "render"], ["cloudrun"],
  ["tts", "Hello there"], ["transcribe", "assets/vo.mp3"], ["remove-background", "assets/me.png"], ["models"], ["media-treatment"],
  ["audio", "assets/vo.mp3", "--quality", "best"], ["audio", "assets/vo.mp3", "--quality=best"],
  ["snapshot", "--describe"], ["snapshot", "--describe=all", "--frames=3"],
  ["capture", "https://example.com"], // without --skip-vision it captions images with an AI service
  ["timeline", "move", "#title", "--to=2"], ["history", "clear"], ["add", "grain-overlay", "--force"], ["catalog", "--on-device"],
  ["render", "--docker"], ["telemetry", "enable"], ["upgrade"], ["doctor"], ["preview"], ["templates"], ["reverse"], ["feedback"],
  [], ["--version"],
];

test("the guard refuses sign-in, cloud, publish, share, billing and HyperFrames' own AI media", () => {
  for (const argv of FORBIDDEN) assert.throws(() => checkHyperframesArgs(argv), /Refused/, `hyperframes ${argv.join(" ")} must be refused`);
});

test("the allow-list is explicit and holds none of the forbidden commands", () => {
  assert.deepEqual([...HF_COMMANDS].sort(), ["add", "audio", "beats", "capture", "catalog", "check", "compositions", "history", "info", "keyframes", "lint", "normalize-audio", "render", "snapshot", "timeline"]);
  for (const c of ["auth", "login", "cloud", "publish", "share", "billing", "tts", "transcribe", "remove-background", "lambda", "cloudrun"]) assert.ok(!HF_COMMANDS.includes(c), c);
});

test("the guard accepts the commands the tools build", () => {
  for (const name of CHECKS) checkHyperframesArgs(CHECK_ARGS[name]);
  checkHyperframesArgs(snapshotArgs({ times: "1, 4.5", zoom: "#title" }, "/tmp/x"));
  checkHyperframesArgs(snapshotArgs({ frames: 6 }, "/tmp/x"));
  checkHyperframesArgs(["audio", "assets/m.mp3", "--only", "beats,bpm,downbeats,sections,envelope", "--hop-ms", "250", "--quality", "local", "--json"]);
  checkHyperframesArgs(["beats", "assets/m.mp3", "--json"]);
  checkHyperframesArgs(["history", "show", "h_12", "--diff"]);
  checkHyperframesArgs(["capture", "https://example.com", "--output=capture/example", "--skip-vision", "--json"]);
  checkHyperframesArgs(["render", "--output", "renders/x.mp4", "--format", "mp4", "--quality", "high"]);
});

test("a refused command starts no process at all", async () => {
  fs.rmSync(LOG, { force: true });
  process.env.PATH = BIN + path.delimiter + ORIGINAL_PATH;
  try {
    for (const argv of [["tts", "hi"], ["auth", "login"], ["snapshot", "--describe"]]) {
      const r = await runHyperframes(argv, os.tmpdir());
      assert.equal(r.code, 126);
      assert.match(r.text, /Refused/);
    }
    assert.deepEqual(calls(), []);
  } finally { process.env.PATH = ORIGINAL_PATH; }
});

test("nothing starts HyperFrames except the guarded function", () => {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".mjs")) files.push(p); } };
  walk(SRC);
  const rel = (p) => path.relative(SRC, p).split(path.sep).join("/");
  // Which files may start processes at all, and which programs each may start.
  const allowed = {
    "project.mjs": ["npx", "ffprobe"], // npx only inside spawnHyperframes
    "tools/_frames.mjs": ["sips"],
    "tools/_media.mjs": ["cmd"], // run(cmd) is called only with "ffmpeg", checked below
    "setup.mjs": ["pgrep", "open", "npx", "pbcopy"], // installer: never runs hyperframes
  };
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const r = rel(f);
    if (!/node:child_process/.test(src)) continue;
    assert.ok(allowed[r], `${r} imports child_process but is not on the list of files allowed to start processes`);
    for (const m of src.matchAll(/\bspawn(?:Sync)?\(\s*(?:"([^"]+)"|(\w+))/g)) {
      const prog = m[1] || m[2];
      assert.ok(allowed[r].includes(prog) || (r === "setup.mjs" && prog === "npx"), `${r} starts ${prog}`);
    }
    assert.ok(!/\bexec(?:Sync|File|FileSync)?\(/.test(src), `${r} must not use exec`);
  }
  const project = fs.readFileSync(path.join(SRC, "project.mjs"), "utf8");
  assert.equal((project.match(/spawn\("npx"/g) || []).length, 1, "project.mjs starts npx in exactly one place");
  assert.match(project, /export function spawnHyperframes\(args, cwd\) \{\n  checkHyperframesArgs\(args\);\n  return spawn\("npx", \["--yes", hyperframesSpec\(cwd\), \.\.\.args\]/);
  for (const f of files) {
    const r = rel(f);
    if (r === "project.mjs") continue;
    assert.ok(!/["']--yes["'],\s*(?:["'`]hyperframes|hyperframesSpec)/.test(fs.readFileSync(f, "utf8")), `${r} must not start hyperframes itself`);
  }
  const media = fs.readFileSync(path.join(SRC, "tools", "_media.mjs"), "utf8");
  for (const m of media.matchAll(/[^.\w]run\(\s*(?:"([^"]+)"|(\w+))/g)) if (m[1] || m[2] !== "cmd") assert.equal(m[1], "ffmpeg");
});

test("every tool's HyperFrames command passes the guard and runs with telemetry off", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-boundary-")));
  fs.writeFileSync(path.join(root, "index.html"), "<div data-composition-id=\"main\"></div>\n");
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets", "m.mp3"), Buffer.alloc(64));
  const sent = [];
  const ctx = { key: null, cfg: {}, assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: "conv_x", send: (m) => sent.push(m) }, model: null };
  const tools = makeTools(new Project(root), ctx);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline test"); };
  fs.rmSync(LOG, { force: true });
  process.env.PATH = BIN + path.delimiter + ORIGINAL_PATH;
  const tryRun = async (name, args) => { try { await tools[name].run(args); } catch {} };
  try {
    for (const name of CHECKS) await tryRun("run_check", { name });
    await tryRun("search_registry", { query: "grain" });
    await tryRun("add_registry_item", { name: "grain-overlay" });
    await tryRun("analyze_audio", { target: "assets/m.mp3" });
    await tryRun("match_loudness", { target: "music", lufs: -26, dry_run: true });
    await tryRun("capture_website", { url: "https://example.com" });
    await tryRun("project_history", { action: "list" });
    await tryRun("project_history", { action: "show", entry: "h_1" });
    await tryRun("look_at_frames", { times: "1" });
    await tryRun("find_beats", { audio: "assets/m.mp3" });
    for (const format of ["mp4", "webm", "mov", "gif"]) await tryRun("start_render", { format, quality: "draft" });
    await new Promise((r) => setTimeout(r, 300)); // background renders log asynchronously
  } finally { process.env.PATH = ORIGINAL_PATH; globalThis.fetch = realFetch; }
  const seen = calls();
  const commands = new Set(seen.map((c) => c.args[2]));
  for (const c of ["lint", "check", "timeline", "info", "compositions", "keyframes", "catalog", "add", "audio", "normalize-audio", "capture", "history", "snapshot", "beats", "render"]) {
    assert.ok(commands.has(c), `some tool ran hyperframes ${c}`);
  }
  for (const c of seen) {
    assert.deepEqual(c.args.slice(0, 2), ["--yes", `hyperframes@${HF_CLI_VERSION}`]);
    assert.doesNotThrow(() => checkHyperframesArgs(c.args.slice(2)), `hyperframes ${c.args.slice(2).join(" ")}`);
    assert.ok(c.telemetryOff, `telemetry was on for hyperframes ${c.args[2]}`);
  }
});
