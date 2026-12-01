import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import { explainMissing, withFileLock, writeAtomic } from "../src/tools/files.mjs";

function setup(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-files-")));
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
  const ctx = { key: null, cfg: {}, assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } };
  return { root, ctx, tools: makeTools(new Project(root), ctx), read: (rel) => fs.readFileSync(path.join(root, rel), "utf8") };
}
const bigHtml = (n) => Array.from({ length: n }, (_, i) => `<div id="s${i}" class="clip">line ${i} ${"x".repeat(40)}</div>`).join("\n") + "\n";

test("edit_file: six parallel edits to one file all land (the race that lost edits)", async () => {
  const { tools, read, ctx } = setup({ "index.html": bigHtml(3000) });
  const ids = [10, 500, 1000, 1500, 2000, 2900];
  const res = await Promise.allSettled(ids.map((n) => tools.edit_file.run({ path: "index.html", old_text: `id="s${n}"`, new_text: `id="e${n}"` })));
  assert.deepEqual(res.map((r) => r.status), ids.map(() => "fulfilled"));
  const body = read("index.html");
  for (const n of ids) assert.ok(body.includes(`id="e${n}"`), `edit ${n} kept`);
  assert.equal(body.split("\n").length, 3001);
  assert.ok(ctx.changed.has("index.html"));
});

test("write_file and edit_file on one file run in the order they arrived", async () => {
  const { tools, read } = setup({ "a.txt": "one\n" });
  const w = tools.write_file.run({ path: "a.txt", content: "two\n", overwrite: true });
  const e = tools.edit_file.run({ path: "a.txt", old_text: "two", new_text: "three" });
  await Promise.all([w, e]);
  assert.equal(read("a.txt"), "three\n");
});

test("writeAtomic leaves no temporary file and keeps the file's mode", async () => {
  const { root } = setup({ "run.sh": "echo hi\n" });
  const abs = path.join(root, "run.sh");
  fs.chmodSync(abs, 0o755);
  await writeAtomic(abs, "echo bye\n");
  assert.equal(fs.readFileSync(abs, "utf8"), "echo bye\n");
  assert.equal(fs.statSync(abs).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(root), ["run.sh"]);
});

test("withFileLock: a failed change doesn't block the next one", async () => {
  const order = [];
  const a = withFileLock("/x", async () => { order.push("a"); throw new Error("boom"); });
  const b = withFileLock("/x", async () => { order.push("b"); return 2; });
  await assert.rejects(a, /boom/);
  assert.equal(await b, 2);
  assert.deepEqual(order, ["a", "b"]);
});

test("multi_edit applies edits in order, each on the result of the one before", async () => {
  const { tools, read, ctx } = setup({ "index.html": "<h1>A</h1>\n<p>B</p>\n" });
  const out = await tools.multi_edit.run({ path: "index.html", edits: [
    { old_text: "<h1>A</h1>", new_text: "<h1>C</h1>" },
    { old_text: "<h1>C</h1>", new_text: "<h1>D</h1>" },
    { old_text: "B", new_text: "E" },
  ] });
  assert.match(out, /Edited index\.html: applied 3 edits/);
  assert.equal(read("index.html"), "<h1>D</h1>\n<p>E</p>\n");
  assert.ok(ctx.changed.has("index.html"));
});

test("multi_edit writes nothing when any edit fails, and says which", async () => {
  const { tools, read, ctx } = setup({ "index.html": "<h1>A</h1>\n<p>B</p>\n" });
  await assert.rejects(tools.multi_edit.run({ path: "index.html", edits: [
    { old_text: "A", new_text: "Z" },
    { old_text: "<p>nope</p>", new_text: "x" },
  ] }), /Edit 2 of 2 failed, so nothing was written\. old_text was not found/);
  assert.equal(read("index.html"), "<h1>A</h1>\n<p>B</p>\n");
  assert.equal(ctx.changed.size, 0);
  await assert.rejects(tools.multi_edit.run({ path: "index.html", edits: [] }), /non-empty list/);
});

test("multi_edit replace_all and ambiguity", async () => {
  const { tools, read } = setup({ "a.css": ".a{color:red}\n.b{color:red}\n" });
  await assert.rejects(tools.multi_edit.run({ path: "a.css", edits: [{ old_text: "red", new_text: "blue" }] }), /appears 2 times in a\.css \(lines 1, 2\)/);
  await tools.multi_edit.run({ path: "a.css", edits: [{ old_text: "red", new_text: "blue", replace_all: true }] });
  assert.equal(read("a.css"), ".a{color:blue}\n.b{color:blue}\n");
});

test("edit_file: old_text with read_file line numbers is called out", async () => {
  const { tools } = setup({ "index.html": "<html>\n  <h1>Hi</h1>\n</html>\n" });
  const err = await tools.edit_file.run({ path: "index.html", old_text: "2\t  <h1>Hi</h1>", new_text: "2\t  <h1>Yo</h1>" }).catch((e) => e);
  assert.match(err.message, /read_file's line numbers/);
  assert.match(err.message, /Without the numbers it matches at line 2/);
});

test("edit_file: a match that differs only in whitespace is shown with line numbers", async () => {
  const { tools } = setup({ "index.html": "<div>\n    <h1   class=\"t\">Hi</h1>\n    <p>x</p>\n</div>\n" });
  const err = await tools.edit_file.run({ path: "index.html", old_text: "<h1 class=\"t\">Hi</h1>\n<p>x</p>", new_text: "" }).catch((e) => e);
  assert.match(err.message, /if spaces, tabs and line breaks are ignored at lines 2-3/);
  assert.match(err.message, /\n2\t    <h1   class="t">Hi<\/h1>\n3\t    <p>x<\/p>/);
});

test("edit_file: otherwise the closest lines are shown", async () => {
  const body = Array.from({ length: 40 }, (_, i) => `<p id="p${i}">para ${i}</p>`).join("\n") + "\n  <h2 class=\"title big\">Old heading</h2>\n";
  const msg = explainMissing(body, "<h2 class=\"title big\">New heading</h2>", "index.html");
  assert.match(msg, /^old_text was not found in index\.html\./);
  assert.match(msg, /closest text is at lines 40-42/);
  assert.match(msg, /41\t  <h2 class="title big">Old heading<\/h2>/);
  assert.match(explainMissing("abc\n", "zzz qqq", "f"), /Nothing like it is in the file/);
});

test("edit_file: a missing file says to use write_file", async () => {
  const { tools } = setup({});
  await assert.rejects(tools.edit_file.run({ path: "nope.html", old_text: "a", new_text: "b" }), /does not exist; use write_file/);
});

test("read_file returns up to 2000 lines in one call, within a size budget", async () => {
  const { tools } = setup({ "long.txt": Array.from({ length: 752 }, (_, i) => `row ${i + 1}`).join("\n"), "wide.txt": Array.from({ length: 100 }, () => "y".repeat(1500)).join("\n") });
  const all = await tools.read_file.run({ path: "long.txt" });
  assert.match(all, /^long\.txt — lines 1-752 of 752\n1\trow 1\n/);
  assert.ok(!all.includes("more:"));
  const wide = await tools.read_file.run({ path: "wide.txt" });
  const m = /lines 1-(\d+) of 100 \(more: start_line=(\d+)\)/.exec(wide);
  assert.ok(m && +m[1] < 100 && +m[2] === +m[1] + 1, wide.slice(0, 80));
  assert.ok(wide.length <= 62_000);
  assert.match(await tools.read_file.run({ path: "long.txt", start_line: 750, max_lines: 2 }), /lines 750-751 of 752 \(more: start_line=752\)/);
});
