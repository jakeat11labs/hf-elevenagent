// Offline tests for the music tools: argument checks, plan building, the
// multipart response, beat summaries. fetch and the HyperFrames CLI are stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import { boundaryOf, parseDetailed, parseMultipart } from "../src/tools/_music_multipart.mjs";
import { buildPlan, musicErrorMessage, musicWords, parseLyricsFile, planFromFile, sectionLine, sectionTimings, splitStyles } from "../src/tools/_music_plan.mjs";
import { audibleChange, beatFileJson, parseJsonOut, summarizeBeats } from "../src/tools/_music_beats.mjs";

const tmpProject = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-music-")));
const makeCtx = (cfg = {}) => ({ key: "test-key", cfg: { music_model: "music_v2_5", ...cfg }, assets: true, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } });

// A multipart/mixed body like /v1/music/detailed returns. The audio deliberately
// contains CRLF and dashes so the parser can't rely on them.
const AUDIO = Buffer.concat([Buffer.from("ID3"), Buffer.from([0, 1, 2, 0x0d, 0x0a, 0x2d, 0x2d, 0xff]), Buffer.alloc(64, 0xaa)]);
function multipart(json, audio = AUDIO, boundary = "----boundaryabc123") {
  return {
    contentType: `multipart/mixed; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(json)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: audio/mpeg\r\nContent-Disposition: attachment; filename="music.mp3"\r\n\r\n`),
      audio,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}
const DETAILED = {
  composition_plan: { chunks: [
    { text: "[Intro]", duration_ms: 5000, positive_styles: ["lo-fi", "85 BPM"], negative_styles: [] },
    { text: "[Main Loop]", duration_ms: 5000, positive_styles: ["laid-back groove"], negative_styles: [] },
  ] },
  song_metadata: { title: "Quiet Afternoon", genres: ["hip-hop"] },
  words_timestamps: null,
};

// Replace global fetch for one test; records each request.
function stubFetch(t, respond) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts, body: opts?.body ? JSON.parse(opts.body) : null });
    return respond(calls.at(-1));
  };
  t.after(() => { globalThis.fetch = orig; });
  return calls;
}
const okResponse = (json, extraHeaders = {}) => {
  const m = multipart(json);
  return new Response(m.body, { status: 200, headers: { "content-type": m.contentType, "song-id": "SONG123", ...extraHeaders } });
};

// ---------- multipart ----------
test("multipart: boundary from the header, JSON and binary audio parts intact", () => {
  assert.equal(boundaryOf('multipart/mixed; boundary="----x y"'), "----x y");
  assert.equal(boundaryOf("multipart/mixed; boundary=----boundarye38"), "----boundarye38");
  assert.equal(boundaryOf("application/json"), null);
  const m = multipart(DETAILED);
  const parts = parseMultipart(m.body, boundaryOf(m.contentType));
  assert.equal(parts.length, 2);
  assert.equal(parts[1].headers["content-type"], "audio/mpeg");
  const { json, audio } = parseDetailed(m.body, m.contentType);
  assert.equal(json.song_metadata.title, "Quiet Afternoon");
  assert.ok(audio.equals(AUDIO), "audio bytes come back exactly");
});

test("multipart: missing audio part throws a clear error", () => {
  const b = "----b";
  const body = Buffer.from(`--${b}\r\nContent-Type: application/json\r\n\r\n{}\r\n--${b}--\r\n`);
  assert.throws(() => parseDetailed(body, `multipart/mixed; boundary=${b}`), /no audio/);
});

// ---------- plan building ----------
test("buildPlan: sections become chunks with the overall text leading the first", () => {
  const { plan, totalSeconds, instrumental, hasLyrics } = buildPlan({
    text: "ambient cinematic, felt piano, 72 BPM",
    sections: [
      { name: "Calm Intro", seconds: 4, style: "sparse, no drums" },
      { name: "Drop", seconds: 7.5, style: "driving drums; pulsing bass" },
      { name: "Outro", seconds: 5, style: "solo piano" },
    ],
  });
  assert.equal(totalSeconds, 16.5);
  assert.equal(instrumental, true);
  assert.equal(hasLyrics, false);
  assert.deepEqual(plan.chunks.map((c) => c.duration_ms), [4000, 7500, 5000]);
  assert.equal(plan.chunks[0].text, "[Calm Intro]");
  assert.deepEqual(plan.chunks[0].positive_styles, ["ambient cinematic", "felt piano", "72 BPM", "sparse", "no drums"]);
  assert.deepEqual(plan.chunks[1].positive_styles, ["driving drums", "pulsing bass"]);
  for (const c of plan.chunks) assert.ok(c.negative_styles.includes("vocals"), "instrumental sections avoid vocals");
});

test("buildPlan: lyrics (inline or from a file) imply vocals and land in the chunk text", () => {
  const lyricsByName = parseLyricsFile("# notes\n[Chorus]\nMake it shine\nMake it bright\n");
  const { plan, instrumental, hasLyrics } = buildPlan({
    sections: [
      { name: "Verse", seconds: 8, style: "pop", lyrics: "Morning light / We build" },
      { name: "Chorus", seconds: 8, style: "anthemic" },
    ],
    lyricsByName,
  });
  assert.equal(hasLyrics, true);
  assert.equal(instrumental, false);
  assert.equal(plan.chunks[0].text, "[Verse]\nMorning light\nWe build");
  assert.equal(plan.chunks[1].text, "[Chorus]\nMake it shine\nMake it bright");
  assert.deepEqual(plan.chunks[1].negative_styles, []);
});

test("buildPlan: refuses bad sections with a next step", () => {
  const ok = { name: "A", seconds: 5, style: "x" };
  assert.throws(() => buildPlan({ sections: [] }), /non-empty list/);
  assert.throws(() => buildPlan({ sections: [{ ...ok, seconds: 2 }] }), /3–120 seconds/);
  assert.throws(() => buildPlan({ sections: [{ ...ok, seconds: 121 }] }), /Split a long scene/);
  assert.throws(() => buildPlan({ sections: [ok, { ...ok, name: "a" }] }), /unique/);
  assert.throws(() => buildPlan({ sections: [{ ...ok, style: "" }, { ...ok, name: "B" }] }), /needs a style/);
  assert.throws(() => buildPlan({ sections: Array.from({ length: 31 }, (_, i) => ({ ...ok, name: `S${i}` })) }), /At most 30/);
  assert.throws(() => buildPlan({ sections: Array.from({ length: 6 }, (_, i) => ({ ...ok, name: `S${i}`, seconds: 110 })) }), /add up to 660/);
  assert.throws(() => buildPlan({ sections: [ok, { ...ok, name: "B" }], durationSeconds: 30 }), /add up to 10/);
  assert.throws(() => buildPlan({ sections: [{ ...ok, lyrics: "la" }], instrumental: true }), /instrumental is true/);
  assert.throws(() => buildPlan({ sections: [ok], lyricsByName: parseLyricsFile("[Bridge]\nla\n") }), /\[Bridge\], which match no section/);
  assert.throws(() => buildPlan({ sections: [{ ...ok, lyrics: "x".repeat(201) }] }), /over 200 characters/);
  assert.doesNotThrow(() => buildPlan({ sections: [ok, { ...ok, name: "B" }], durationSeconds: 10.2 }));
});

test("parseLyricsFile: needs a heading before the first line", () => {
  assert.throws(() => parseLyricsFile("la la\n[Verse]\n"), /must start with a \[Section name\]/);
  const m = parseLyricsFile("[Verse 1]\n one \n\n[verse 1]\ntwo\n");
  assert.deepEqual(m.get("verse 1").lines, ["one", "two"]);
});

test("planFromFile: accepts a saved sections file or a raw plan, checks limits", () => {
  const saved = { audio: "assets/a.mp3", sections: [], plan: DETAILED.composition_plan };
  const a = planFromFile(saved);
  assert.equal(a.totalSeconds, 10);
  assert.equal(a.hasLyrics, false);
  const b = planFromFile({ chunks: [{ text: "[V]\nhello there", duration_ms: 4000, positive_styles: ["pop"] }] });
  assert.equal(b.hasLyrics, true);
  assert.throws(() => planFromFile({ nope: 1 }), /composition plan/);
  assert.throws(() => planFromFile({ chunks: [{ text: "[V]", duration_ms: 1000, positive_styles: [] }] }), /duration_ms between/);
});

test("section timings, word timings and the one-line summary", () => {
  const s = sectionTimings({ chunks: [{ text: "[Intro]", duration_ms: 4000 }, { text: "[Verse]\nla la\nlo", duration_ms: 6500, positive_styles: ["pop"] }] });
  assert.deepEqual(s, [{ name: "Intro", start: 0, end: 4 }, { name: "Verse", start: 4, end: 10.5, styles: ["pop"], lyrics: ["la la", "lo"] }]);
  assert.equal(sectionLine(s), "0–4 Intro | 4–10.5 Verse");
  assert.deepEqual(musicWords([{ word: "Morning", start_ms: 560, end_ms: 960 }, { word: " ", start_ms: 1, end_ms: 2 }]), [{ text: "Morning", start: 0.56, end: 0.96 }]);
  assert.deepEqual(musicWords(null), []);
  assert.deepEqual(splitStyles(["a, b", "c"]), ["a", "b", "c"]);
});

test("musicErrorMessage: copyright refusals carry the suggested rewrite", () => {
  const m = musicErrorMessage(400, JSON.stringify({ detail: { status: "bad_prompt", data: { prompt_suggestion: "An epic rock ballad" } } }));
  assert.match(m, /Nothing was generated/);
  assert.match(m, /An epic rock ballad/);
  assert.match(musicErrorMessage(422, JSON.stringify({ detail: [{ loc: ["body", "seed"], msg: "bad" }] })), /422.*body\.seed: bad/);
});

// ---------- create_music ----------
test("create_music: a plain prompt keeps the old behaviour and saves sections", async (t) => {
  const root = tmpProject();
  const calls = stubFetch(t, () => okResponse(DETAILED));
  const ctx = makeCtx();
  const tools = makeTools(new Project(root), ctx);
  const out = await tools.create_music.run({ text: "warm lo-fi, 85 BPM", duration_seconds: 10, output: "assets/bed.mp3" });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/music\/detailed\?output_format=mp3_44100_128$/);
  assert.equal(calls[0].opts.headers["xi-api-key"], "test-key");
  assert.deepEqual(calls[0].body, { prompt: "warm lo-fi, 85 BPM", music_length_ms: 10000, model_id: "music_v2_5", force_instrumental: true });
  assert.ok(fs.readFileSync(path.join(root, "assets/bed.mp3")).equals(AUDIO));
  const sj = JSON.parse(fs.readFileSync(path.join(root, "assets/bed.sections.json"), "utf8"));
  assert.deepEqual(sj.sections.map((s) => [s.name, s.start, s.end]), [["Intro", 0, 5], ["Main Loop", 5, 10]]);
  assert.equal(sj.song_id, "SONG123");
  assert.equal(sj.seed, null);
  assert.match(out, /0–5 Intro \| 5–10 Main Loop/);
  assert.match(out, /Quiet Afternoon/);
  assert.match(out, /plan_file: assets\/bed\.sections\.json/);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, "assets/assets.json"), "utf8"));
  assert.equal(ledger[0].kind, "music");
  assert.equal(ledger[0].mode, "prompt");
  assert.equal(ledger[0].song_id, "SONG123");
  assert.deepEqual(ledger[0].composition_plan, DETAILED.composition_plan);
  assert.deepEqual([...ctx.changed].sort(), ["assets/bed.mp3", "assets/bed.sections.json"]);
});

test("create_music: sections with a lyrics file send a seeded plan and save word timings", async (t) => {
  const root = tmpProject();
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/words.txt"), "[Verse]\nPixels waking up\n");
  const reply = { composition_plan: null, song_metadata: {}, words_timestamps: [{ word: "Pixels", start_ms: 4059, end_ms: 4540 }, { word: "waking", start_ms: 4600, end_ms: 5080 }] };
  const calls = stubFetch(t, () => okResponse(reply));
  const ctx = makeCtx();
  const tools = makeTools(new Project(root), ctx);
  const out = await tools.create_music.run({
    text: "synthwave, 118 BPM", output: "assets/theme.mp3", lyrics_file: "assets/words.txt", seed: 42, duration_seconds: 15,
    sections: [{ name: "Intro", seconds: 4, style: "no drums" }, { name: "Verse", seconds: 7, style: "vocals" }, { name: "Outro", seconds: 4, style: "fade" }],
  });
  const body = calls[0].body;
  assert.equal(body.seed, 42);
  assert.equal(body.with_timestamps, true);
  assert.equal(body.prompt, undefined);
  assert.equal(body.force_instrumental, undefined, "force_instrumental is only valid with a prompt");
  assert.deepEqual(body.composition_plan.chunks.map((c) => c.text), ["[Intro]", "[Verse]\nPixels waking up", "[Outro]"]);
  const words = JSON.parse(fs.readFileSync(path.join(root, "assets/theme.words.json"), "utf8"));
  assert.deepEqual(words, { audio: "assets/theme.mp3", words: [{ text: "Pixels", start: 4.059, end: 4.54 }, { text: "waking", start: 4.6, end: 5.08 }] });
  const sj = JSON.parse(fs.readFileSync(path.join(root, "assets/theme.sections.json"), "utf8"));
  assert.deepEqual(sj.sections.map((s) => [s.name, s.start, s.end]), [["Intro", 0, 4], ["Verse", 4, 11], ["Outro", 11, 15]]);
  assert.equal(sj.seed, 42);
  assert.match(out, /Seed 42/);
  assert.match(out, /Pixels@4\.059/);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, "assets/assets.json"), "utf8"));
  assert.equal(ledger[0].lyrics_file, "assets/words.txt");
  assert.equal(ledger[0].words_file, "assets/theme.words.json");
  assert.equal(ledger[0].instrumental, false);
});

test("create_music: plan_file regenerates from a saved sections file with a chosen seed", async (t) => {
  const root = tmpProject();
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/old.sections.json"), JSON.stringify({ audio: "assets/old.mp3", plan: DETAILED.composition_plan }));
  const calls = stubFetch(t, () => okResponse(DETAILED));
  const tools = makeTools(new Project(root), makeCtx());
  await tools.create_music.run({ plan_file: "assets/old.sections.json", output: "assets/new.mp3" });
  const body = calls[0].body;
  assert.equal(body.composition_plan.chunks.length, 2);
  assert.ok(Number.isInteger(body.seed) && body.seed >= 0, "a seed is chosen when none is given");
  const ledger = JSON.parse(fs.readFileSync(path.join(root, "assets/assets.json"), "utf8"));
  assert.equal(ledger[0].seed, body.seed);
  assert.equal(ledger[0].plan_file, "assets/old.sections.json");
});

test("create_music: bad arguments fail before any request", async (t) => {
  const root = tmpProject();
  const calls = stubFetch(t, () => okResponse(DETAILED));
  const tools = makeTools(new Project(root), makeCtx());
  const run = (a) => tools.create_music.run({ output: "assets/x.mp3", ...a });
  await assert.rejects(run({ text: "x", duration_seconds: 601 }), /3–600/);
  await assert.rejects(run({ text: "x", duration_seconds: 2 }), /3–600/);
  await assert.rejects(run({ duration_seconds: 10 }), /text is required/);
  await assert.rejects(run({ text: "x", duration_seconds: 10, seed: 5 }), /seed only works with sections/);
  await assert.rejects(run({ text: "x", duration_seconds: 10, lyrics_file: "a.txt" }), /needs sections/);
  await assert.rejects(run({ sections: [{ name: "A", seconds: 5, style: "x" }], plan_file: "p.json" }), /not both/);
  await assert.rejects(run({ sections: [{ name: "A", seconds: 5, style: "x" }], seed: -1 }), /seed must be/);
  await assert.rejects(run({ sections: [{ name: "A", seconds: 5, style: "x" }], lyrics_file: "missing.txt" }), /does not exist/);
  await assert.rejects(run({ text: "x", duration_seconds: 10, output: "music.mp3" }), /assets\/NAME\.mp3/);
  const v1 = makeTools(new Project(root), makeCtx({ music_model: "music_v1" }));
  await assert.rejects(v1.create_music.run({ output: "assets/y.mp3", sections: [{ name: "A", seconds: 5, style: "x" }] }), /music_v2/);
  assert.equal(calls.length, 0);
});

test("create_music: asset tools off or read-only mode refuse", async () => {
  const root = tmpProject();
  const off = makeTools(new Project(root), { ...makeCtx(), assets: false });
  await assert.rejects(off.create_music.run({ text: "x", duration_seconds: 10, output: "assets/x.mp3" }), /assets on/);
  const ro = makeTools(new Project(root, { readOnly: true }), makeCtx());
  await assert.rejects(ro.create_music.run({ text: "x", duration_seconds: 10, output: "assets/x.mp3" }), /Read-only/);
});

test("create_music: an API error comes back as an actionable message, nothing saved", async (t) => {
  const root = tmpProject();
  stubFetch(t, () => new Response(JSON.stringify({ detail: { status: "bad_prompt", data: { prompt_suggestion: "An upbeat anthem" } } }), { status: 400 }));
  const tools = makeTools(new Project(root), makeCtx());
  await assert.rejects(tools.create_music.run({ text: "sounds like a famous band", duration_seconds: 10, output: "assets/x.mp3" }), /An upbeat anthem/);
  assert.equal(fs.existsSync(path.join(root, "assets/x.mp3")), false);
});

test("create_music: a slow generation returns a job_id and music_status collects it", async (t) => {
  const root = tmpProject();
  let release;
  const gate = new Promise((r) => { release = r; });
  stubFetch(t, async () => { await gate; return okResponse(DETAILED); });
  const tools = makeTools(new Project(root), makeCtx({ music_wait_seconds: 0.05 }));
  const first = await tools.create_music.run({ text: "x", duration_seconds: 10, output: "assets/slow.mp3" });
  assert.match(first, /Still generating assets\/slow\.mp3/);
  const id = /job_id "([^"]+)"/.exec(first)[1];
  await assert.rejects(tools.create_music.run({ text: "x", duration_seconds: 10, output: "assets/slow.mp3" }), /already being generated/);
  assert.match(await tools.music_status.run({ job_id: id, wait_seconds: 0 }), /Still generating/);
  release();
  const done = await tools.music_status.run({ job_id: id, wait_seconds: 5 });
  assert.match(done, /Saved assets\/slow\.mp3/);
  assert.ok(fs.existsSync(path.join(root, "assets/slow.mp3")));
  await assert.rejects(tools.music_status.run({ job_id: "nope" }), /No music job/);
});

// ---------- beats ----------
const BEATS_OUT = { ok: true, file: "/abs/assets/song.mp3", count: 6, bpm: 120, beatTimes: [0.5, 1, 1.5, 2, 2.5, 3] };
const ENV = { startsAt: 0, hopMs: 250, scale: "db", values: [...Array(16).fill(-35), ...Array(16).fill(-15)] }; // jumps at 4 s
const AUDIO_OUT = { version: 1, items: [{ file: "assets/song.mp3", duration: 8, bpm: { value: 120 }, downbeats: { times: [0.5, 2.5, 4.5, 6.5], meter: 4, confidence: "low" }, sections: { spans: [{ start: 0, end: 4, label: "A" }, { start: 4, end: 8, label: "B" }] }, envelope: ENV }] };

test("beat helpers: JSON out of noisy output, HyperFrames' beat file shape, audible change", () => {
  assert.deepEqual(parseJsonOut(`npm warn something\n${JSON.stringify({ a: 1 })}\n`), { a: 1 });
  assert.equal(parseJsonOut("no json"), null);
  const f = JSON.parse(beatFileJson("assets/song.mp3", [0.1234, 1]));
  assert.deepEqual(f, { version: 1, audio: "assets/song.mp3", beats: [{ time: 0.123, strength: 0.5 }, { time: 1, strength: 0.5 }] });
  const c = audibleChange(ENV, 3.5);
  assert.equal(c.time, 4);
  assert.ok(c.db > 15);
  assert.equal(audibleChange({ startsAt: 0, hopMs: 250, values: Array(40).fill(-20) }, 4), null);
});

test("summarizeBeats: tempo, beats, bars, sections and planned changes", () => {
  const s = summarizeBeats({ audioRel: "assets/song.mp3", beats: BEATS_OUT, audio: AUDIO_OUT.items[0], planned: [{ name: "Intro", start: 0 }, { name: "Drop", start: 3.5 }], beatFile: "beats/assets/song.mp3.json" });
  assert.match(s, /tempo about 120 BPM, 6 beats in 8s/);
  assert.match(s, /Beats \(s\): 0\.5 1 1\.5 2 2\.5 3/);
  assert.match(s, /Bar starts \/ downbeats \(4\/4, low confidence\): 0\.5 2\.5 4\.5 6\.5/);
  assert.match(s, /0–4 A \| 4–8 B/);
  assert.match(s, /Drop planned 3\.5, heard at about 4 \(loudness \+20 dB\)/);
  const many = summarizeBeats({ audioRel: "a.mp3", beats: { bpm: 100, beatTimes: Array.from({ length: 100 }, (_, i) => i * 0.6) }, audio: null, planned: null, beatFile: "beats/a.mp3.json" });
  assert.match(many, /… \(36 more in the file\)/);
  assert.match(summarizeBeats({ audioRel: "a.mp3", beats: { bpm: null, beatTimes: [] }, audio: null, beatFile: "b" }), /No beats detected/);
});

// A fake `npx` on PATH stands in for the HyperFrames CLI and logs its arguments.
function fakeNpx(t, root) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-npx-"));
  const log = path.join(bin, "args.log");
  fs.writeFileSync(path.join(bin, "beats.json"), JSON.stringify(BEATS_OUT));
  fs.writeFileSync(path.join(bin, "audio.json"), JSON.stringify(AUDIO_OUT));
  fs.writeFileSync(path.join(bin, "npx"), `#!/bin/sh\necho "$@" >> "${log}"\necho "npm notice noise"\nif [ "$3" = "beats" ]; then cat "${bin}/beats.json"; else cat "${bin}/audio.json"; fi\n`, { mode: 0o755 });
  const orig = process.env.PATH;
  process.env.PATH = `${bin}:${orig}`;
  t.after(() => { process.env.PATH = orig; });
  return () => fs.readFileSync(log, "utf8");
}

test("find_beats: runs local analysis only, writes the beat file, snaps planned sections", async (t) => {
  const root = tmpProject();
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/song.mp3"), AUDIO);
  fs.writeFileSync(path.join(root, "assets/song.sections.json"), JSON.stringify({ sections: [{ name: "Intro", start: 0, end: 3.5 }, { name: "Drop", start: 3.5, end: 8 }] }));
  const args = fakeNpx(t, root);
  const ctx = makeCtx();
  ctx.assets = false; // analysis is local and free: it does not need asset tools
  const tools = makeTools(new Project(root), ctx);
  const out = await tools.find_beats.run({ audio: "assets/song.mp3" });
  assert.match(out, /tempo about 120 BPM/);
  assert.match(out, /Drop planned 3\.5, heard at about 4/);
  const logged = args();
  assert.match(logged, /--yes hyperframes@\d+\.\d+\.\d+ beats assets\/song\.mp3 --json/);
  assert.match(logged, /--quality local/);
  assert.doesNotMatch(logged, /best/);
  const file = JSON.parse(fs.readFileSync(path.join(root, "beats/assets/song.mp3.json"), "utf8"));
  assert.equal(file.audio, "assets/song.mp3");
  assert.equal(file.beats.length, 6);
  assert.ok(ctx.changed.has("beats/assets/song.mp3.json"));
  await assert.rejects(tools.find_beats.run({ audio: "assets/nope.mp3" }), /does not exist/);
  await assert.rejects(tools.find_beats.run({ audio: "assets/song.sections.json" }), /audio or video file/);
  await assert.rejects(tools.find_beats.run({ audio: "../x.mp3" }), /outside the project/);
});
