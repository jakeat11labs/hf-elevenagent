// Pure helpers for the voiceover tools in speech.mjs: script parsing, word
// timings from ElevenLabs character alignment, MP3 frame handling for joining
// dialogue parts, and model facts checked against the live API. No network,
// no file system: everything here is unit-tested offline.

// Per-request character limits from GET /v1/models (checked 2026-12-01).
export const MODEL_MAX_CHARS = {
  eleven_v4: 100_000, eleven_v4_turbo: 100_000, eleven_v4_hq: 2_500,
  eleven_v3: 5_000, eleven_v3_conversational: 5_000,
  eleven_multilingual_v2: 10_000, eleven_flash_v2_5: 40_000, eleven_turbo_v2_5: 40_000,
  eleven_flash_v2: 30_000, eleven_turbo_v2: 30_000,
};
export const modelMaxChars = (model) => MODEL_MAX_CHARS[model] ?? 5_000;
// Models that perform [audio tags] instead of reading them out.
export const TAG_MODELS = new Set(["eleven_v4", "eleven_v4_turbo", "eleven_v4_hq", "eleven_v3", "eleven_v3_conversational"]);
// Text to Dialogue runs on these only.
export const DIALOGUE_MODELS = new Set(["eleven_v4", "eleven_v3"]);
// IPA rules in a pronunciation dictionary were verified on eleven_v4 (and are
// silently dropped by eleven_flash_v2_5), so other models get a warning.
export const IPA_VERIFIED_MODELS = new Set(["eleven_v4"]);

// Measured on eleven_v4 with-timestamps: ~70 characters of script per second of
// wall time (465 chars in 6.4s, 1,425 chars in 21s), plus ~1s overhead.
// Estimates use a slower 45 chars/s to leave room for queueing.
export const estimateSeconds = (chars) => Math.ceil(2 + chars / 45);

export const TAG_RE = /\[[^\]\n]{1,80}\]/g;
export const hasTags = (s) => { TAG_RE.lastIndex = 0; return TAG_RE.test(s); };

export const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
export const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
const r3 = (n) => Math.round(n * 1000) / 1000;

// A script file as spoken text: HTML comments and lines starting with # are
// never spoken; runs of blank lines collapse to one.
export function cleanScript(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Scenes from a script file: each "# name" or "## name" heading starts a scene.
// Text before the first heading becomes a scene named "intro". With no headings
// the whole file is one scene named fallbackName.
export function parseScenes(text, fallbackName = "narration") {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const scenes = [];
  let cur = { name: null, lines: [] };
  const push = () => { const t = cleanScript(cur.lines.join("\n")); if (t) scenes.push({ name: cur.name, text: t }); };
  for (const l of lines) {
    const m = /^\s{0,3}#{1,2}\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) { push(); cur = { name: m[1], lines: [] }; } else cur.lines.push(l);
  }
  push();
  const hadHeadings = scenes.some((s) => s.name);
  const seen = new Map();
  return scenes.map((s, i) => {
    let name = slug(s.name ?? (hadHeadings ? "intro" : fallbackName)) || `scene-${i + 1}`;
    const n = (seen.get(name) || 0) + 1; seen.set(name, n);
    if (n > 1) name = `${name}-${n}`;
    return { name, text: s.text };
  });
}

// Dialogue from a script file: "Name: line" per line. A line without a known
// "Name:" prefix continues the previous line. # lines and blank lines are skipped.
export function parseDialogue(text) {
  const out = [];
  for (const raw of cleanScript(text).split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^([^:\[\]]{1,40}):\s*(.*)$/.exec(l);
    if (m && !/^https?$/i.test(m[1])) out.push({ speaker: m[1].trim(), text: m[2].trim() });
    else if (out.length) out[out.length - 1].text += " " + l;
    else throw new Error(`Dialogue lines must look like "Name: what they say"; the first line was: ${clip(l, 60)}`);
  }
  return out.filter((l) => l.text);
}

// Split dialogue lines into parts of at most max characters, at line boundaries.
export function chunkLines(lines, max = 1_900) {
  const chunks = [];
  let cur = [], n = 0;
  lines.forEach((l, i) => {
    const len = l.text.length;
    if (cur.length && n + len > max) { chunks.push(cur); cur = []; n = 0; }
    cur.push(i); n += len;
  });
  if (cur.length) chunks.push(cur);
  return chunks;
}

// ElevenLabs character alignment → [{ text, start, end }] per word, for the
// characters [from, to). Audio tags such as [excited] are performed, not spoken,
// so they are left out of the words. offset shifts every time (for joined parts);
// extra fields (such as speaker) are copied onto each word.
export function wordsFromAlignment(al, { from = 0, to, offset = 0, extra } = {}) {
  const chars = al?.characters;
  if (!chars?.length) return [];
  const st = al.character_start_times_seconds, en = al.character_end_times_seconds;
  const end = Math.min(to ?? chars.length, chars.length);
  const words = [];
  let cur = null, inTag = false;
  const flush = () => { if (cur && /[\p{L}\p{N}]/u.test(cur.text)) words.push(cur); cur = null; };
  for (let i = from; i < end; i++) {
    const ch = chars[i];
    if (inTag) { if (ch === "]") inTag = false; continue; }
    if (ch === "[") { flush(); inTag = true; continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    if (!cur) cur = { text: "", start: st[i], end: en[i] };
    cur.text += ch; cur.end = en[i];
  }
  flush();
  return words.map((w) => ({ text: w.text, start: r3(w.start + offset), end: r3(w.end + offset), ...(extra || {}) }));
}

// Dialogue response → words with speaker names, and one timeline segment per
// line. lineMap[k] is the global line index of input k in this part.
export function dialogueTimeline(resp, lines, lineMap, offset = 0) {
  const al = resp.alignment || resp.normalized_alignment;
  const words = [], byLine = new Map();
  for (const seg of resp.voice_segments || []) {
    const li = lineMap[seg.dialogue_input_index] ?? seg.dialogue_input_index;
    const speaker = lines[li]?.speaker ?? seg.voice_id;
    words.push(...wordsFromAlignment(al, { from: seg.character_start_index, to: seg.character_end_index, offset, extra: { speaker } }));
    const s = byLine.get(li) || { line: li, speaker, voice_id: seg.voice_id, start: Infinity, end: 0 };
    s.start = Math.min(s.start, seg.start_time_seconds + offset); s.end = Math.max(s.end, seg.end_time_seconds + offset);
    byLine.set(li, s);
  }
  const segments = [...byLine.values()].sort((a, b) => a.start - b.start)
    .map((s) => ({ ...s, start: r3(s.start), end: r3(s.end), text: lines[s.line]?.text ?? "" }));
  return { words, segments };
}

// ---------- MP3 frames ----------
// ElevenLabs MP3s start with an ID3 tag and a silent Xing/Info frame. Joining
// parts byte-for-byte would leave those mid-stream and make players misread the
// length, so join() strips them and keeps only the audio frames.
const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export function mp3Frames(buf) {
  let i = 0;
  if (buf.length >= 10 && buf.toString("latin1", 0, 3) === "ID3") i = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  const frames = [];
  let samples = 0, rate = 0;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) break;
    const ver = (buf[i + 1] >> 3) & 3, layer = (buf[i + 1] >> 1) & 3;
    const bi = buf[i + 2] >> 4, si = (buf[i + 2] >> 2) & 3, pad = (buf[i + 2] >> 1) & 1;
    if (ver === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) break; // Layer III only
    const br = (ver === 3 ? BR1 : BR2)[bi] * 1000, sr = SR[ver][si];
    const spf = ver === 3 ? 1152 : 576;
    const len = Math.floor((spf / 8) * br / sr) + pad;
    if (len < 5 || i + len > buf.length) break;
    const head = buf.toString("latin1", i + 4, Math.min(i + 48, i + len));
    const info = frames.length === 0 && /Xing|Info/.test(head);
    frames.push({ off: i, len, info });
    if (!info) samples += spf;
    rate = sr;
    i += len;
  }
  return { frames, seconds: rate ? samples / rate : 0 };
}

// Join MP3 parts into one stream of audio frames. Returns the joined bytes and
// each part's length in seconds, for offsetting word timings.
export function joinMp3(parts) {
  const out = [], seconds = [];
  for (const b of parts) {
    const { frames, seconds: s } = mp3Frames(b);
    if (!frames.length) throw new Error("ElevenLabs returned audio that is not a readable MP3.");
    for (const f of frames) if (!f.info) out.push(b.subarray(f.off, f.off + f.len));
    seconds.push(s);
  }
  return { buf: Buffer.concat(out), seconds };
}
