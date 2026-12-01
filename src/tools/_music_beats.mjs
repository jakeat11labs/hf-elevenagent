// Pure helpers for find_beats: read the JSON that `hyperframes beats --json`
// and `hyperframes audio --json --quality local` print, and summarise it
// compactly for the agent. test/music.test.mjs covers these offline.

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
export const INLINE_BEATS = 64;
export const INLINE_BARS = 80;

// The JSON object in a command's output, ignoring npm notices around it; null if none.
export function parseJsonOut(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

// The beat file HyperFrames itself writes (beats/<audio>.json). Single-file
// analysis gives no strengths, so use HyperFrames' own default of 0.5.
export function beatFileJson(audioRel, times, strengths = []) {
  const beats = times.map((t, i) => ({ time: r3(t), strength: r3(strengths[i] ?? 0.5) }));
  return JSON.stringify({ version: 1, audio: audioRel, beats }, null, 2) + "\n";
}

// The nearest value in a sorted list.
export function nearest(list, t) {
  let best = null;
  for (const v of list) if (best === null || Math.abs(v - t) < Math.abs(best - t)) best = v;
  return best;
}

// Where the music audibly changes near a planned section start: the point in
// [t-1, t+4] seconds with the biggest loudness difference between the 1.5 s
// before and the 1.5 s after it. The last second of the file is left out so the
// closing fade to silence doesn't outweigh the real change.
// env: { startsAt, hopMs, values (dB) }. Returns { time, db } (db > 0 means
// louder after), or null if under 4 dB.
export function audibleChange(env, t, { from = -1, to = 4, span = 1.5, minDb = 4, ignoreEnd = 1 } = {}) {
  const v = env?.values, hop = (env?.hopMs || 0) / 1000, t0 = env?.startsAt || 0;
  if (!Array.isArray(v) || !v.length || !(hop > 0)) return null;
  const n = Math.max(1, Math.round(span / hop));
  const last = v.length - Math.round(ignoreEnd / hop); // exclusive end of usable values
  const mean = (a, b) => {
    const xs = v.slice(Math.max(0, a), Math.min(v.length, b)).filter(Number.isFinite).map((x) => Math.max(x, -60));
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
  };
  let best = null;
  for (let i = Math.max(n, Math.round((t + from - t0) / hop)); i <= Math.min(last - n, Math.round((t + to - t0) / hop)); i++) {
    const before = mean(i - n, i), after = mean(i, i + n);
    if (before == null || after == null) continue;
    const db = after - before;
    if (!best || Math.abs(db) > Math.abs(best.db)) best = { time: r3(t0 + i * hop), db };
  }
  return best && Math.abs(best.db) >= minDb ? best : null;
}

// Build the agent-facing summary.
//   beats: parsed `hyperframes beats <file> --json` ({ bpm, beatTimes })
//   audio: one item of `hyperframes audio --json` ({ duration, bpm, downbeats, sections }) or null
//   planned: [{ name, start }] from NAME.sections.json, or null
//   beatFile: the project-relative path of the full beat list
export function summarizeBeats({ audioRel, beats, audio, planned, beatFile }) {
  const times = (beats?.beatTimes || audio?.beats?.times || []).filter(Number.isFinite);
  const bpm = beats?.bpm ?? audio?.bpm?.value ?? null;
  const lines = [];
  const len = audio?.duration ? ` in ${r2(audio.duration)}s of audio` : "";
  lines.push(`${audioRel}: ${bpm ? `tempo about ${Math.round(bpm)} BPM` : "no steady tempo found"}, ${times.length} beats${len}.${times.length ? ` Every beat is in ${beatFile}.` : ""}`);
  if (times.length) {
    const shown = times.slice(0, INLINE_BEATS).map(r2).join(" ");
    lines.push(`Beats (s): ${shown}${times.length > INLINE_BEATS ? ` … (${times.length - INLINE_BEATS} more in the file)` : ""}`);
    if (times.length > 1) {
      const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
      lines.push(`Beat spacing about ${r2(gaps[Math.floor(gaps.length / 2)])}s.`);
    }
  } else {
    lines.push("No beats detected (the track may be ambient or beatless). Cut on the section times or loudness changes instead.");
  }
  const bars = (audio?.downbeats?.times || []).filter(Number.isFinite);
  if (bars.length) {
    const conf = audio.downbeats.confidence ? `, ${audio.downbeats.confidence} confidence` : "";
    lines.push(`Bar starts / downbeats (${audio.downbeats.meter || 4}/4${conf}): ${bars.slice(0, INLINE_BARS).map(r2).join(" ")}${bars.length > INLINE_BARS ? " …" : ""}`);
  }
  const spans = audio?.sections?.spans || [];
  if (spans.length) lines.push(`Detected sections (local signal analysis): ${spans.map((s) => `${r2(s.start)}–${r2(s.end)} ${s.label}`).join(" | ")}`);
  if (planned?.length) {
    const grid = bars.length ? bars : times;
    const env = audio?.envelope;
    const notes = planned.filter((p) => p.start > 0).map((p) => {
      const heard = env ? audibleChange(env, p.start) : null;
      if (heard) {
        const snapTo = times.length ? nearest(times, heard.time) : null;
        const at = snapTo != null && Math.abs(snapTo - heard.time) <= 0.2 ? snapTo : heard.time;
        return `${p.name} planned ${r2(p.start)}, heard at about ${r2(at)} (loudness ${heard.db > 0 ? "+" : ""}${Math.round(heard.db)} dB)`;
      }
      return grid.length ? `${p.name} planned ${r2(p.start)}, nearest ${bars.length ? "bar start" : "beat"} ${r2(nearest(grid, p.start))}` : null;
    }).filter(Boolean);
    if (notes.length) lines.push(`Section changes: ${notes.join("; ")}. The music often changes a bar or two after the planned time; cut where it is heard.`);
  }
  return lines.join("\n");
}
