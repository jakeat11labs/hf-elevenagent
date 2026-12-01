// look_at_frames, offline: a fake `npx` stands in for `hyperframes snapshot`
// and a stubbed fetch stands in for ElevenLabs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import {
  FRAME_ID_PREFIX, parseTimes, snapshotArgs, parseSnapshotJson, pickUploads, framesMessage, isFramesEcho, explainUploadError,
  _resetVisionCache,
} from "../src/tools/_frames.mjs";

// ---------- pure helpers ----------
test("parseTimes accepts strings and arrays, sorts and de-duplicates", () => {
  assert.deepEqual(parseTimes("4, 0.5,4 9.2s"), [0.5, 4, 9.2]);
  assert.deepEqual(parseTimes([3, "1"]), [1, 3]);
  assert.deepEqual(parseTimes(""), []);
  assert.deepEqual(parseTimes(undefined), []);
  assert.throws(() => parseTimes("1, soon"), /seconds/);
  assert.throws(() => parseTimes("-1"), /seconds/);
  assert.throws(() => parseTimes("1,2,3,4,5,6,7,8,9,10"), /at most 9/);
});

test("snapshotArgs builds flag=value arguments and validates them", () => {
  assert.deepEqual(snapshotArgs({}, "/t"), ["snapshot", "--json", "--output=/t", "--frames=6"]);
  assert.deepEqual(snapshotArgs({ times: "3, 1", zoom: "#title" }, "/t"), ["snapshot", "--json", "--output=/t", "--at=1,3", "--no-end", "--zoom=#title"]);
  assert.deepEqual(snapshotArgs({ frames: 2, composition: "intro-1" }, "/t").slice(3), ["--frames=2", "--composition=intro-1"]);
  assert.throws(() => snapshotArgs({ frames: 40 }, "/t"), /1 to 9/);
  assert.throws(() => snapshotArgs({ composition: "a b; rm" }, "/t"), /composition/);
  assert.throws(() => snapshotArgs({ zoom: "x".repeat(300) }, "/t"), /zoom/);
});

test("parseSnapshotJson finds the JSON after log lines", () => {
  const out = `[INFO] compiling {weird}\n◇ 2 snapshots saved\n{\n  "ok": true,\n  "frames": [{ "path": "/a.png", "time": 0 }]\n}\n`;
  assert.equal(parseSnapshotJson(out).ok, true);
  assert.equal(parseSnapshotJson("no json here"), null);
});

test("pickUploads prefers one image per look", () => {
  const f = (t) => ({ path: `/f-${t}.png`, time: t });
  assert.deepEqual(pickUploads({ frames: [f(3)], contactSheets: ["/s.jpg"] }), { kind: "still", files: ["/f-3.png"], times: [3] });
  assert.deepEqual(pickUploads({ frames: [f(0), f(3)], contactSheets: ["/s.jpg"] }), { kind: "contact sheet", files: ["/s.jpg"], times: [0, 3] });
  const many = pickUploads({ frames: [0, 1, 2, 3, 4, 5, 6, 7].map(f), contactSheets: [] });
  assert.equal(many.kind, "stills");
  assert.ok(many.files.length <= 4);
  assert.equal(pickUploads({}).kind, "none");
});

test("framesMessage has the shape ElevenLabs accepts, and its echo is recognised", () => {
  const m = framesMessage(["f1"], FRAME_ID_PREFIX + "x", "One still (3s).");
  assert.equal(m.type, "multimodal_message");
  assert.deepEqual(m.files, [{ type: "file_input", file_id: "f1" }]);
  assert.equal(m.text.type, "user_message");
  assert.equal(m.text.id, FRAME_ID_PREFIX + "x");
  assert.match(m.text.text, /^\[look_at_frames\]/);
  assert.equal(isFramesEcho({ agent_response_event: { in_response_to_ids: [FRAME_ID_PREFIX + "x", FRAME_ID_PREFIX + "y"] } }), true);
  assert.equal(isFramesEcho({ agent_response_event: { in_response_to_ids: [FRAME_ID_PREFIX + "x", "c74a2662"] } }), false);
  assert.equal(isFramesEcho({ agent_response_event: { in_response_to_ids: [] } }), false);
  assert.equal(isFramesEcho({ agent_response_event: {} }), false);
});

test("upload errors become instructions the agent can act on", () => {
  const e = (status, message) => Object.assign(new Error(message), { status });
  assert.equal(explainUploadError(e(400, "ElevenLabs 400: File uploads are not supported by the current language model.")).kind, "no_vision");
  assert.equal(explainUploadError(e(403, "ElevenLabs 403: File uploads are disabled for this agent.")).kind, "disabled");
  assert.match(explainUploadError(e(403, "x")).message, /hf-elevenagent setup/);
  assert.equal(explainUploadError(e(400, "ElevenLabs 400: Maximum files per conversation limit of 12 reached.")).kind, "budget");
  assert.equal(explainUploadError(e(400, "ElevenLabs 400: File size exceeds maximum limit of 10MB.")).kind, "size");
});

// ---------- the tool, with a fake npx and a stubbed fetch ----------
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-fakebin-"));
fs.writeFileSync(path.join(BIN, "npx"), `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
const get = (k) => (args.find((a) => a.startsWith(k + "=")) || "").slice(k.length + 1);
if (process.env.FAKE_HF_MARK) fs.writeFileSync(process.env.FAKE_HF_MARK, args.join(" "));
if (process.env.FAKE_HF_EXIT) { console.error("Error: composition failed to load"); process.exit(+process.env.FAKE_HF_EXIT); }
const out = get("--output");
const times = get("--at") ? get("--at").split(",").map(Number) : Array.from({ length: +get("--frames") || 6 }, (_, i) => i);
const frames = times.map((t, i) => { const p = path.join(out, "frame-" + i + ".png"); fs.writeFileSync(p, "png"); return { path: p, time: t }; });
const sheets = frames.length > 1 ? [path.join(out, "contact-sheet.jpg")] : [];
for (const s of sheets) fs.writeFileSync(s, "jpg");
console.log("[hyperframes] snapshot: done");
console.log(JSON.stringify({ ok: true, outputDir: out, frames, contactSheets: sheets }, null, 2));
`, { mode: 0o755 });
process.env.PATH = BIN + path.delimiter + process.env.PATH;

function stubFetch({ vision = true, upload = { status: 200, body: { file_id: "file-1" } } } = {}) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, form: opts.body instanceof FormData ? opts.body : null });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (String(url).includes("/v1/convai/llm/list")) return json(200, { llms: [{ llm: "vision-model", supports_image_input: true }, { llm: "blind-model", supports_image_input: false }] });
    if (String(url).includes("/files")) return json(upload.status, upload.body);
    return json(404, { detail: "unexpected" });
  };
  return calls;
}

function setup({ readOnly = false, model = "vision-model", conversation = true } = {}) {
  _resetVisionCache();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-")));
  fs.writeFileSync(path.join(root, "index.html"), "<div data-composition-id=\"main\"></div>\n");
  const sent = [];
  const ctx = {
    key: "test-key", cfg: { agent_id: "agent_x" }, model, assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(),
    conversation: conversation ? { id: "conv_1", send: (o) => sent.push({ o, at: Date.now() }) } : { id: null, send: null },
  };
  const tools = makeTools(new Project(root, { readOnly }), ctx);
  return { root, ctx, tools, sent };
}
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; delete process.env.FAKE_HF_EXIT; delete process.env.FAKE_HF_MARK; });

test("look_at_frames uploads one contact sheet and sends it before returning", async () => {
  const calls = stubFetch();
  const { tools, sent, root } = setup();
  const out = await tools.look_at_frames.run({ frames: 3 });
  assert.match(out, /contact sheet of 3 stills/);
  assert.match(out, /\[look_at_frames\]/);
  const uploads = calls.filter((c) => c.url.endsWith("/v1/convai/conversations/conv_1/files"));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].form.get("file").name, "contact-sheet.jpg");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].o.type, "multimodal_message");
  assert.deepEqual(sent[0].o.files, [{ type: "file_input", file_id: "file-1" }]);
  assert.ok(sent[0].o.text.id.startsWith(FRAME_ID_PREFIX));
  assert.deepEqual(fs.readdirSync(root), ["index.html"], "nothing is written into the project");
});

test("a single time with zoom sends the still itself", async () => {
  const calls = stubFetch();
  const { tools, sent } = setup();
  const out = await tools.look_at_frames.run({ times: "3", zoom: "#title" });
  assert.match(out, /One still at 3s, zoomed into #title/);
  assert.equal(calls.find((c) => c.form).form.get("file").name, "frame-0.png");
  assert.equal(sent.length, 1);
});

test("works in read-only mode", async () => {
  stubFetch();
  const { tools, sent } = setup({ readOnly: true });
  await tools.look_at_frames.run({ times: "1, 2" });
  assert.equal(sent.length, 1);
});

test("a model without vision fails fast, before any snapshot, and stays blocked", async () => {
  stubFetch();
  const mark = path.join(os.tmpdir(), `hfe-mark-${process.pid}`);
  fs.rmSync(mark, { force: true });
  process.env.FAKE_HF_MARK = mark;
  const { tools, sent } = setup({ model: "blind-model" });
  await assert.rejects(tools.look_at_frames.run({}), /can't take images.*don't call look_at_frames again/s);
  assert.equal(fs.existsSync(mark), false, "no snapshot was taken");
  await assert.rejects(tools.look_at_frames.run({}), /can't take images/);
  assert.equal(sent.length, 0);
});

test("an upload refused for lack of vision blocks later looks", async () => {
  const calls = stubFetch({ upload: { status: 400, body: { detail: { message: "File uploads are not supported by the current language model." } } } });
  const { tools, sent } = setup({ model: null });
  await assert.rejects(tools.look_at_frames.run({ frames: 2 }), /can't take images/);
  const n = calls.length;
  await assert.rejects(tools.look_at_frames.run({ frames: 2 }), /can't take images/);
  assert.equal(calls.length, n, "the second call does no work");
  assert.equal(sent.length, 0);
});

test("file input turned off on the agent tells the user how to fix it", async () => {
  stubFetch({ upload: { status: 403, body: { detail: { message: "File uploads are disabled for this agent." } } } });
  const { tools } = setup();
  await assert.rejects(tools.look_at_frames.run({}), /hf-elevenagent setup/);
});

test("a failed snapshot reports its output", async () => {
  stubFetch();
  process.env.FAKE_HF_EXIT = "1";
  const { tools, sent } = setup();
  await assert.rejects(tools.look_at_frames.run({}), /snapshot failed \(exit code 1\)[\s\S]*composition failed to load/);
  assert.equal(sent.length, 0);
});

test("without a live conversation it refuses", async () => {
  stubFetch();
  const { tools } = setup({ conversation: false });
  await assert.rejects(tools.look_at_frames.run({}), /no live conversation/);
});

test("bad arguments are rejected before any work", async () => {
  const calls = stubFetch();
  const { tools } = setup();
  await assert.rejects(tools.look_at_frames.run({ frames: 0 }), /1 to 9/);
  await assert.rejects(tools.look_at_frames.run({ times: "soon" }), /seconds/);
  assert.equal(calls.filter((c) => c.form).length, 0);
});
