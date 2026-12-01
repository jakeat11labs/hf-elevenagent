// Original music from ElevenLabs Music, shaped to the video's sections, plus
// local beat detection (HyperFrames) so cuts can land on the music.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { API, tail } from "../core.mjs";
import { TOOL_BUDGET_MS, assetTarget, needAssets, needWrite, readText, recordAsset, runHyperframes, saveAudio } from "../project.mjs";
import { parseDetailed } from "./_music_multipart.mjs";
import { LIMITS, PLAN_MODELS, buildPlan, musicErrorMessage, musicWords, parseLyricsFile, planFromFile, sectionLine, sectionTimings } from "./_music_plan.mjs";
import { beatFileJson, parseJsonOut, summarizeBeats } from "./_music_beats.mjs";

export const order = 50;

// Measured 1 Dec 2026 with music_v2_5: 10 s of music in about 3 s, 180 s in about
// 11 s, so a 600 s track should take well under a minute. The tool still waits at
// most WAIT_MS; a slower generation keeps running and music_status picks it up,
// so a paid track is never thrown away by the tool time limit.
const WAIT_MS = TOOL_BUDGET_MS - 12_000;
const GENERATION_TIMEOUT_MS = 300_000;
const MAX_SEED = 2_147_483_647;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|flac|mp4|mov|m4v|webm)$/i;

// Generations started by create_music, for music_status. Lives as long as the bridge process.
export const musicJobs = new Map();

const OUTPUT = { type: "string", description: "New filename assets/NAME.mp3", required: true };

export const definitions = [
  {
    name: "create_music",
    description: "Generate original music with the user’s ElevenLabs key (Music 2.5), saved as MP3 under assets/ with its section timings in assets/NAME.sections.json. Simple use: text plus duration_seconds (3–600). To make the music follow the video, pass sections mirroring its scenes; the music changes where they change. Instrumental by default. Requires enabled asset tools; may consume credits. Do not retry failed generations automatically. If generation runs long it returns a job_id: poll music_status.",
    params: {
      text: { type: "string", description: "Overall sound: genre, mood, instruments, tempo (BPM), key. Required unless sections or plan_file are given; with sections it sets the opening tone. Max 2000 characters" },
      duration_seconds: { type: "number", description: "Track length, 3 to 600 seconds. With sections, omit it or make it equal their sum" },
      instrumental: { type: "boolean", description: "Default true for background music; false permits requested vocals. Lyrics imply false" },
      sections: {
        type: "array",
        description: "Up to 30 parts in order, mirroring the video's scenes; their seconds must add up to the composition length",
        items: {
          type: "object",
          description: "One part of the track",
          properties: {
            name: { type: "string", description: "Short unique name, e.g. Intro, Drop, Outro", required: true },
            seconds: { type: "number", description: "3 to 120 seconds", required: true },
            style: { type: "string", description: "Comma-separated directions for this part, e.g. drums drop out, solo piano, softer", required: true },
            lyrics: { type: "string", description: "Optional short sung lines separated by ' / '. Use lyrics_file for long lyrics" },
          },
        },
      },
      lyrics_file: { type: "string", description: "Project-relative text file of lyrics with a [Section name] heading before each section's lines; for lyrics too long for arguments" },
      plan_file: { type: "string", description: "Instead of sections: an assets/NAME.sections.json saved earlier (to regenerate or vary a track) or a JSON file holding an ElevenLabs composition plan {chunks}" },
      seed: { type: "integer", description: "Seed for repeatable results with sections or plan_file; if omitted one is chosen and recorded" },
      output: OUTPUT,
    },
  },
  {
    name: "music_status",
    description: "Wait for a create_music generation that returned a job_id, then report the saved track or the failure.",
    params: {
      job_id: { type: "string", description: "job_id returned by create_music", required: true },
      wait_seconds: { type: "integer", description: "Wait 0 to 90 seconds (default 60)" },
    },
  },
  {
    name: "find_beats",
    description: "Detect tempo, beats, bar starts and sections in a project audio or video file, locally with HyperFrames (no upload, no credits). Saves every beat to beats/<file>.json and returns a compact list, plus each planned section change snapped to the nearest bar for tracks made by create_music.",
    params: { audio: { type: "string", description: "Project audio or video file, e.g. assets/music.mp3", required: true } },
  },
];

// ---------- ElevenLabs ----------
// POST /v1/music/detailed returns multipart/mixed: a JSON part (composition
// plan, song metadata, word timestamps) and the MP3. The song id is a header.
async function composeDetailed(key, body) {
  let res;
  try {
    res = await fetch(`${API}/v1/music/detailed?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": key, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GENERATION_TIMEOUT_MS),
    });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error(`ElevenLabs did not finish the music within ${GENERATION_TIMEOUT_MS / 60_000} minutes. Tell the user; try a shorter track later rather than retrying now.`);
    throw new Error(`Could not reach ElevenLabs for music: ${e?.message || e}. Check the internet connection, then tell the user.`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(musicErrorMessage(res.status, buf.toString("utf8")));
  const ct = res.headers.get("content-type") || "";
  const songId = res.headers.get("song-id") || null;
  if (/^audio\//i.test(ct)) return { json: {}, audio: buf, songId };
  return { ...parseDetailed(buf, ct), songId };
}

function pickSeed(seed) {
  if (seed === undefined || seed === null || seed === "") return Math.floor(Math.random() * MAX_SEED);
  const n = Number(seed);
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEED) throw new Error(`seed must be a whole number from 0 to ${MAX_SEED}.`);
  return n;
}

function readJsonFile(project, rel, label) {
  const f = project.resolve(rel);
  if (!fs.existsSync(f.abs)) throw new Error(`${label} ${rel} does not exist.`);
  try { return { f, json: JSON.parse(readText(f.abs)) }; } catch (e) {
    if (/binary|too large/i.test(e.message)) throw new Error(`${label} ${rel}: ${e.message}`);
    throw new Error(`${label} ${rel} is not valid JSON.`);
  }
}

// Turn create_music arguments into the request body and what to record. Throws on bad input.
export function prepareMusic(project, ctx, args) {
  const { text, duration_seconds, instrumental, sections, lyrics_file, plan_file, seed } = args;
  const model = ctx.cfg?.music_model || "music_v2_5";
  const hasText = typeof text === "string" && text.trim();
  if (text != null && typeof text !== "string") throw new Error("text must be a string.");
  if (hasText && text.length > LIMITS.promptChars) throw new Error(`text must be at most ${LIMITS.promptChars} characters; move per-part detail into sections.`);
  const hasSections = Array.isArray(sections) ? sections.length > 0 : sections != null && sections !== "";
  if (hasSections && plan_file) throw new Error("Pass sections or plan_file, not both.");

  if (!hasSections && !plan_file) {
    // Simple: a text prompt. ElevenLabs picks the sections and returns them.
    if (!hasText) throw new Error("text is required: describe genre, mood, instruments and tempo. Or pass sections.");
    if (lyrics_file) throw new Error("lyrics_file needs sections whose names match its [Section name] headings.");
    if (seed != null && seed !== "") throw new Error("seed only works with sections or plan_file; ElevenLabs cannot seed a plain text prompt. To reproduce a prompt-made track, pass plan_file: assets/NAME.sections.json with a seed.");
    const d = Number(duration_seconds);
    if (!(d >= LIMITS.minSeconds && d <= LIMITS.maxSeconds)) throw new Error(`duration_seconds must be ${LIMITS.minSeconds}–${LIMITS.maxSeconds}; match the composition length.`);
    const inst = instrumental !== false;
    return {
      mode: "prompt", model, seconds: d, instrumental: inst, seed: null, sentPlan: null, extra: {},
      body: { prompt: text, music_length_ms: Math.round(d * 1000), model_id: model, force_instrumental: inst, ...(inst ? {} : { with_timestamps: true }) },
    };
  }

  if (!PLAN_MODELS.has(model)) throw new Error(`Sections need music_v2 or music_v2_5, but music_model is ${model}. The user can switch by setting music_model to music_v2_5 in ~/.hf-elevenagent/config.json.`);
  const s = pickSeed(seed);
  let built, extra = {};
  if (plan_file) {
    if (hasText) throw new Error("text is not used with plan_file; edit the plan file's styles instead, or pass sections.");
    const { f, json } = readJsonFile(project, plan_file, "plan_file");
    built = planFromFile(json);
    if (instrumental === true && built.hasLyrics) throw new Error("The plan has lyrics but instrumental is true. Set instrumental=false, or remove the lyric lines from the plan file.");
    if (duration_seconds != null && duration_seconds !== "" && Math.abs(Number(duration_seconds) - built.totalSeconds) > 0.5) throw new Error(`duration_seconds is ${duration_seconds} but plan_file adds up to ${built.totalSeconds} seconds. Omit duration_seconds or edit the plan.`);
    built.instrumental = instrumental === undefined || instrumental === null ? !built.hasLyrics : instrumental !== false;
    extra.plan_file = f.rel;
  } else {
    let list = sections;
    if (typeof list === "string") { try { list = JSON.parse(list); } catch { throw new Error("sections must be a list of { name, seconds, style }."); } }
    let lyricsByName = null;
    if (lyrics_file) {
      const f = project.resolve(lyrics_file);
      if (!fs.existsSync(f.abs)) throw new Error(`lyrics_file ${lyrics_file} does not exist. Write it first (a [Section name] heading, then that section's lines), then call create_music.`);
      lyricsByName = parseLyricsFile(readText(f.abs));
      extra.lyrics_file = f.rel;
    }
    built = buildPlan({ sections: list, text: hasText ? text : null, lyricsByName, instrumental, durationSeconds: duration_seconds });
  }
  return {
    mode: plan_file ? "plan_file" : "sections", model, seconds: built.totalSeconds, instrumental: built.instrumental, seed: s, sentPlan: built.plan, extra,
    body: { composition_plan: built.plan, model_id: model, seed: s, ...(built.hasLyrics || !built.instrumental ? { with_timestamps: true } : {}) },
  };
}

// Save the audio, its sections file and word timings; record the ledger entry. Returns the agent-facing summary.
async function saveMusic(project, ctx, t, prep, text, result) {
  const { json, audio, songId } = result;
  const saved = await saveAudio(t, audio);
  ctx.changed.add(t.rel); ctx.generated.push(t.rel);
  const plan = Array.isArray(json?.composition_plan?.chunks) ? json.composition_plan : prep.sentPlan;
  const sections = sectionTimings(plan);
  const meta = json?.song_metadata || {};
  let sectionsFile = null;
  if (sections.length) {
    const st = project.resolve(t.rel.replace(/\.mp3$/i, ".sections.json"), { write: true });
    await fsp.writeFile(st.abs, JSON.stringify({
      audio: t.rel, model: prep.model, mode: prep.mode, seed: prep.seed, song_id: songId,
      requested_seconds: prep.seconds, measured_seconds: saved.seconds, instrumental: prep.instrumental,
      ...(meta.title ? { title: meta.title } : {}), sections, plan,
    }, null, 1) + "\n");
    ctx.changed.add(st.rel);
    sectionsFile = st.rel;
  }
  const words = musicWords(json?.words_timestamps);
  let wordsFile = null;
  if (words.length) {
    const wt = project.resolve(t.rel.replace(/\.mp3$/i, ".words.json"), { write: true });
    await fsp.writeFile(wt.abs, JSON.stringify({ audio: t.rel, words }, null, 1));
    ctx.changed.add(wt.rel);
    wordsFile = wt.rel;
  }
  recordAsset(project, ctx, {
    file: t.rel, kind: "music", prompt: text ?? null, model: prep.model, duration_seconds: prep.seconds, instrumental: prep.instrumental,
    measured_seconds: saved.seconds, mode: prep.mode, seed: prep.seed, song_id: songId, ...prep.extra,
    ...(sectionsFile ? { sections_file: sectionsFile } : {}), ...(wordsFile ? { words_file: wordsFile } : {}),
    composition_plan: plan,
  });
  const out = [saved.text + (meta.title ? ` Title: "${meta.title}".` : "")];
  if (saved.seconds && Math.abs(saved.seconds - prep.seconds) > 1) out.push(`Note: requested ${prep.seconds}s but the file is ${saved.seconds}s.`);
  if (sections.length) out.push(`Sections (seconds): ${sectionLine(sections)}. Saved with their styles to ${sectionsFile}. The audible change can land up to a bar after each time: run find_beats on ${t.rel} to snap cuts to bar starts.`);
  out.push(prep.seed != null
    ? `Seed ${prep.seed} recorded in assets/assets.json; plan_file: ${sectionsFile || "the sections file"} with this seed regenerates a close match.`
    : `A text prompt cannot be seeded; to regenerate close to this track, call create_music with plan_file: ${sectionsFile || "its sections file"} (optionally with a seed).`);
  if (wordsFile) {
    const preview = words.slice(0, 6).map((w) => `${w.text}@${w.start}`).join(" ");
    out.push(`Sung word timings for ${words.length} words saved to ${wordsFile}; use them for lyric captions. First words: ${preview}${words.length > 6 ? " …" : ""}`);
  }
  return out.join(" ");
}

function jobLine(job) {
  return `Still generating ${job.output} (${job.seconds}s of music, ${Math.round((Date.now() - job.started) / 1000)}s so far). It continues in the background. Call music_status with job_id "${job.id}" to wait for it; do not start another generation for the same music.`;
}

// Wait up to ms for a job; resolve with the summary, throw its error, or return the still-running note.
async function settle(job, ms) {
  if (job.status === "running") {
    let timer;
    await Promise.race([job.done, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }
  if (job.status === "succeeded") return job.summary;
  if (job.status === "failed") throw new Error(job.error);
  return jobLine(job);
}

export function tools(project, ctx) {
  return {
    create_music: {
      step: (a) => {
        const n = Array.isArray(a.sections) ? a.sections.length : 0;
        const secs = n ? a.sections.reduce((s, x) => s + (Number(x?.seconds) || 0), 0) : a.duration_seconds;
        return `Generating music (${secs ? `${Math.round(secs * 10) / 10}s` : "from plan"}${n ? `, ${n} sections` : ""}) → ${a.output}`;
      },
      run: async (args) => {
        needWrite(project); needAssets(ctx);
        const t = assetTarget(project, args.output);
        for (const j of musicJobs.values()) if (j.status === "running" && j.abs === t.abs) throw new Error(`${t.rel} is already being generated (job_id "${j.id}"); call music_status instead.`);
        const prep = prepareMusic(project, ctx, args);
        const job = { id: `music-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, output: t.rel, abs: t.abs, seconds: prep.seconds, status: "running", started: Date.now(), summary: null, error: null };
        job.done = (async () => {
          try {
            const result = await composeDetailed(ctx.key, prep.body);
            job.summary = await saveMusic(project, ctx, t, prep, typeof args.text === "string" && args.text.trim() ? args.text : null, result);
            job.status = "succeeded";
          } catch (e) {
            job.error = e?.message || String(e);
            job.status = "failed";
          }
        })();
        musicJobs.set(job.id, job);
        const wait = Number(ctx.cfg?.music_wait_seconds) > 0 ? Number(ctx.cfg.music_wait_seconds) * 1000 : WAIT_MS;
        return settle(job, Math.min(wait, WAIT_MS));
      },
    },
    music_status: {
      step: null, // polled; stay quiet
      run: async ({ job_id, wait_seconds = 60 }) => {
        const job = musicJobs.get(job_id);
        if (!job) throw new Error(`No music job ${job_id} in this request. If create_music already returned "Saved …", the track is done.`);
        const w = Math.min(90, Math.max(0, Number(wait_seconds) || 0));
        return settle(job, w * 1000);
      },
    },
    find_beats: {
      step: (a) => `Finding beats in ${a.audio}`,
      run: async ({ audio }) => {
        needWrite(project);
        const a = project.resolve(audio);
        if (!AUDIO_EXT.test(a.rel)) throw new Error("audio must be an audio or video file in the project, such as assets/music.mp3.");
        if (!fs.existsSync(a.abs)) throw new Error(`${a.rel} does not exist. Generate it first or check the path.`);
        const budget = { timeoutMs: TOOL_BUDGET_MS - 15_000 };
        // `beats` is HyperFrames' beat detector; `audio --quality local` adds bar
        // starts and sections on this machine. Never --quality best: it uploads to
        // HeyGen's services and may bill the user.
        const b = await runHyperframes(["beats", a.rel, "--json"], project.root, budget);
        if (b.code === 127) throw new Error("npx is not available, so HyperFrames cannot analyse audio. The user needs Node.js installed.");
        const x = await runHyperframes(["audio", a.rel, "--only", "beats,bpm,downbeats,sections,envelope", "--hop-ms", "250", "--quality", "local", "--json"], project.root, budget);
        const beats = b.code === 0 ? parseJsonOut(b.text) : null;
        const item = x.code === 0 ? parseJsonOut(x.text)?.items?.[0] || null : null;
        const times = beats?.beatTimes || item?.beats?.times || [];
        if (!beats && !item) throw new Error(`HyperFrames could not analyse ${a.rel} (exit ${b.code}): ${tail(b.text.trim(), 600)}`);
        // The full list goes where HyperFrames keeps beat files. Keep a newer file
        // HyperFrames wrote itself: it also has beat strengths.
        const beatRel = `beats/${a.rel}.json`;
        const bf = project.resolve(beatRel, { write: true });
        let keep = false;
        try { keep = fs.statSync(bf.abs).mtimeMs >= fs.statSync(a.abs).mtimeMs; } catch {}
        if (times.length && !keep) {
          await fsp.mkdir(path.dirname(bf.abs), { recursive: true });
          await fsp.writeFile(bf.abs, beatFileJson(a.rel, times));
          ctx.changed.add(bf.rel);
        }
        let planned = null;
        try {
          const sj = JSON.parse(fs.readFileSync(project.resolve(a.rel.replace(/\.[^./]+$/, ".sections.json")).abs, "utf8"));
          if (Array.isArray(sj.sections)) planned = sj.sections;
        } catch {}
        return summarizeBeats({ audioRel: a.rel, beats, audio: item, planned, beatFile: bf.rel });
      },
    },
  };
}
