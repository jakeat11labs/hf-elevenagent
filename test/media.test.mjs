// Offline tests for the media tools: sound effects, transcription, forced
// alignment, images and video. Every ElevenLabs call is stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import { scribeWords } from "../src/tools/transcribe.mjs";
import { explain, uploadable } from "../src/tools/_media.mjs";

function setup(cfg = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-media-")));
  fs.writeFileSync(path.join(root, "index.html"), "<html></html>\n");
  const ctx = { key: "test-key", cfg, assets: true, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } };
  return { root, ctx, tools: makeTools(new Project(root), ctx) };
}

// Replace global fetch with a handler (url, init) → Response for one test.
function stubFetch(t, handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init, calls.length); };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const ledger = (root) => JSON.parse(fs.readFileSync(path.join(root, "assets/assets.json"), "utf8"));

// ---------- sound effects ----------
test("create_sound_effect pins SFX v3 and passes prompt_influence", async (t) => {
  const { root, ctx, tools } = setup();
  const calls = stubFetch(t, () => new Response(Buffer.from("ID3fake-mp3")));
  const out = await tools.create_sound_effect.run({ text: "door knock", duration_seconds: 1, prompt_influence: 0.6, output: "assets/knock.mp3" });
  assert.match(out, /Saved assets\/knock\.mp3/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model_id, "eleven_text_to_sound_v3");
  assert.equal(body.prompt_influence, 0.6);
  assert.equal(body.duration_seconds, 1);
  assert.equal(ledger(root)[0].model, "eleven_text_to_sound_v3");
});

test("create_sound_effect: sfx_model overrides the model; prompt_influence is checked", async (t) => {
  const { tools } = setup({ sfx_model: "eleven_text_to_sound_v2" });
  const calls = stubFetch(t, () => new Response(Buffer.from("x")));
  await tools.create_sound_effect.run({ text: "pop", duration_seconds: 0.5, output: "assets/pop.mp3" });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model_id, "eleven_text_to_sound_v2");
  assert.equal("prompt_influence" in body, false);
  await assert.rejects(tools.create_sound_effect.run({ text: "pop", duration_seconds: 1, prompt_influence: 2, output: "assets/p2.mp3" }), /prompt_influence must be 0–1/);
});

test("a missing key permission names the access to add", async (t) => {
  const { tools } = setup();
  stubFetch(t, () => json({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission sound_generation to execute this operation." } }, 401));
  await assert.rejects(tools.create_sound_effect.run({ text: "pop", duration_seconds: 1, output: "assets/pop.mp3" }), /add the "Sound Effects" permission/);
});

// ---------- transcription ----------
const SCRIBE = {
  language_code: "eng", text: "Hello there. (laughs) Bye.", audio_duration_secs: 2.5, transcription_id: "tr1",
  words: [
    { text: "Hello", type: "word", start: 0.1, end: 0.4, speaker_id: "speaker_0", logprob: 0 },
    { text: " ", type: "spacing", start: 0.4, end: 0.5, speaker_id: "speaker_0", logprob: 0 },
    { text: "there.", type: "word", start: 0.5, end: 0.9, speaker_id: "speaker_0", logprob: 0 },
    { text: "(laughs)", type: "audio_event", start: 1, end: 1.4, speaker_id: "speaker_1", logprob: 0 },
    { text: "Bye.", type: "word", start: 1.5, end: 1.81234, speaker_id: "speaker_1", logprob: 0 },
  ],
};

test("scribeWords keeps words only, rounds, and adds speakers on request", () => {
  assert.deepEqual(scribeWords(SCRIBE.words), [
    { text: "Hello", start: 0.1, end: 0.4 }, { text: "there.", start: 0.5, end: 0.9 }, { text: "Bye.", start: 1.5, end: 1.812 },
  ]);
  assert.equal(scribeWords(SCRIBE.words, { speakers: true })[2].speaker, "speaker_1");
});

test("transcribe_media writes create_speech-format timings, with speakers when diarized", async (t) => {
  const { root, ctx, tools } = setup();
  fs.mkdirSync(path.join(root, "media"));
  fs.writeFileSync(path.join(root, "media/talk.mp3"), "ID3small");
  const calls = stubFetch(t, () => json(SCRIBE));
  const out = await tools.transcribe_media.run({ path: "media/talk.mp3", diarize: true, keyterms: ["HyperFrames"] });
  assert.match(out, /assets\/talk\.words\.json/);
  assert.match(out, /2 speakers/);
  assert.match(out, /Transcript: Hello there/);
  const form = calls[0].init.body;
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/speech-to-text");
  assert.equal(form.get("model_id"), "scribe_v3");
  assert.equal(form.get("diarize"), "true");
  assert.equal(form.get("timestamps_granularity"), "word");
  assert.deepEqual(form.getAll("keyterms"), ["HyperFrames"]);
  const words = JSON.parse(fs.readFileSync(path.join(root, "assets/talk.words.json"), "utf8"));
  assert.equal(words.audio, "media/talk.mp3");
  assert.deepEqual(words.words[0], { text: "Hello", start: 0.1, end: 0.4, speaker: "speaker_0" });
  assert.equal(words.words.length, 3);
  assert.ok(ctx.changed.has("assets/talk.words.json"));
  const entry = ledger(root)[0];
  assert.equal(entry.kind, "transcript");
  assert.equal(entry.source, "media/talk.mp3");
  assert.equal(entry.model, "scribe_v3");
});

test("transcribe_media: no speaker field without diarize, a new name when the default exists, stt_model override", async (t) => {
  const { root, tools } = setup({ stt_model: "scribe_v2" });
  fs.writeFileSync(path.join(root, "talk.wav"), "RIFFsmall");
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/talk.words.json"), "{}");
  const calls = stubFetch(t, () => json(SCRIBE));
  const out = await tools.transcribe_media.run({ path: "talk.wav" });
  assert.match(out, /assets\/talk-2\.words\.json/);
  assert.equal(calls[0].init.body.get("model_id"), "scribe_v2");
  const words = JSON.parse(fs.readFileSync(path.join(root, "assets/talk-2.words.json"), "utf8")).words;
  assert.equal("speaker" in words[0], false);
});

test("transcribe_media refuses non-media files and names the Speech to Text permission", async (t) => {
  const { root, tools } = setup();
  await assert.rejects(tools.transcribe_media.run({ path: "index.html" }), /not an audio or video file/);
  await assert.rejects(tools.transcribe_media.run({ path: "nope.mp3" }), /does not exist/);
  fs.writeFileSync(path.join(root, "a.mp3"), "ID3");
  stubFetch(t, () => json({ detail: { status: "missing_permissions", message: "missing the permission speech_to_text" } }, 401));
  await assert.rejects(tools.transcribe_media.run({ path: "a.mp3" }), /"Speech to Text" permission/);
});

test("align_script reads the script from a project file and writes timings", async (t) => {
  const { root, tools } = setup();
  fs.writeFileSync(path.join(root, "vo.mp3"), "ID3");
  fs.writeFileSync(path.join(root, "script.txt"), "Hello there.");
  const calls = stubFetch(t, () => json({ characters: [], words: [{ text: "Hello", start: 0, end: 0.3, loss: 0.1 }, { text: "there.", start: 0.35, end: 0.7, loss: 0.2 }], loss: 0.15 }));
  const out = await tools.align_script.run({ path: "vo.mp3", text_file: "script.txt", output: "assets/vo.words.json" });
  assert.match(out, /Timed 2 words/);
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/forced-alignment");
  assert.equal(calls[0].init.body.get("text"), "Hello there.");
  const j = JSON.parse(fs.readFileSync(path.join(root, "assets/vo.words.json"), "utf8"));
  assert.deepEqual(j, { audio: "vo.mp3", words: [{ text: "Hello", start: 0, end: 0.3 }, { text: "there.", start: 0.35, end: 0.7 }] });
  await assert.rejects(tools.align_script.run({ path: "vo.mp3" }), /exact script/);
});

test("uploadable pulls a small mono MP3 out of a video with ffmpeg", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "ffmpeg not installed" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-ff-"));
  const video = path.join(dir, "clip.mp4");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=5", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:v", "libx264", "-c:a", "aac", video]);
  assert.equal(r.status, 0);
  const up = await uploadable(video, "clip.mp4");
  assert.match(up.file, /audio\.mp3$/);
  assert.ok(fs.statSync(up.file).size > 0);
  await up.cleanup();
  assert.equal(fs.existsSync(up.file), false);
  const silent = path.join(dir, "silent.mp4");
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=5", "-t", "1", "-c:v", "libx264", silent]);
  await assert.rejects(uploadable(silent, "silent.mp4"), /no audio track/);
});

// ---------- images ----------
function flows({ mime = "image/png", status = "completed", failure } = {}) {
  return (url, init) => {
    if (url.endsWith("/v1/flows/image") || url.endsWith("/v1/flows/video")) return json({ id: "gen1", status: "pending" });
    if (url.includes("/v1/flows/")) {
      if (status === "failed") return json({ id: "gen1", status: "failed", ...failure });
      return json({ id: "gen1", status, content_url: "https://storage.example/gen1", content_mime_type: mime });
    }
    if (url === "https://storage.example/gen1") {
      assert.equal(init.headers, undefined, "the signed URL must not get the API key");
      return new Response(Buffer.from("fake-media-bytes"));
    }
    throw new Error("unexpected fetch " + url);
  };
}

test("create_image starts, polls and saves the image, with a reference image", async (t) => {
  const { root, ctx, tools } = setup();
  fs.writeFileSync(path.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const calls = stubFetch(t, flows());
  const out = await tools.create_image.run({ prompt: "a paper plane", aspect_ratio: "16:9", reference_image: "logo.png", output: "assets/plane.png" });
  assert.match(out, /Saved assets\/plane\.png/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model_id, "gemini-3.1-flash-lite-image");
  assert.equal(body.aspect_ratio, "16:9");
  assert.deepEqual(body.images, [{ type: "inline_base64", mime_type: "image/png", content_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") }]);
  assert.equal(fs.readFileSync(path.join(root, "assets/plane.png"), "utf8"), "fake-media-bytes");
  assert.ok(ctx.changed.has("assets/plane.png"));
  const e = ledger(root)[0];
  assert.equal(e.kind, "image");
  assert.equal(e.reference_image, "logo.png");
  assert.equal(e.generation_id, "gen1");
});

test("create_image fixes the extension when the model returns another format", async (t) => {
  const { root, tools } = setup({ image_model: "gpt-image-2", image_quality: "low" });
  const calls = stubFetch(t, flows({ mime: "image/jpeg" }));
  const out = await tools.create_image.run({ prompt: "x", output: "assets/a.png" });
  assert.match(out, /saved as assets\/a\.jpg/);
  assert.ok(fs.existsSync(path.join(root, "assets/a.jpg")));
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model_id, "gpt-image-2");
  assert.equal(body.quality, "low");
});

test("create_image reports a failed generation and an unapproved model", async (t) => {
  const { tools } = setup();
  stubFetch(t, flows({ status: "failed", failure: { failure_reason: "moderated", error_message: "Rejected by moderation." } }));
  await assert.rejects(tools.create_image.run({ prompt: "x", output: "assets/b.png" }), /failed \(moderated\).*Rephrase/);
  const err = explain(Object.assign(new Error("ElevenLabs 403: Model 'x' has not been approved for use in this workspace."), { status: 403 }), "Image & Video");
  assert.match(err.message, /workspace has not approved this model/);
  assert.match(explain(Object.assign(new Error("ElevenLabs 401: missing the permission"), { status: 401 }), "Image & Video").message, /"Image & Video" permission/);
});

test("create_image checks its arguments before calling ElevenLabs", async (t) => {
  const { tools } = setup();
  const calls = stubFetch(t, flows());
  await assert.rejects(tools.create_image.run({ prompt: "x", output: "assets/c.gif" }), /output must be a new file/);
  await assert.rejects(tools.create_image.run({ prompt: "x", aspect_ratio: "7:3", output: "assets/c.png" }), /aspect_ratio must be one of/);
  await assert.rejects(tools.create_image.run({ prompt: "x", reference_image: "missing.png", output: "assets/c.png" }), /does not exist/);
  assert.equal(calls.length, 0);
});

// ---------- video ----------
test("create_video is off unless video_tools is true", async (t) => {
  const calls = stubFetch(t, flows());
  for (const cfg of [{}, { video_tools: false }, { video_tools: "yes" }]) {
    const { tools } = setup(cfg);
    await assert.rejects(tools.create_video.run({ prompt: "x", output: "assets/v.mp4" }), /Video generation is off on this computer/);
  }
  assert.equal(calls.length, 0);
});

test("create_video starts a job that media_status finishes", async (t) => {
  const { root, ctx, tools } = setup({ video_tools: true });
  const calls = stubFetch(t, flows({ mime: "video/mp4" }));
  const out = await tools.create_video.run({ prompt: "a wave", duration_seconds: 4, output: "assets/wave.mp4" });
  assert.match(out, /job_id gen1/);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { model_id: "veo-3.1-fast-generate-001", prompt: "a wave", duration_secs: 4, aspect_ratio: "16:9", generate_audio: false, resolution: "720p" });
  const done = await tools.media_status.run({ job_id: "gen1" });
  assert.match(done, /Saved assets\/wave\.mp4/);
  assert.ok(ctx.changed.has("assets/wave.mp4"));
  assert.equal(ledger(root)[0].kind, "video");
  await assert.rejects(tools.media_status.run({ job_id: "gen1" }), /No running media job/);
  await assert.rejects(tools.create_video.run({ prompt: "x", duration_seconds: 5, output: "assets/w2.mp4" }), /4, 6 or 8/);
});

test("explain: a model ElevenLabs won't run is not blamed on the key's permissions", async () => {
  const { explain } = await import("../src/tools/_media.mjs");
  const err = (status, message) => Object.assign(new Error(`ElevenLabs ${status}: ${message}`), { status });
  for (const e of [err(403, "GPT Image 1 is not currently available."), err(403, "ByteDance models are disabled by default and require explicit approval before use."), err(410, "GPT Image 1.5 has been retired. Switch to GPT Image 2.5 Sunburst.")]) {
    const m = explain(e, "Image & Video").message;
    assert.match(m, /will not run this model/);
    assert.doesNotMatch(m, /permission/);
  }
  assert.match(explain(err(403, "Model 'x' has not been approved for use in this workspace."), "Image & Video").message, /has not approved this model/);
  assert.match(explain(err(401, "missing the permission"), "Image & Video").message, /add the "Image & Video" permission/);
});
