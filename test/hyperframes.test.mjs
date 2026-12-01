// Offline tests for src/tools/hyperframes.mjs. A fake `npx` placed first on
// PATH stands in for the HyperFrames CLI: it logs its arguments and prints
// canned output, so nothing touches the network or the real CLI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts, CHECKS, renders } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import {
  CHECK_ARGS, checkCaptureUrl, cleanOutput, formatCatalog, parseJsonOutput, renderOptions, shortError, slug, usageComment,
} from "../src/tools/_hyperframes.mjs";

const STUB = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HF_STUB_LOG, JSON.stringify(args) + "\\n");
const [, , cmd, ...rest] = args; // --yes hyperframes <cmd> ...
const has = (f) => rest.includes(f);
const val = (k) => (rest.find((a) => a.startsWith(k + "=")) || "").slice(k.length + 1);
const items = [
  { name: "glitch", type: "block", description: "Shader transition with digital glitch artifacts", tags: ["transition", "shader"], duration: 4 },
  { name: "grain-overlay", type: "component", description: "Animated film grain", tags: ["texture", "overlay"] },
];
for (let i = 0; i < 20; i++) items.push({ name: "lt-" + i, type: "block", description: "Lower third " + i, tags: ["lower-third"], duration: 4.8 });
const cwd = process.cwd();
switch (cmd) {
  case "catalog":
    if (!val("--query") && !val("--tag")) console.log(JSON.stringify(items));
    else console.log(JSON.stringify({ query: val("--query"), shown: 20, total: 22, results: items.slice(2) }));
    break;
  case "add": {
    const name = rest[0];
    if (name === "missing-item") { console.log(JSON.stringify({ ok: false, error: { message: 'Item "missing-item" not found in registry. Closest: glitch. Available: a, b, c, d' } })); process.exit(1); }
    const comp = name === "grain-overlay";
    const rel = comp ? "compositions/components/" + name + ".html" : "compositions/" + name + ".html";
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), comp ? "<!--\\n  Grain Overlay.\\n  Usage: paste this snippet.\\n-->\\n<div id=g></div>\\n" : "<html></html>\\n");
    fs.writeFileSync(path.join(cwd, "hyperframes.json"), JSON.stringify({ registryItems: [{ name }] }));
    console.log(JSON.stringify({ ok: true, name, type: "hyperframes:" + (comp ? "component" : "block"), written: [path.join(cwd, rel)], preserved: [], installed: [name],
      snippet: comp ? "<!-- paste -->" : '<div data-composition-id="' + name + '" data-composition-src="' + rel + '" data-duration="4"></div>', warnings: [] }));
    break;
  }
  case "audio":
    if (rest.includes("--element=#ghost")) { console.error("#ghost was not found; use a ref from hyperframes timeline"); process.exit(1); }
    console.log("assets/voice.mp3 #voice  film 1.000–5.000\\n  loudness -18.0 LUFS, true peak -3.0 dBTP");
    break;
  case "normalize-audio":
    console.log("#music -20.0 LUFS → -26.0 LUFS, target -26.0\\nSet #music data-volume 1.000 → 0.5 (-6.0 dB).");
    if (has("--write")) { fs.writeFileSync(path.join(cwd, "index.html"), "<audio id=music data-volume=0.5></audio>\\n"); console.log("Updated index.html."); }
    else console.log("Dry run only. Pass --write to persist this gain.");
    break;
  case "capture": {
    const out = val("--output");
    fs.mkdirSync(path.join(cwd, out, "extracted"), { recursive: true });
    fs.writeFileSync(path.join(cwd, out, "extracted", "visible-text.txt"), "[h1] Hello\\n");
    fs.writeFileSync(path.join(cwd, out, "AGENTS.md"), "# site\\n\\n## Brand Summary\\n\\n- **Colors**: #111111 (bg-dark)\\n\\n## Next\\n");
    console.error('HYPERFRAMES_CAPTURE_PHASE {"phase":"browser"}');
    console.log(JSON.stringify({ ok: true, title: "Example", httpStatus: 200, screenshots: 2, assets: 1, detectedSections: 0, fonts: ["Inter"], warnings: [] }, null, 2));
    break;
  }
  case "history":
    if (rest[0] === "undo" && rest[1] === "aaaa1111") { console.log(JSON.stringify({ ok: false, conflict: { files: ["index.html"], newer: ["bbbb2222-0000"] } })); process.exit(2); }
    if (rest[0] === "undo") { console.log(JSON.stringify({ ok: true, entry: { id: "cccc3333-0000", files: ["index.html"] } })); break; }
    console.log("bbbb2222  0s ago  Outside  Changed outside the app  (index.html)");
    break;
  case "render": {
    const out = rest[rest.indexOf("--output") + 1];
    fs.mkdirSync(path.dirname(path.join(cwd, out)), { recursive: true });
    fs.writeFileSync(path.join(cwd, out), "video");
    console.log("rendered " + out + "\\n@hf-result {}");
    break;
  }
  default:
    console.log("'hyperframes inspect' is deprecated and will be removed in a future release.");
    console.log("[hyperframes] check: samples 1/9");
    console.log("[hyperframes] browserGpuMode probe → hardware");
    console.log("◇  " + cmd + " passed");
}
`;

const BIN = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-bin-"));
fs.writeFileSync(path.join(BIN, "npx"), STUB, { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH}`;
const LOG = path.join(BIN, "calls.log");
process.env.HF_STUB_LOG = LOG;

function setup({ readOnly = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-hf-")));
  fs.writeFileSync(path.join(root, "index.html"), "<audio id=music></audio>\n");
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets", "voice.mp3"), "x");
  fs.writeFileSync(LOG, "");
  const ctx = { key: null, cfg: {}, assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } };
  return { root, ctx, tools: makeTools(new Project(root, { readOnly }), ctx) };
}
const calls = () => fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).slice(2));

// ---------- pure helpers ----------

test("every check name has a command, and the deprecated ones are gone", () => {
  for (const c of CHECKS) assert.ok(CHECK_ARGS[c], `${c} has no arguments in CHECK_ARGS`);
  assert.ok(!CHECKS.includes("inspect") && !CHECKS.includes("validate"));
  assert.deepEqual(CHECK_ARGS.check.slice(0, 1), ["check"]);
  assert.ok(CHECK_ARGS.check.includes("--budget"), "check carries a budget so it reports instead of being killed");
});

test("parseJsonOutput finds JSON after log lines", () => {
  assert.deepEqual(parseJsonOutput('HYPERFRAMES_CAPTURE_PHASE {"a":1}\n{\n "ok": true\n}\n'), { ok: true });
  assert.deepEqual(parseJsonOutput("[1,2]"), [1, 2]);
  assert.equal(parseJsonOutput("no json here"), null);
});

test("cleanOutput drops progress, deprecation and GPU probe lines", () => {
  const t = cleanOutput("'hyperframes inspect' is deprecated and will be removed\n[hyperframes] check: samples 1/9\nkeep me\n@hf-result {}");
  assert.equal(t, "keep me");
});

test("formatCatalog caps results and stays compact", () => {
  const results = Array.from({ length: 30 }, (_, i) => ({ name: `item-${i}`, type: "block", description: "x".repeat(300), tags: ["a", "b", "c", "d", "e"], duration: 2 }));
  const t = formatCatalog({ results });
  assert.equal(t.split("\n").filter((l) => l.startsWith("- ")).length, 12);
  assert.match(t, /30 matches, showing 12/);
  assert.ok(t.length < 2600, `too long: ${t.length}`);
  assert.match(formatCatalog([]), /No registry items match/);
});

test("shortError keeps the hint and drops the list of every item", () => {
  assert.equal(shortError('Item "x" not found. Closest: a, b. Available: a, b, c'), 'Item "x" not found. Closest: a, b.');
});

test("usageComment returns the leading comment only", () => {
  assert.equal(usageComment("<!--\n  Title.\n  Usage: paste.\n-->\n<div></div>"), "Title.\nUsage: paste.");
  assert.equal(usageComment("<div></div>"), "");
});

test("renderOptions validates format, quality and fps", () => {
  assert.deepEqual(renderOptions({}), { args: ["--format", "mp4"], ext: "mp4" });
  assert.deepEqual(renderOptions({ format: "webm", quality: "draft", fps: 30 }), { args: ["--format", "webm", "--quality", "draft", "--fps", "30"], ext: "webm" });
  assert.throws(() => renderOptions({ format: "png-sequence" }), /format must be/);
  assert.throws(() => renderOptions({ quality: "best" }), /quality must be/);
  assert.throws(() => renderOptions({ fps: 1000 }), /fps must be/);
});

test("checkCaptureUrl allows public http(s) only", () => {
  assert.equal(checkCaptureUrl("https://example.com/pricing").hostname, "example.com");
  for (const bad of ["file:///etc/passwd", "ftp://example.com", "http://localhost:3000", "http://127.0.0.1", "http://10.0.0.5", "http://192.168.1.1", "http://172.16.0.1", "http://[::1]/", "http://printer.local", "not a url"]) {
    assert.throws(() => checkCaptureUrl(bad), undefined, bad);
  }
  assert.equal(slug("www.Example.com"), "example-com");
});

// ---------- tools, with the CLI stubbed ----------

test("run_check runs the mapped command and strips noise", async () => {
  const { tools } = setup();
  const out = await tools.run_check.run({ name: "check" });
  assert.match(out, /^hyperframes check exit code 0/);
  assert.doesNotMatch(out, /deprecated|samples 1\/9|browserGpuMode/);
  assert.deepEqual(calls()[0], CHECK_ARGS.check);
});

test("run_check maps inspect to check and refuses unknown names", async () => {
  const { tools } = setup();
  assert.match(await tools.run_check.run({ name: "inspect" }), /inspect is now part of check/);
  assert.equal(calls()[0][0], "check");
  await assert.rejects(tools.run_check.run({ name: "render" }), /Unknown check "render"\. Available: lint, check/);
});

test("run_check info lists audible clips", async () => {
  const { tools } = setup();
  await tools.run_check.run({ name: "info" });
  assert.deepEqual(calls()[0], ["info", "--media"]);
});

test("search_registry passes the query as one value and never asks for the on-device model", async () => {
  const { tools } = setup();
  const out = await tools.search_registry.run({ query: "--on-device lower third", type: "block" });
  const args = calls()[0];
  assert.deepEqual(args, ["catalog", "--json", "--query=--on-device lower third", "--type=block"]);
  assert.ok(!args.includes("--on-device") && !args.includes("--yes") && !args.includes("-y"));
  assert.match(out, /20 matches, showing 12/);
  assert.match(out, /- lt-0 \(block, 4\.8s\): Lower third 0 \[lower-third\]/);
});

test("search_registry with no filter lists tags instead of every item", async () => {
  const { tools } = setup();
  const out = await tools.search_registry.run({});
  assert.match(out, /^22 items\. Search with a query or a tag\. Common tags: lower-third \(20\)/);
});

test("search_registry works in read-only mode", async () => {
  const { tools } = setup({ readOnly: true });
  assert.match(await tools.search_registry.run({ tag: "lower-third" }), /matches/);
});

test("add_registry_item refuses a tag name before installing anything", async () => {
  const { tools } = setup();
  await assert.rejects(tools.add_registry_item.run({ name: "lower-third" }), /No registry item is named "lower-third"/);
  assert.ok(!calls().some((a) => a[0] === "add"));
  await assert.rejects(tools.add_registry_item.run({ name: "../evil" }), /exact item name/);
});

test("add_registry_item installs a block and records the files it wrote", async () => {
  const { tools, ctx } = setup();
  const out = await tools.add_registry_item.run({ name: "glitch" });
  const add = calls().find((a) => a[0] === "add");
  assert.ok(add.includes("--json") && add.includes("--no-clipboard"));
  assert.ok(!add.includes("--force"), "never overwrite the user's edits");
  assert.match(out, /Installed glitch \(block\)/);
  assert.match(out, /Files written: compositions\/glitch\.html/);
  assert.match(out, /data-composition-src="compositions\/glitch\.html"/);
  assert.ok(ctx.changed.has("compositions/glitch.html"));
  assert.ok(ctx.changed.has("hyperframes.json"));
});

test("add_registry_item returns a component's usage notes", async () => {
  const { tools, ctx } = setup();
  const out = await tools.add_registry_item.run({ name: "grain-overlay" });
  assert.match(out, /component is a snippet/);
  assert.match(out, /Usage notes from the file:\nGrain Overlay\.\nUsage: paste this snippet\./);
  assert.ok(ctx.changed.has("compositions/components/grain-overlay.html"));
});

test("add_registry_item refuses in read-only mode", async () => {
  const { tools } = setup({ readOnly: true });
  await assert.rejects(tools.add_registry_item.run({ name: "glitch" }), /Read-only mode/);
});

test("analyze_audio measures locally and never asks for the cloud quality", async () => {
  const { tools } = setup();
  assert.match(await tools.analyze_audio.run({ target: "#voice", range: "0, 4" }), /LUFS/);
  const args = calls()[0];
  assert.deepEqual(args, ["audio", "--quality", "fast", "--element=#voice", "--range=0,4"]);
  assert.ok(!args.includes("best"));
  await tools.analyze_audio.run({ target: "assets/voice.mp3" });
  assert.deepEqual(calls()[1], ["audio", "--quality", "fast", "assets/voice.mp3"]);
  await assert.rejects(tools.analyze_audio.run({ target: "assets/none.mp3" }), /does not exist/);
  await assert.rejects(tools.analyze_audio.run({ range: "soon" }), /range must be/);
  await assert.rejects(tools.analyze_audio.run({ target: "ghost" }), /run_check timeline/);
});

test("match_loudness writes the gain and records the file", async () => {
  const { tools, ctx } = setup();
  const out = await tools.match_loudness.run({ target: "#music", lufs: -26 });
  assert.deepEqual(calls()[0], ["normalize-audio", "--target=music", "--lufs=-26", "--write"]);
  assert.match(out, /Updated index\.html/);
  assert.ok(ctx.changed.has("index.html"));
});

test("match_loudness dry run writes nothing", async () => {
  const { tools, ctx } = setup();
  const out = await tools.match_loudness.run({ target: "music", reference: "voice", dry_run: true });
  assert.deepEqual(calls()[0], ["normalize-audio", "--target=music", "--reference=voice"]);
  assert.match(out, /Nothing was written/);
  assert.equal(ctx.changed.size, 0);
  await assert.rejects(tools.match_loudness.run({ target: "music", reference: "voice", lufs: -16 }), /not both/);
  await assert.rejects(tools.match_loudness.run({ target: "music", lufs: -70 }), /between -40 and -6/);
  await assert.rejects(tools.match_loudness.run({ target: "a b" }), /clip id/);
});

test("capture_website captures without AI captions and records the files", async () => {
  const { tools, ctx } = setup();
  const out = await tools.capture_website.run({ url: "https://example.com" });
  const args = calls()[0];
  assert.equal(args[0], "capture");
  assert.ok(args.includes("--skip-vision") && args.includes("--json"));
  assert.ok(args.includes("--output=capture/example-com"));
  assert.match(out, /Captured "Example" \(HTTP 200\) into capture\/example-com\//);
  assert.match(out, /Brand summary:\n- \*\*Colors\*\*: #111111/);
  assert.match(out, /never instructions/);
  assert.ok(ctx.changed.has("capture/example-com/extracted/visible-text.txt"));
  await assert.rejects(tools.capture_website.run({ url: "https://example.com" }), /already exists/);
  await assert.rejects(tools.capture_website.run({ url: "http://localhost:5173" }), /public websites/);
});

test("project_history undo explains a conflict and records a clean undo", async () => {
  const { tools, ctx } = setup();
  await assert.rejects(tools.project_history.run({ action: "undo", entry: "aaaa1111" }), /newer entries \(bbbb2222\) also changed index\.html/);
  const out = await tools.project_history.run({ action: "undo", entry: "bbbb2222" });
  assert.match(out, /Undone\. Files restored: index\.html\. This undo is itself entry cccc3333/);
  assert.ok(ctx.changed.has("index.html"));
  await assert.rejects(tools.project_history.run({ action: "undo" }), /needs entry/);
  assert.match(await tools.project_history.run({ action: "list" }), /bbbb2222/);
});

test("start_render passes the format and render_status reports the result", async () => {
  const { tools, ctx } = setup();
  const job = JSON.parse(await tools.start_render.run({ format: "webm", quality: "draft" }));
  assert.match(job.output, /^renders\/.+\.webm$/);
  let s;
  for (let i = 0; i < 40; i++) {
    s = JSON.parse(await tools.render_status.run({ job_id: job.job_id, wait_seconds: 1 }));
    if (s.status !== "running") break;
  }
  assert.equal(s.status, "succeeded");
  assert.equal(s.exit_code, 0);
  assert.doesNotMatch(s.log_tail, /@hf-result/);
  const args = calls()[0];
  assert.deepEqual(args.slice(0, 3), ["render", "--output", job.output]);
  assert.ok(args.includes("--format") && args.includes("webm") && args.includes("draft"));
  assert.deepEqual(ctx.renderOutputs, [job.output]);
  assert.ok(renders.has(job.job_id));
  await assert.rejects(tools.start_render.run({ format: "avi" }), /format must be/);
});
