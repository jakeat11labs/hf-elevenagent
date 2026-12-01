import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts, assetTarget, recordAsset, ASSET_LEDGER, namedMarkdownPaths, pickGuide, otherGuides, numberLines } from "../src/project.mjs";

function tmpProject() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-")));
  const root = path.join(base, "proj");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "index.html"), "<html></html>\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope\n");
  return { root, outside, project: new Project(root) };
}

test("resolve: project-relative paths work", () => {
  const { project } = tmpProject();
  assert.deepEqual(project.resolve("index.html").rel, "index.html");
  assert.equal(project.resolve("new/dir/file.txt", { write: true }).rel, "new/dir/file.txt");
});

test("resolve: refuses paths outside the project", () => {
  const { project } = tmpProject();
  assert.throws(() => project.resolve("../outside/secret.txt"), /outside the project/);
});

test("resolve: refuses absolute paths", () => {
  const { project, root } = tmpProject();
  assert.throws(() => project.resolve(path.join(root, "index.html")), /not an absolute one/);
});

test("resolve: refuses secrets files", () => {
  const { project } = tmpProject();
  for (const p of [".env", ".env.local", "config/server.pem", "credentials.json", ".npmrc"]) assert.throws(() => project.resolve(p), /secrets file/, p);
});

test("resolve: refuses writes into protected folders but allows reads", () => {
  const { project } = tmpProject();
  for (const p of ["node_modules/x.js", ".git/config", ".hyperframes/state.json"]) assert.throws(() => project.resolve(p, { write: true }), /protected folder/, p);
  assert.equal(project.resolve("node_modules/x.js").rel, "node_modules/x.js");
});

test("resolve: refuses a symlink that escapes the project", () => {
  const { project, root, outside } = tmpProject();
  fs.symlinkSync(outside, path.join(root, "link"));
  assert.throws(() => project.resolve("link/secret.txt"), /outside the project/);
  assert.throws(() => project.resolve("link/new.txt", { write: true }), /outside the project/);
});

test("assetTarget: mp3 under assets/ by default, other extensions when allowed", () => {
  const { project, root } = tmpProject();
  assert.equal(assetTarget(project, "assets/vo.mp3").rel, "assets/vo.mp3");
  assert.throws(() => assetTarget(project, "assets/vo.wav"), /output must be a new file like assets\/NAME\.mp3\./);
  assert.throws(() => assetTarget(project, "vo.mp3"), /assets\/NAME\.mp3/);
  assert.equal(assetTarget(project, "assets/pic.png", { exts: ["png", "jpg"] }).rel, "assets/pic.png");
  assert.throws(() => assetTarget(project, "assets/pic.gif", { exts: ["png", "jpg"] }), /allowed: \.png, \.jpg/);
  fs.mkdirSync(path.join(root, "assets")); fs.writeFileSync(path.join(root, "assets", "vo.mp3"), "");
  assert.throws(() => assetTarget(project, "assets/vo.mp3"), /already exists/);
});

test("recordAsset: creates, appends, survives a corrupt ledger, never throws", () => {
  const { project, root } = tmpProject();
  const ledger = path.join(root, ASSET_LEDGER);
  const ctx = { changed: new Set() };
  assert.equal(recordAsset(project, ctx, { file: "assets/a.mp3", kind: "speech", voice_id: "v1" }), true);
  assert.equal(recordAsset(project, ctx, { file: "assets/b.mp3", kind: "music" }), true);
  let list = JSON.parse(fs.readFileSync(ledger, "utf8"));
  assert.equal(list.length, 2);
  assert.equal(list[0].voice_id, "v1");
  assert.ok(Date.parse(list[1].created_at));
  assert.equal(ctx.changed.size, 0, "the ledger is not a changed file");
  fs.writeFileSync(ledger, "{not json");
  assert.equal(recordAsset(project, ctx, { file: "assets/c.mp3", kind: "sound_effect" }), true);
  list = JSON.parse(fs.readFileSync(ledger, "utf8"));
  assert.deepEqual(list.map((e) => e.file), ["assets/c.mp3"]);
  assert.equal(recordAsset(new Project(root, { readOnly: true }), ctx, { file: "x", kind: "y" }), false);
  assert.equal(recordAsset(null, ctx, { file: "x", kind: "y" }), false);
});

test("Drafts.take pulls file= blocks out of a reply", async () => {
  const d = new Drafts();
  const reply = "Here it is.\n```html file=index.html\n<h1>Hi</h1>\n```\nAnd a style:\n```css file=\"./css/a.css\" extra\nbody{}\n```\nDone.";
  const { shown, found } = d.take(reply);
  assert.deepEqual(found.map((f) => f.rel), ["index.html", "css/a.css"]);
  assert.ok(!shown.includes("<h1>") && !shown.includes("body{}"));
  assert.ok(shown.includes("Here it is.") && shown.includes("Done."));
  assert.equal(d.blocks.get("index.html"), "<h1>Hi</h1>\n");
  assert.equal(await d.wait("css/a.css", 10), "body{}\n");
  assert.deepEqual(d.unsaved().sort(), ["css/a.css", "index.html"]);
  assert.equal(await d.wait("missing.html", 10), null);
  assert.equal(d.take("```js\nconsole.log(1)\n```").found.length, 0, "a plain code block is left alone");
});

test("namedMarkdownPaths: absolute guides in app_rules, spaces and backticks included", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-named-")));
  const spaced = path.join(base, "Application Support", "HyperFrames", "guides", "studio-plugin", "skills", "hyperframes", "SKILL.md");
  const other = path.join(base, "skills", "media-use", "SKILL.md");
  for (const f of [spaced, other]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x"); }
  const rules = `Everything below is only for a turn that changes files. Read \`${spaced}\` before making any change. and/or see ${other}. Also /no/such/file.md and relative/x.md.\nAgain: "${spaced}".`;
  assert.deepEqual(namedMarkdownPaths(rules), [spaced, other]);
  assert.deepEqual(namedMarkdownPaths(""), []);
});

test("pickGuide: app_rules first, then HyperFrames' own guide, then installed skills, else null", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-pick-")));
  const project = new Project(base);
  project.skillRoots = [path.join(base, "skills")];
  const named = path.join(base, "named", "hyperframes", "SKILL.md");
  const workflow = path.join(base, "named", "viral-clone", "SKILL.md");
  assert.deepEqual(pickGuide(project, [workflow, named]), { abs: named, ref: named }, "the HyperFrames guide wins over another named skill");
  assert.deepEqual(pickGuide(project, [workflow]), { abs: workflow, ref: workflow });
  const fallback = pickGuide(project, []);
  if (fallback) assert.ok(fallback.abs.includes(path.join("HyperFrames", "guides")), "on a machine with HyperFrames installed, its own guide is next");
  else {
    fs.mkdirSync(path.join(base, "skills", "hyperframes-core"), { recursive: true });
    fs.writeFileSync(path.join(base, "skills", "hyperframes-core", "SKILL.md"), "x");
    assert.equal(pickGuide(project, []).ref, "@reference/hyperframes-core/SKILL.md");
  }
});

test("otherGuides: the guide's references and the other installed HyperFrames skills, never the HeyGen media guide", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-other-")));
  const roots = path.join(base, "skills");
  for (const n of ["hyperframes", "hyperframes-audio", "media-use", "unrelated"]) { fs.mkdirSync(path.join(roots, n, "references"), { recursive: true }); fs.writeFileSync(path.join(roots, n, "SKILL.md"), "x"); }
  fs.writeFileSync(path.join(roots, "hyperframes", "references", "format.md"), "x");
  const project = new Project(base);
  project.skillRoots = [roots];
  const guide = { abs: path.join(roots, "hyperframes", "SKILL.md"), ref: "@reference/hyperframes/SKILL.md" };
  assert.deepEqual(otherGuides(project, guide), ["@reference/hyperframes/references/format.md", "@reference/hyperframes-audio/SKILL.md"]);
  assert.throws(() => project.resolveReadable("@reference/media-use/SKILL.md"), /HeyGen/);
  assert.throws(() => project.resolveReadable(path.join(roots, "media-use", "SKILL.md")), /HeyGen/);
  assert.equal(project.resolveReadable("@reference/hyperframes-audio/SKILL.md").rel, "@reference/hyperframes-audio/SKILL.md");
  assert.equal(pickGuide(project, [path.join(roots, "media-use", "SKILL.md")])?.abs === path.join(roots, "media-use", "SKILL.md"), false, "a named media-use guide is never the required guide");
});

test("numberLines matches read_file's format and clips long lines", () => {
  assert.equal(numberLines(["a", "b"], 9), "9\ta\n10\tb");
  assert.equal(numberLines(["abcdef"], 1, 3), "1\tabc …[line clipped]");
});

test("commandOutput: with --json, log lines come first and the JSON stays whole", async () => {
  const { commandOutput } = await import("../src/project.mjs");
  const { parseSnapshotJson } = await import("../src/tools/_frames.mjs");
  const { parseJsonOutput } = await import("../src/tools/_hyperframes.mjs");
  const out = '{\n  "ok": true,\n  "frames": []\n}\n';
  const err = "Capturing 1 frames\n   State: saved";
  // A log line that arrived after the JSON, and one that landed inside it.
  for (const mixed of [out + err, '{\n  "ok": true,\n' + err + '  "frames": []\n}\n']) {
    const text = commandOutput(["snapshot", "--json"], { mixed, out, err });
    assert.equal(parseSnapshotJson(text)?.ok, true);
    assert.equal(parseJsonOutput(text)?.ok, true);
    assert.ok(text.startsWith("Capturing"));
  }
  assert.equal(commandOutput(["add", "x", "--json"], { mixed: out, out, err: "" }), out);
  assert.equal(commandOutput(["add", "x", "--json"], { mixed: err, out: "", err }), err);
});

test("commandOutput: without --json, output keeps the order it arrived in", async () => {
  const { commandOutput } = await import("../src/project.mjs");
  assert.equal(commandOutput(["lint"], { mixed: "a\nERR\nb\n", out: "a\nb\n", err: "ERR\n" }), "a\nERR\nb\n");
});

test("hyperframesSpec: always names a version, the project's own when it is new enough", async () => {
  const { hyperframesSpec, HF_CLI_VERSION } = await import("../src/project.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-spec-"));
  const withScripts = (scripts) => { fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts })); return hyperframesSpec(dir); };
  assert.equal(hyperframesSpec(dir), `hyperframes@${HF_CLI_VERSION}`); // no package.json
  fs.writeFileSync(path.join(dir, "package.json"), "not json");
  assert.equal(hyperframesSpec(dir), `hyperframes@${HF_CLI_VERSION}`);
  assert.equal(withScripts({ dev: "vite" }), `hyperframes@${HF_CLI_VERSION}`);
  assert.equal(withScripts({ dev: "npx --yes hyperframes@0.7.18 preview" }), `hyperframes@${HF_CLI_VERSION}`); // too old for the tools
  assert.equal(withScripts({ dev: "npx --yes hyperframes@0.10.6 preview", check: "npx --yes hyperframes@0.10.6 check" }), "hyperframes@0.10.6");
  assert.equal(withScripts({ a: "npx hyperframes@1.2.0 check", b: "npx hyperframes@1.10.0 render" }), "hyperframes@1.10.0");
  assert.equal(withScripts({ dev: "npx hyperframes@latest preview" }), `hyperframes@${HF_CLI_VERSION}`);
  assert.equal(withScripts({ dev: "npx hyperframes@9.9.9-beta.1 preview; rm -rf x" }), `hyperframes@${HF_CLI_VERSION}`); // only plain X.Y.Z is taken
  fs.rmSync(dir, { recursive: true, force: true });
});
