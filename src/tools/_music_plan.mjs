// Pure helpers for create_music: argument checks, composition-plan building,
// lyrics files, and summaries of what ElevenLabs produced. No I/O here except
// what callers pass in, so test/music.test.mjs can cover it offline.

export const LIMITS = {
  minSeconds: 3, maxSeconds: 600, // whole track (API: 3,000–600,000 ms)
  sectionMin: 3, sectionMax: 120, // one section (API: 3,000–120,000 ms per chunk)
  maxSections: 30, maxLines: 30, maxLineChars: 200, maxStyles: 50, maxStyleChars: 200,
  promptChars: 2000, nameChars: 100,
};
// Plans with chunks need music_v2 or later; music_v1 used a different shape and is deprecated.
export const PLAN_MODELS = new Set(["music_v2", "music_v2_5"]);
const INSTRUMENTAL_NEGATIVES = ["vocals", "singing", "lyrics"];

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const fmt = (n) => String(round(n, 2));

// "warm keys, vinyl crackle; 85 BPM" → ["warm keys", "vinyl crackle", "85 BPM"]
export function splitStyles(s) {
  if (s == null) return [];
  if (Array.isArray(s)) return s.flatMap(splitStyles);
  return String(s).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
}

// Lyrics given inline: lines separated by newlines or " / ".
export function splitLyrics(s) {
  if (s == null) return [];
  if (Array.isArray(s)) return s.flatMap(splitLyrics);
  return String(s).split(/\r?\n|\s+\/\s+/).map((x) => x.trim()).filter(Boolean);
}

// A lyrics file: "[Section name]" headings, each followed by its lines.
// Returns Map(lowercased name → { name, lines }). Throws on text before the first heading.
export function parseLyricsFile(text) {
  const out = new Map();
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const h = /^\[([^\]]+)\]$/.exec(line);
    if (h) {
      const name = h[1].trim();
      const key = name.toLowerCase();
      if (!out.has(key)) out.set(key, { name, lines: [] });
      cur = out.get(key);
      continue;
    }
    if (!cur) throw new Error("The lyrics file must start with a [Section name] heading matching one of your sections, with that section's lines under it.");
    cur.lines.push(line);
  }
  return out;
}

// Validate the sections argument and build an ElevenLabs composition plan
// ({ chunks }) for music_v2 / music_v2_5.
//   sections: [{ name, seconds, style, lyrics }]
//   text: optional overall description, used as the first section's leading styles
//   lyricsByName: optional Map from parseLyricsFile()
//   instrumental: true, false, or undefined (undefined → instrumental unless there are lyrics)
// Returns { plan, totalSeconds, instrumental, hasLyrics }.
export function buildPlan({ sections, text, lyricsByName = null, instrumental, durationSeconds }) {
  if (!Array.isArray(sections) || !sections.length) throw new Error("sections must be a non-empty list of { name, seconds, style }.");
  if (sections.length > LIMITS.maxSections) throw new Error(`At most ${LIMITS.maxSections} sections; merge some.`);
  const globalStyles = splitStyles(text);
  const seen = new Set();
  const rows = sections.map((s, i) => {
    const where = `Section ${i + 1}`;
    if (!s || typeof s !== "object") throw new Error(`${where} must be an object { name, seconds, style }.`);
    const name = String(s.name ?? "").replace(/[\[\]]/g, "").trim();
    if (!name || name.length > LIMITS.nameChars) throw new Error(`${where} needs a name of 1–${LIMITS.nameChars} characters, such as "Intro" or "Chorus".`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Section names must be unique; "${name}" appears twice. Number repeats, like "Chorus 2".`);
    seen.add(key);
    const sec = Number(s.seconds);
    if (!(sec >= LIMITS.sectionMin && sec <= LIMITS.sectionMax)) throw new Error(`${where} ("${name}") must last ${LIMITS.sectionMin}–${LIMITS.sectionMax} seconds; got ${s.seconds}. Split a long scene into two sections or merge a short one into its neighbour.`);
    const styles = splitStyles(s.style);
    if (!styles.length && !(i === 0 && globalStyles.length)) throw new Error(`${where} ("${name}") needs a style: comma-separated directions such as "drums drop out, solo piano, softer".`);
    let lines = splitLyrics(s.lyrics);
    const fromFile = lyricsByName?.get(key);
    if (fromFile) {
      if (lines.length) throw new Error(`"${name}" has lyrics both inline and in the lyrics file; keep one.`);
      lines = fromFile.lines;
    }
    if (lines.length > LIMITS.maxLines) throw new Error(`"${name}" has ${lines.length} lyric lines; the limit is ${LIMITS.maxLines} per section. Split it into two sections.`);
    const long = lines.find((l) => l.length > LIMITS.maxLineChars);
    if (long) throw new Error(`A lyric line in "${name}" is over ${LIMITS.maxLineChars} characters; break it into shorter lines.`);
    return { name, seconds: sec, styles, lines };
  });
  if (lyricsByName) {
    const unknown = [...lyricsByName.values()].filter((l) => !seen.has(l.name.toLowerCase()));
    if (unknown.length) throw new Error(`The lyrics file has [${unknown.map((u) => u.name).join("], [")}], which match no section. Section names: ${rows.map((r) => r.name).join(", ")}.`);
  }
  const hasLyrics = rows.some((r) => r.lines.length);
  if (instrumental === true && hasLyrics) throw new Error("Lyrics were given but instrumental is true. Set instrumental=false for a sung track, or drop the lyrics.");
  const inst = instrumental === undefined || instrumental === null ? !hasLyrics : instrumental !== false;
  const totalSeconds = round(rows.reduce((a, r) => a + r.seconds, 0), 3);
  if (totalSeconds < LIMITS.minSeconds || totalSeconds > LIMITS.maxSeconds) throw new Error(`Sections add up to ${fmt(totalSeconds)} seconds; the track must be ${LIMITS.minSeconds}–${LIMITS.maxSeconds} seconds.`);
  if (durationSeconds != null && durationSeconds !== "" && Math.abs(Number(durationSeconds) - totalSeconds) > 0.5) {
    throw new Error(`duration_seconds is ${durationSeconds} but the sections add up to ${fmt(totalSeconds)}. Make the section seconds sum to the composition length, or omit duration_seconds.`);
  }
  const chunks = rows.map((r, i) => {
    let positive = i === 0 ? [...globalStyles, ...r.styles] : r.styles;
    positive = positive.slice(0, LIMITS.maxStyles).map((x) => x.slice(0, LIMITS.maxStyleChars));
    if (!positive.length) positive = ["continue the established style"];
    const negative = inst ? INSTRUMENTAL_NEGATIVES.slice() : [];
    return {
      text: [`[${r.name}]`, ...r.lines].join("\n"),
      duration_ms: Math.round(r.seconds * 1000),
      positive_styles: positive,
      negative_styles: negative,
      context_adherence: "high",
    };
  });
  return { plan: { chunks }, totalSeconds, instrumental: inst, hasLyrics };
}

// A plan read from a file: either a raw ElevenLabs plan ({ chunks }) or a
// NAME.sections.json this tool wrote (its "plan" field). Checks the limits.
export function planFromFile(json) {
  const plan = json && Array.isArray(json.chunks) ? json : json?.plan;
  if (!plan || !Array.isArray(plan.chunks) || !plan.chunks.length) throw new Error("plan_file must hold an ElevenLabs composition plan { \"chunks\": [...] } or a NAME.sections.json saved by create_music.");
  if (plan.chunks.length > LIMITS.maxSections) throw new Error(`plan_file has ${plan.chunks.length} chunks; the limit is ${LIMITS.maxSections}.`);
  let total = 0;
  const chunks = plan.chunks.map((c, i) => {
    if (c && c.song_id && c.range) return c; // an audio reference chunk (inpainting): pass through
    const ms = Number(c?.duration_ms);
    if (!(ms >= LIMITS.sectionMin * 1000 && ms <= LIMITS.sectionMax * 1000)) throw new Error(`plan_file chunk ${i + 1} needs duration_ms between ${LIMITS.sectionMin * 1000} and ${LIMITS.sectionMax * 1000}.`);
    if (typeof c.text !== "string") throw new Error(`plan_file chunk ${i + 1} needs a text field such as "[Intro]".`);
    total += ms;
    const out = { text: c.text, duration_ms: ms, positive_styles: splitStyles(c.positive_styles), negative_styles: splitStyles(c.negative_styles) };
    if (c.context_adherence) out.context_adherence = c.context_adherence;
    return out;
  });
  const totalSeconds = total / 1000;
  if (totalSeconds > LIMITS.maxSeconds) throw new Error(`plan_file adds up to ${fmt(totalSeconds)} seconds; the limit is ${LIMITS.maxSeconds}.`);
  const hasLyrics = chunks.some((c) => typeof c.text === "string" && c.text.split("\n").some((l) => l.trim() && !/^\[.*\]$/.test(l.trim())));
  return { plan: { chunks }, totalSeconds, hasLyrics };
}

// Section name of a chunk's text: "[Verse 1]\nline…" → "Verse 1".
export function chunkName(text, i) {
  const m = /^\s*\[([^\]]+)\]/.exec(String(text || ""));
  return m ? m[1].trim() : `Section ${i + 1}`;
}

// Section timings from the plan ElevenLabs returns (or the one we sent).
// → [{ name, start, end, styles, lyrics }] in seconds.
export function sectionTimings(plan) {
  const chunks = plan?.chunks || [];
  let t = 0;
  return chunks.map((c, i) => {
    const dur = c.duration_ms != null ? c.duration_ms / 1000 : c.range ? (c.range.end_ms - c.range.start_ms) / 1000 : 0;
    const lines = String(c.text || "").split("\n").map((l) => l.trim()).filter((l) => l && !/^\[.*\]$/.test(l));
    const row = { name: c.text != null ? chunkName(c.text, i) : `Kept audio ${i + 1}`, start: round(t, 3), end: round(t + dur, 3) };
    if (c.positive_styles?.length) row.styles = c.positive_styles;
    if (lines.length) row.lyrics = lines;
    t += dur;
    return row;
  });
}

// ElevenLabs word timestamps [{ word, start_ms, end_ms }] → [{ text, start, end }] in seconds,
// the same shape create_speech writes.
export function musicWords(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((w) => w && typeof (w.word ?? w.text) === "string" && (w.word ?? w.text).trim())
    .map((w) => ({
      text: String(w.word ?? w.text).trim(),
      start: round((w.start_ms ?? w.start * 1000) / 1000, 3),
      end: round((w.end_ms ?? w.end * 1000) / 1000, 3),
    }));
}

// One line for the agent: "0–4 Calm Intro | 4–11 Drop | 11–16 Outro".
export function sectionLine(sections) {
  return sections.map((s) => `${fmt(s.start)}–${fmt(s.end)} ${s.name}`).join(" | ");
}

// Read the ElevenLabs error body for a useful next step. Copyright refusals
// come back with a suggested rewrite.
export function musicErrorMessage(status, bodyText) {
  let detail = bodyText;
  try { detail = JSON.parse(bodyText)?.detail ?? bodyText; } catch {}
  const kind = typeof detail === "object" && detail ? detail.status || detail.code : null;
  const data = typeof detail === "object" && detail ? detail.data || {} : {};
  const suggestion = data.prompt_suggestion || (data.composition_plan_suggestion ? JSON.stringify(data.composition_plan_suggestion).slice(0, 600) : null);
  if (kind === "bad_prompt" || kind === "bad_composition_plan") {
    return `ElevenLabs refused this music request because it names an artist, band or song, or uses copyrighted lyrics. Nothing was generated or charged.${suggestion ? ` Its suggested wording: ${suggestion}` : ""} Rewrite the description in your own words (genre, mood, instruments, tempo) and call create_music again.`;
  }
  let msg = typeof detail === "string" ? detail : detail?.message || (Array.isArray(detail) ? detail.map((d) => `${(d.loc || []).join(".")}: ${d.msg}`).join("; ") : JSON.stringify(detail));
  msg = String(msg || "").replace(/\s+/g, " ").slice(0, 400);
  if (status === 401) return `ElevenLabs rejected the API key (401). The user should check their key with: hf-elevenagent doctor`;
  if (status === 402 || /quota|credits/i.test(msg)) return `ElevenLabs says the account is out of credits or lacks music access (${status}): ${msg}. Tell the user; do not retry.`;
  if (status === 422) return `ElevenLabs rejected the music arguments (422): ${msg}. Fix the arguments and call create_music again.`;
  if (status === 429) return `ElevenLabs is rate-limiting music generation (429): ${msg}. Wait a minute before trying again, and tell the user.`;
  return `ElevenLabs music failed (${status}): ${msg}. Do not retry automatically; tell the user.`;
}
