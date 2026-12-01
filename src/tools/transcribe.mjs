// Transcription of the user's own recordings (ElevenLabs Speech to Text, Scribe)
// and forced alignment of a known script. Both write word timings in the same
// format create_speech does: { audio, words: [{ text, start, end }] }, plus a
// speaker on each word when speakers were told apart.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { api, clip } from "../core.mjs";
import { TOOL_BUDGET_MS, assetTarget, needAssets, needWrite, readText, recordAsset } from "../project.mjs";
import { AUDIO_EXTS, VIDEO_EXTS, explain, extOf, filePart, promiseJob, round3, uploadable } from "./_media.mjs";

export const order = 55;

export const STT_MODEL = "scribe_v3";
const MEDIA_EXTS = [...AUDIO_EXTS, ...VIDEO_EXTS];
const BACKGROUND_TIMEOUT_MS = 20 * 60_000; // a long recording may finish after the tool call returns

export const definitions = [
  {
    name: "transcribe_media",
    description: "Transcribe an audio or video file in the project with ElevenLabs Speech to Text, saving word timings (same format as create_speech) to assets/NAME.words.json for captions or timing visuals. Requires enabled asset tools and Speech to Text access; may consume credits. A long file may return a job ID: then call media_status.",
    params: {
      path: { type: "string", description: "Project audio or video file, e.g. footage/interview.mp4", required: true },
      output: { type: "string", description: "Optional new file assets/NAME.words.json; default from the media name" },
      diarize: { type: "boolean", description: "Label which speaker says each word" },
      language_code: { type: "string", description: "Optional ISO language code such as en; omit to detect" },
      keyterms: { type: "array", description: "Optional names or terms likely misheard (adds cost)", items: { type: "string", description: "One term, up to 5 words" } },
    },
  },
  {
    name: "align_script",
    description: "Time an exact known script against a project audio or video file (ElevenLabs forced alignment) and save word timings (same format as create_speech) to assets/NAME.words.json. Use when the words are already known; otherwise use transcribe_media. Requires asset tools; may consume credits.",
    params: {
      path: { type: "string", description: "Project audio or video file", required: true },
      text: { type: "string", description: "The exact words spoken, if short; otherwise use text_file" },
      text_file: { type: "string", description: "Project text file holding the exact script" },
      output: { type: "string", description: "Optional new file assets/NAME.words.json" },
    },
  },
];

function mediaSource(project, p) {
  const src = project.resolve(p);
  if (!fs.existsSync(src.abs) || !fs.statSync(src.abs).isFile()) throw new Error(`${src.rel} does not exist. Use list_files to find the recording.`);
  if (!MEDIA_EXTS.includes(extOf(src.rel))) throw new Error(`${src.rel} is not an audio or video file (allowed: ${MEDIA_EXTS.map((e) => "." + e).join(", ")}).`);
  return src;
}

// The words file: the one asked for, or assets/<media name>.words.json, or
// with -2, -3… added when that already exists.
export function wordsTarget(project, src, output) {
  if (output) return assetTarget(project, output, { exts: ["json"] });
  const stem = path.basename(src.rel).replace(/\.[^.]+$/, "").replace(/[^\w.\- ]+/g, "-") || "media";
  for (let i = 1; i < 100; i++) {
    const cand = `assets/${stem}${i > 1 ? `-${i}` : ""}.words.json`;
    try { return assetTarget(project, cand, { exts: ["json"] }); } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  }
  throw new Error("Choose an output name like assets/NAME.words.json.");
}

// Scribe words → [{ text, start, end, speaker? }], words only (no spacing or (laughter)).
export function scribeWords(words, { speakers = false } = {}) {
  return (words || [])
    .filter((w) => (w.type ?? "word") === "word" && Number.isFinite(w.start) && Number.isFinite(w.end) && String(w.text).trim())
    .map((w) => ({ text: String(w.text).trim(), start: round3(w.start), end: round3(w.end), ...(speakers && w.speaker_id ? { speaker: w.speaker_id } : {}) }));
}

async function saveWords(t, audioRel, words) {
  await fsp.mkdir(path.dirname(t.abs), { recursive: true });
  await fsp.writeFile(t.abs, JSON.stringify({ audio: audioRel, words }, null, 1), { flag: "wx" });
}

const preview = (words) => words.slice(0, 6).map((w) => `${w.text}@${w.start}`).join(" ") + (words.length > 6 ? " …" : "");

export function tools(project, ctx) {
  return {
    transcribe_media: {
      step: (a) => `Transcribing ${a.path}${a.diarize ? " (with speakers)" : ""}`,
      run: async ({ path: p, output, diarize = false, language_code, keyterms }) => {
        needWrite(project); needAssets(ctx);
        const started = Date.now();
        const src = mediaSource(project, p);
        const t = wordsTarget(project, src, output);
        const terms = Array.isArray(keyterms) ? keyterms.map((k) => String(k).trim()).filter(Boolean) : [];
        if (terms.length > 100) throw new Error("keyterms: at most 100 terms.");
        if (terms.some((k) => k.length > 50 || k.split(/\s+/).length > 5 || /[<>{}[\]\\]/.test(k))) throw new Error("keyterms: each term must be at most 50 characters and 5 words, without < > { } [ ] \\.");
        const model = ctx.cfg?.stt_model ?? STT_MODEL;

        const up = await uploadable(src.abs, src.rel);
        const work = (async () => {
          try {
            const form = new FormData();
            form.append("model_id", model);
            form.append("file", await filePart(up.file), path.basename(up.file));
            form.append("timestamps_granularity", "word");
            form.append("tag_audio_events", "false");
            form.append("diarize", diarize ? "true" : "false");
            if (language_code) form.append("language_code", String(language_code));
            for (const k of terms) form.append("keyterms", k);
            let j;
            try { j = await api("POST", "/v1/speech-to-text", { key: ctx.key, form, timeoutMs: BACKGROUND_TIMEOUT_MS }); }
            catch (e) { throw explain(e, "Speech to Text"); }
            const chunk = Array.isArray(j.transcripts) ? j.transcripts[0] : j;
            const words = scribeWords(chunk?.words, { speakers: diarize });
            if (!words.length) throw new Error(`No speech was found in ${src.rel}.`);
            await saveWords(t, src.rel, words);
            ctx.changed.add(t.rel); ctx.generated.push(t.rel);
            const speakers = diarize ? [...new Set(words.map((w) => w.speaker).filter(Boolean))] : [];
            const secs = j.audio_duration_secs ?? chunk?.audio_duration_secs;
            recordAsset(project, ctx, {
              file: t.rel, kind: "transcript", source: src.rel, model, diarize: !!diarize,
              language: chunk?.language_code ?? null, audio_seconds: secs ?? null, words: words.length,
              ...(j.transcription_id ? { transcription_id: j.transcription_id } : {}),
            });
            const head = [`Transcribed ${src.rel}`, secs ? `${Math.round(secs * 10) / 10}s` : null, chunk?.language_code ? `language ${chunk.language_code}` : null, speakers.length ? `${speakers.length} speaker${speakers.length > 1 ? "s" : ""} (${speakers.join(", ")})` : null].filter(Boolean).join(", ");
            return `${head}. Word timings (seconds) for ${words.length} words saved to ${t.rel}; read it to time captions or visuals. First words: ${preview(words)}${up.note ? ` Note: ${up.note}` : ""}\nTranscript: ${clip(String(chunk?.text || "").trim(), 1500)}`;
          } finally { await up.cleanup(); }
        })();

        const job = promiseJob({ id: `transcribe-${Date.now().toString(36)}`, kind: "transcription", output: t.rel, promise: work });
        const out = await job.wait(TOOL_BUDGET_MS - 5_000 - (Date.now() - started));
        if (out != null) return out;
        return `Still transcribing ${src.rel} (a long recording). Call media_status with job_id ${job.id} to wait for it; the timings will be saved to ${t.rel}.`;
      },
    },
    align_script: {
      step: (a) => `Timing the script against ${a.path}`,
      run: async ({ path: p, text, text_file, output }) => {
        needWrite(project); needAssets(ctx);
        const src = mediaSource(project, p);
        let script = typeof text === "string" ? text : "";
        if (text_file) script = readText(project.resolve(text_file).abs);
        if (!script.trim()) throw new Error("Give the exact script as text, or as text_file (a project text file).");
        const t = wordsTarget(project, src, output);
        const up = await uploadable(src.abs, src.rel);
        try {
          const form = new FormData();
          form.append("file", await filePart(up.file), path.basename(up.file));
          form.append("text", script);
          let j;
          try { j = await api("POST", "/v1/forced-alignment", { key: ctx.key, form, timeoutMs: TOOL_BUDGET_MS - 10_000 }); }
          catch (e) { throw explain(e, "Speech to Text"); }
          const words = scribeWords(j.words);
          if (!words.length) throw new Error("ElevenLabs returned no word timings. Check that the script matches what is spoken.");
          await saveWords(t, src.rel, words);
          ctx.changed.add(t.rel); ctx.generated.push(t.rel);
          recordAsset(project, ctx, { file: t.rel, kind: "alignment", source: src.rel, ...(text_file ? { text_file } : { text: clip(script, 2000) }), words: words.length, loss: j.loss ?? null });
          const loss = Number.isFinite(j.loss) ? ` Alignment loss ${Math.round(j.loss * 1000) / 1000} (lower is better; high means the script may not match the audio).` : "";
          return `Timed ${words.length} words of the script against ${src.rel}; saved to ${t.rel}. First words: ${preview(words)}${loss}${up.note ? ` Note: ${up.note}` : ""}`;
        } finally { await up.cleanup(); }
      },
    },
  };
}
