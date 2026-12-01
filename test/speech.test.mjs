// Offline tests for the voiceover tools (src/tools/speech.mjs and _speech_lib.mjs).
// Every ElevenLabs call is answered by a stubbed fetch; nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import {
  wordsFromAlignment, parseScenes, parseDialogue, cleanScript, chunkLines, mp3Frames, joinMp3, dialogueTimeline,
} from "../src/tools/_speech_lib.mjs";

// ---------- fixtures ----------
// One MPEG-1 Layer III frame at 128 kbps / 44.1 kHz is 417 bytes and 1152 samples.
function frame({ info = false } = {}) {
  const b = Buffer.alloc(417);
  b[0] = 0xff; b[1] = 0xfb; b[2] = 0x90; b[3] = 0x64;
  if (info) b.write("Info", 36, "latin1");
  return b;
}
function mp3(nFrames) {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4]); // 4-byte tag body
  return Buffer.concat([id3, frame({ info: true }), ...Array.from({ length: nFrames }, () => frame())]);
}
const FRAME_S = 1152 / 44100;

// Character alignment for text, every character 0.1s long.
function alignment(text, t0 = 0) {
  const chars = [...text];
  return { characters: chars, character_start_times_seconds: chars.map((_, i) => t0 + i * 0.1), character_end_times_seconds: chars.map((_, i) => t0 + (i + 1) * 0.1) };
}

function tmp() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-speech-")));
  const ctx = { key: "test-key", cfg: { tts_model: "eleven_v4" }, assets: true, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } };
  return { root, ctx, tools: makeTools(new Project(root), ctx) };
}
const ledger = (root) => JSON.parse(fs.readFileSync(path.join(root, "assets/assets.json"), "utf8"));

// Replace global fetch for one test. handler(url, body, method) returns a JSON value
// or { status, json }. Every call is recorded.
function stubFetch(t, handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url).replace("https://api.elevenlabs.io", "");
    const body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : undefined;
    calls.push({ url: u, method: opts.method, body });
    let r = await handler(u, body, opts.method);
    if (!(r && typeof r === "object" && "status" in r && "json" in r)) r = { status: 200, json: r };
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = orig; });
  return calls;
}
const ttsReply = (text, frames = 20) => ({ audio_base64: mp3(frames).toString("base64"), alignment: alignment(text), normalized_alignment: alignment(text) });
const voiceReply = (u) => (/^\/v1\/voices\//.test(u) ? { voice_id: "v1", name: "Test Voice" } : null);

// ---------- pure helpers ----------
test("wordsFromAlignment: words with times, audio tags left out", () => {
  const al = alignment("[excited] Hi there, [sighs]friend.");
  const w = wordsFromAlignment(al);
  assert.deepEqual(w.map((x) => x.text), ["Hi", "there,", "friend."]);
  assert.equal(w[0].start, 1.0); // after "[excited] "
  assert.equal(w[0].end, 1.2);
  assert.deepEqual(Object.keys(w[0]).sort(), ["end", "start", "text"]); // same shape as before
});

test("wordsFromAlignment: a character range, an offset and extra fields", () => {
  const al = alignment("Did you?Yes.");
  const a = wordsFromAlignment(al, { from: 0, to: 8, extra: { speaker: "A" } });
  const b = wordsFromAlignment(al, { from: 8, offset: 10, extra: { speaker: "B" } });
  assert.deepEqual(a.map((x) => x.text), ["Did", "you?"]);
  assert.deepEqual(b, [{ text: "Yes.", start: 10.8, end: 11.2, speaker: "B" }]);
  assert.deepEqual(wordsFromAlignment(null), []);
});

test("cleanScript drops # lines and comments; parseScenes splits on headings", () => {
  assert.equal(cleanScript("# title\nHello <!-- note -->there.\n\n\n\nBye."), "Hello there.\n\nBye.");
  const s = parseScenes("Opening line.\n## The Hook\n[warm] Hi.\n## The Hook\nAgain.\n## empty\n# also empty\n");
  assert.deepEqual(s, [{ name: "intro", text: "Opening line." }, { name: "the-hook", text: "[warm] Hi." }, { name: "the-hook-2", text: "Again." }]);
  assert.deepEqual(parseScenes("Just one scene.", "promo"), [{ name: "promo", text: "Just one scene." }]);
});

test("parseDialogue reads Name: lines and joins continuation lines", () => {
  assert.deepEqual(parseDialogue("# cast\nAna: [curious] Ready?\nBen: Yes.\nLet's go.\n"), [
    { speaker: "Ana", text: "[curious] Ready?" }, { speaker: "Ben", text: "Yes. Let's go." },
  ]);
  assert.throws(() => parseDialogue("no speaker here"), /Name: what they say/);
});

test("chunkLines keeps whole lines and stays under the limit", () => {
  const lines = [{ text: "a".repeat(800) }, { text: "b".repeat(800) }, { text: "c".repeat(800) }, { text: "d".repeat(10) }];
  assert.deepEqual(chunkLines(lines, 1_900), [[0, 1], [2, 3]]);
});

test("mp3Frames skips ID3 and the Info frame; joinMp3 joins audio frames only", () => {
  const a = mp3(10), b = mp3(5);
  const fa = mp3Frames(a);
  assert.equal(fa.frames.length, 11);
  assert.ok(fa.frames[0].info);
  assert.ok(Math.abs(fa.seconds - 10 * FRAME_S) < 1e-9);
  const j = joinMp3([a, b]);
  assert.equal(j.buf.length, 15 * 417);
  assert.equal(j.buf[0], 0xff);
  assert.ok(Math.abs(j.seconds[1] - 5 * FRAME_S) < 1e-9);
  assert.throws(() => joinMp3([Buffer.from("nope")]), /not a readable MP3/);
});

test("dialogueTimeline maps segments to speakers and lines", () => {
  const resp = { alignment: alignment("Hi?Yo."), voice_segments: [
    { voice_id: "va", start_time_seconds: 0, end_time_seconds: 0.3, character_start_index: 0, character_end_index: 3, dialogue_input_index: 0 },
    { voice_id: "vb", start_time_seconds: 0.3, end_time_seconds: 0.6, character_start_index: 3, character_end_index: 6, dialogue_input_index: 1 },
  ] };
  const lines = [{ speaker: "X", text: "zero" }, { speaker: "Ana", text: "Hi?" }, { speaker: "Ben", text: "Yo." }];
  const tl = dialogueTimeline(resp, lines, [1, 2], 5);
  assert.deepEqual(tl.words.map((w) => `${w.speaker}:${w.text}@${w.start}`), ["Ana:Hi?@5", "Ben:Yo.@5.3"]);
  assert.deepEqual(tl.segments.map((s) => [s.line, s.speaker, s.start, s.end]), [[1, "Ana", 5, 5.3], [2, "Ben", 5.3, 5.6]]);
});

// ---------- create_speech ----------
test("create_speech: argument checks fail before any network call", async (t) => {
  const calls = stubFetch(t, () => { throw new Error("no network in this test"); });
  const { tools, ctx } = tmp();
  const run = (a) => tools.create_speech.run({ output: "assets/a.mp3", ...a });
  await assert.rejects(run({ text: "Hi" }), /voice_id is required/);
  await assert.rejects(run({ voice_id: "v1" }), /text or script_file/);
  await assert.rejects(run({ voice_id: "v1", text: "Hi", script_file: "s.txt" }), /not both/);
  await assert.rejects(run({ voice_id: "v1", text: "x".repeat(3_001) }), /limit is 3000.*create_narration/);
  await assert.rejects(run({ voice_id: "v1", text: "Hi", stability: 2 }), /stability must be/);
  await assert.rejects(run({ voice_id: "v1", text: "Hi", language: "English" }), /ISO 639-1/);
  await assert.rejects(run({ voice_id: "v1", text: "Hi", output: "a.mp3" }), /assets\/NAME\.mp3/);
  const drafts = ctx.drafts;
  ctx.drafts = { blocks: new Map(), saved: new Set(), wait: async () => null }; // no 10s wait for a draft
  await assert.rejects(run({ voice_id: "v1", script_file: "missing.txt" }), /does not exist/);
  ctx.drafts = drafts;
  ctx.cfg.tts_model = "eleven_flash_v2_5";
  await assert.rejects(run({ voice_id: "v1", text: "[excited] Hi" }), /Audio tags/);
  ctx.assets = false;
  await assert.rejects(run({ voice_id: "v1", text: "Hi" }), /hf-elevenagent assets on/);
  assert.equal(calls.length, 0);
});

test("create_speech: saves the MP3, words without tags, and a full ledger entry", async (t) => {
  const { root, tools, ctx } = tmp();
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/pronunciation.json"), JSON.stringify({ dictionary_id: "d1", version_id: "ver1", rules: [{ word: "Zqx", say_as: "zebra" }] }));
  const text = "[excited] Meet Zqx now.";
  const calls = stubFetch(t, (u, body) => voiceReply(u) ?? ttsReply(body.text));
  const out = await tools.create_speech.run({ text, voice_id: "v1", output: "assets/vo/a.mp3", stability: 0.4, seed: 42, language: "en" });
  assert.match(out, /Saved assets\/vo\/a\.mp3/);
  assert.match(out, /Test Voice \(v1\), eleven_v4, seed 42/);
  assert.match(out, /Applied 1 pronunciation rule/);
  const req = calls.find((c) => c.url.startsWith("/v1/text-to-speech/v1/with-timestamps"));
  assert.deepEqual(req.body, {
    text, model_id: "eleven_v4", seed: 42, voice_settings: { stability: 0.4 }, language_code: "en",
    pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: "d1", version_id: "ver1" }],
  });
  const words = JSON.parse(fs.readFileSync(path.join(root, "assets/vo/a.words.json"), "utf8"));
  assert.equal(words.audio, "assets/vo/a.mp3");
  assert.deepEqual(words.words.map((w) => w.text), ["Meet", "Zqx", "now."]);
  const e = ledger(root).at(-1);
  assert.equal(e.kind, "speech");
  assert.equal(e.text, text);
  assert.equal(e.voice_id, "v1");
  assert.equal(e.voice_name, "Test Voice");
  assert.equal(e.model, "eleven_v4");
  assert.deepEqual(e.settings, { stability: 0.4 });
  assert.equal(e.seed, 42);
  assert.equal(e.language, "en");
  assert.deepEqual(e.pronunciation, { dictionary_id: "d1", version_id: "ver1", rules: 1 });
  assert.equal(e.words_file, "assets/vo/a.words.json");
  assert.ok(ctx.changed.has("assets/vo/a.mp3") && ctx.changed.has("assets/vo/a.words.json"));
  assert.deepEqual(ctx.generated, ["assets/vo/a.mp3"]);
});

test("create_speech: a drafted script_file is saved and voiced; same_as repeats the take", async (t) => {
  const { root, tools, ctx } = tmp();
  const calls = stubFetch(t, (u, body) => voiceReply(u) ?? ttsReply(body.text));
  ctx.drafts.take("Here it is.\n```text file=scripts/vo.md\n# Narration\nHello world.\n```\n");
  await tools.create_speech.run({ script_file: "scripts/vo.md", voice_id: "v1", output: "assets/one.mp3", similarity: 0.9 });
  assert.equal(fs.readFileSync(path.join(root, "scripts/vo.md"), "utf8"), "# Narration\nHello world.\n");
  assert.ok(ctx.changed.has("scripts/vo.md"));
  const first = calls.filter((c) => c.body?.text).at(-1).body;
  assert.equal(first.text, "Hello world."); // # lines are not spoken
  const e1 = ledger(root).at(-1);
  assert.equal(e1.script_file, "scripts/vo.md");
  await tools.create_speech.run({ same_as: "assets/one.mp3", output: "assets/two.mp3" });
  const second = calls.filter((c) => c.body?.text).at(-1).body;
  assert.equal(second.text, "Hello world.");
  assert.equal(second.seed, first.seed);
  assert.deepEqual(second.voice_settings, { similarity_boost: 0.9 });
  assert.match(calls.filter((c) => c.body?.text).at(-1).url, /^\/v1\/text-to-speech\/v1\//);
  await assert.rejects(tools.create_speech.run({ same_as: "assets/nope.mp3", output: "assets/three.mp3" }), /not in assets\/assets\.json/);
});

test("create_speech: API errors say what to do next", async (t) => {
  stubFetch(t, () => ({ status: 404, json: { detail: { message: "A voice with voice_id 'zz' was not found." } } }));
  const { tools } = tmp();
  await assert.rejects(tools.create_speech.run({ text: "Hi", voice_id: "zz", output: "assets/a.mp3" }), /not found\. Pick a voice ID from list_voices/);
});

// ---------- create_narration ----------
test("create_narration: one clip per scene with neighbour context, then status", async (t) => {
  const { root, tools } = tmp();
  const calls = stubFetch(t, (u, body) => voiceReply(u) ?? ttsReply(body.text, 10));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(path.join(root, "scripts/vo.md"), "# Promo\n## Open\nWelcome in.\n## Middle\nHere is how.\n## Close\nSee you.\n");
  const out = await tools.create_narration.run({ script_file: "scripts/vo.md", output_dir: "assets/vo/", voice_id: "v1", seed: 7 });
  assert.match(out, /finished: 3 of 3 clips/);
  assert.match(out, /- open: assets\/vo\/open\.mp3/);
  for (const n of ["open", "middle", "close"]) {
    assert.ok(fs.existsSync(path.join(root, `assets/vo/${n}.mp3`)), n);
    assert.ok(fs.existsSync(path.join(root, `assets/vo/${n}.words.json`)), n);
  }
  const reqs = calls.filter((c) => c.body?.text);
  const mid = reqs.find((c) => c.body.text === "Here is how.").body;
  assert.equal(mid.previous_text, "Welcome in.");
  assert.equal(mid.next_text, "See you.");
  assert.ok(reqs.every((c) => c.body.seed === 7));
  const entries = ledger(root);
  assert.deepEqual(entries.map((e) => e.scene).sort(), ["close", "middle", "open"]);
  assert.ok(entries.every((e) => e.narration === "assets/vo" && e.script_file === "scripts/vo.md"));
  const status = await tools.narration_status.run({});
  assert.match(status, /finished: 3 of 3/);
  // only= regenerates one scene into a new folder; existing names are refused up front.
  await assert.rejects(tools.create_narration.run({ script_file: "scripts/vo.md", output_dir: "assets/vo", voice_id: "v1" }), /already exists/);
  await assert.rejects(tools.create_narration.run({ script_file: "scripts/vo.md", only: ["nope"], output_dir: "assets/vo2", voice_id: "v1" }), /No scene named nope/);
  const one = await tools.create_narration.run({ script_file: "scripts/vo.md", only: ["Middle"], output_dir: "assets/vo2", same_as: "assets/vo/open.mp3" });
  assert.match(one, /1 of 1 clips/);
  assert.equal(calls.filter((c) => c.body?.text).at(-1).body.seed, 7);
});

test("create_narration: inline scenes, and a failed clip is reported, not retried", async (t) => {
  const { tools } = tmp();
  stubFetch(t, (u, body) => voiceReply(u) ?? (body.text === "Bad." ? { status: 500, json: { detail: "boom" } } : ttsReply(body.text, 5)));
  const out = await tools.create_narration.run({ scenes: [{ name: "a", text: "Good." }, { name: "b", text: "Bad." }], output_dir: "assets/n", voice_id: "v1" });
  assert.match(out, /1 of 2 clips, 1 failed \(not retried\)/);
  assert.match(out, /- b: failed: ElevenLabs 500/);
  await assert.rejects(tools.create_narration.run({ scenes: [{ name: "x", text: "1" }, { name: "x", text: "2" }], output_dir: "assets/m", voice_id: "v1" }), /Two scenes are named x/);
  await assert.rejects(tools.create_narration.run({ scenes: [{ name: "x", text: "1" }], output_dir: "vo", voice_id: "v1" }), /under assets\//);
});

// ---------- create_dialogue ----------
test("create_dialogue: long dialogue is generated in parts, joined, and timed per speaker", async (t) => {
  const { root, tools } = tmp();
  const long = "word ".repeat(200).trim(); // 999 characters
  const calls = stubFetch(t, (u, body) => {
    if (!u.startsWith("/v1/text-to-dialogue/with-timestamps")) return voiceReply(u);
    const text = body.inputs.map((i) => i.text).join("");
    let at = 0;
    const segs = body.inputs.map((inp, k) => {
      const s = { voice_id: inp.voice_id, start_time_seconds: at * 0.1, end_time_seconds: (at + inp.text.length) * 0.1, character_start_index: at, character_end_index: at + inp.text.length, dialogue_input_index: k };
      at += inp.text.length; return s;
    });
    return { audio_base64: mp3(body.inputs.length * 10).toString("base64"), alignment: alignment(text), voice_segments: segs };
  });
  const out = await tools.create_dialogue.run({
    speakers: [{ name: "Ana", voice_id: "va" }, { name: "Ben", voice_id: "vb" }],
    lines: [{ speaker: "Ana", text: "[curious] Ready?" }, { speaker: "ben", text: long }, { speaker: "Ana", text: long }, { speaker: "Ben", text: "Go." }],
    output: "assets/chat.mp3", seed: 9,
  });
  assert.match(out, /4 lines by Ana, Ben, eleven_v4, seed 9, generated in 2 parts and joined/);
  const reqs = calls.filter((c) => c.url.startsWith("/v1/text-to-dialogue"));
  assert.equal(reqs.length, 2);
  assert.deepEqual(reqs[0].body.inputs.map((i) => i.voice_id), ["va", "vb"]);
  assert.ok(reqs[0].body.future_text.length <= 100 && reqs[1].body.previous_text.length <= 100);
  assert.ok(!reqs[0].body.previous_text && !reqs[1].body.future_text);
  const w = JSON.parse(fs.readFileSync(path.join(root, "assets/chat.words.json"), "utf8"));
  assert.deepEqual(w.speakers, [{ name: "Ana", voice_id: "va" }, { name: "Ben", voice_id: "vb" }]);
  assert.deepEqual(w.segments.map((s) => [s.line, s.speaker]), [[0, "Ana"], [1, "Ben"], [2, "Ana"], [3, "Ben"]]);
  assert.equal(w.words[0].text, "Ready?"); // the tag is not a word
  assert.equal(w.words[0].speaker, "Ana");
  // Part two starts after part one's audio (20 frames), not at zero.
  const partTwo = w.segments.find((s) => s.line === 2);
  assert.ok(Math.abs(partTwo.start - 20 * FRAME_S) < 0.001, `${partTwo.start}`);
  assert.equal(fs.statSync(path.join(root, "assets/chat.mp3")).size, 40 * 417);
  const e = ledger(root).at(-1);
  assert.equal(e.kind, "dialogue");
  assert.equal(e.parts, 2);
  assert.equal(e.seed, 9);
  assert.equal(e.lines.length, 4);
});

test("create_dialogue: checks the cast and the length first", async (t) => {
  const calls = stubFetch(t, () => { throw new Error("no network in this test"); });
  const { tools } = tmp();
  const sp = [{ name: "Ana", voice_id: "va" }];
  await assert.rejects(tools.create_dialogue.run({ speakers: sp, lines: [{ speaker: "Cy", text: "Hi" }], output: "assets/d.mp3" }), /No voice for Cy/);
  await assert.rejects(tools.create_dialogue.run({ lines: [{ speaker: "Ana", text: "Hi" }], output: "assets/d.mp3" }), /speakers is required/);
  await assert.rejects(tools.create_dialogue.run({ speakers: sp, lines: Array.from({ length: 7 }, () => ({ speaker: "Ana", text: "x".repeat(900) })), output: "assets/d.mp3" }), /limit is 6000/);
  assert.equal(calls.length, 0);
});

// ---------- set_pronunciation ----------
test("set_pronunciation: creates, updates and clears the project dictionary", async (t) => {
  const { root, tools } = tmp();
  let n = 0;
  const calls = stubFetch(t, (u) => {
    if (u === "/v1/pronunciation-dictionaries/add-from-rules") return { id: "dict1", version_id: `v${++n}` };
    if (u === "/v1/pronunciation-dictionaries/dict1/set-rules") return { id: "dict1", version_id: `v${++n}` };
    return { status: 404, json: { detail: "unexpected" } };
  });
  assert.match(await tools.set_pronunciation.run({}), /no pronunciation rules/);
  await tools.set_pronunciation.run({ rules: [{ word: "HeyGen", say_as: "hey jen" }] });
  let f = JSON.parse(fs.readFileSync(path.join(root, "assets/pronunciation.json"), "utf8"));
  assert.deepEqual(f, { dictionary_id: "dict1", version_id: "v1", rules: [{ word: "HeyGen", say_as: "hey jen" }] });
  assert.deepEqual(calls[0].body.rules, [{ string_to_replace: "HeyGen", type: "alias", alias: "hey jen" }]);
  const out = await tools.set_pronunciation.run({ rules: [{ word: "Nginx", ipa: "/ˈɛndʒɪnɛks/" }] });
  assert.match(out, /Saved 2 pronunciation rules/);
  assert.deepEqual(calls[1].body.rules[1], { string_to_replace: "Nginx", type: "phoneme", phoneme: "ˈɛndʒɪnɛks", alphabet: "ipa" });
  f = JSON.parse(fs.readFileSync(path.join(root, "assets/pronunciation.json"), "utf8"));
  assert.equal(f.version_id, "v2");
  await assert.rejects(tools.set_pronunciation.run({ rules: [{ word: "X", say_as: "a", ipa: "b" }] }), /either say_as or ipa/);
  assert.match(await tools.set_pronunciation.run({ remove: ["HeyGen", "Nginx"] }), /Removed all/);
  f = JSON.parse(fs.readFileSync(path.join(root, "assets/pronunciation.json"), "utf8"));
  assert.deepEqual(f, { dictionary_id: "dict1", version_id: null, rules: [] });
  assert.equal(calls.length, 2); // clearing the rules needs no API call
});

// ---------- list_voices ----------
test("list_voices: library search filters, notes, and voices this project used", async (t) => {
  const { root, tools } = tmp();
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/assets.json"), JSON.stringify([{ file: "assets/vo/a.mp3", kind: "speech", voice_id: "lib1", voice_name: "Lib One" }, { file: "assets/old.mp3", kind: "speech", voice_id: "gone", voice_name: "Old Voice" }]));
  const calls = stubFetch(t, () => ({ voices: [
    { voice_id: "lib1", name: "Lib One", gender: "female", age: "young", accent: "british", language: "en", use_case: "narrative_story", descriptive: "calm", description: "A calm voice.", rate: 2, notice_period: 30 },
  ] }));
  const out = await tools.list_voices.run({ library: true, gender: "female", accent: "british", use_case: "narrative_story" });
  const q = new URLSearchParams(calls[0].url.split("?")[1]);
  assert.ok(calls[0].url.startsWith("/v1/shared-voices?"));
  assert.equal(q.get("gender"), "female");
  assert.equal(q.get("use_cases"), "narrative_story");
  assert.equal(q.get("include_custom_rates"), "false");
  assert.match(out, /^lib1 \| Lib One \| female, young, british, en \| narrative_story, calm \| A calm voice\. \| costs 2x credits; notice period 30 days \| used in this project: assets\/vo\/a\.mp3/);
  assert.match(out, /does not take a custom voice slot/);
  assert.match(out, /Voices this project already used:\ngone \| Old Voice/);
});
