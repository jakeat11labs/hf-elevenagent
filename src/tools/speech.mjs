// Voiceover from ElevenLabs: finding voices (the user's own and the shared Voice
// Library), single narration clips, one clip per scene as a background job,
// multi-speaker dialogue, and per-project pronunciation rules. Every clip comes
// with a .words.json of per-word timings and an entry in assets/assets.json.
//
// Facts checked against the live API on 2026-12-01 (see _speech_lib.mjs too):
// - eleven_v4 honours stability (changes timing) and similarity; it ignores
//   speed and style, so neither is offered. Pace comes from audio tags and
//   punctuation instead.
// - Pronunciation dictionaries (alias and IPA rules) apply on eleven_v4 for both
//   text to speech and text to dialogue; alignment keeps the original words.
// - Library voices work by ID without adding them first. The first use saves the
//   voice to the user's My Voices as a library copy; it took no voice slot.
// - Request stitching (previous_request_ids) accepts made-up IDs silently, so
//   scene continuity uses previous_text / next_text, which v4 accepts.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { api } from "../core.mjs";
import { TOOL_BUDGET_MS, ASSET_LEDGER, assetTarget, needAssets, needWrite, readText, recordAsset, saveAudio } from "../project.mjs";
import {
  DIALOGUE_MODELS, IPA_VERIFIED_MODELS, TAG_MODELS, chunkLines, cleanScript, clip, dialogueTimeline, estimateSeconds,
  hasTags, joinMp3, modelMaxChars, mp3Frames, parseDialogue, parseScenes, slug, wordsFromAlignment,
} from "./_speech_lib.mjs";

export const order = 30;

export const SPEECH_MAX = 3_000; // one create_speech call; ~45s of generation at worst
export const DIALOGUE_MAX = 6_000; // one create_dialogue call, in parts of ≤1,900
export const SCENE_MAX = 20_000; // one scene in create_narration
export const PRONUNCIATION_FILE = "assets/pronunciation.json";
const NARRATION_WAIT_MS = 75_000;
const STATUS_WAIT_MS = 25_000;
const LEDGER_TEXT_MAX = 6_000;

const OUTPUT = { type: "string", description: "New file assets/NAME.mp3", required: true };
const DELIVERY = {
  stability: { type: "number", description: "0 to 1. Lower is more expressive and varied, higher is steadier. Omit for the voice's own setting" },
  similarity: { type: "number", description: "0 to 1. How closely to hold to the original voice. Omit for the voice's own setting" },
  language: { type: "string", description: "ISO 639-1 language code such as en or de, to force the language" },
  seed: { type: "integer", description: "0 to 4294967295. Reuse a recorded seed to repeat a take. Omit for a new random seed" },
};
const SAME_AS = { type: "string", description: "A clip from assets/assets.json (such as assets/vo/intro.mp3) whose voice, model, settings and seed to reuse" };

export const definitions = [
  {
    name: "list_voices",
    description: "Find ElevenLabs voices. Searches the user's own voices, or the shared Voice Library with library=true. Shows each voice's traits and description, and which voices this project already used. Requires enabled asset tools.",
    params: {
      search: { type: "string", description: "Words to match in name, description or labels" },
      library: { type: "boolean", description: "Search the shared Voice Library instead of the user's own voices" },
      gender: { type: "string", description: "Voice gender", enum: ["female", "male", "neutral"] },
      age: { type: "string", description: "Voice age", enum: ["young", "middle_aged", "old"] },
      accent: { type: "string", description: "Accent such as american, british, australian, indian" },
      language: { type: "string", description: "ISO 639-1 language code such as en" },
      use_case: { type: "string", description: "One of narrative_story, informative_educational, advertisement, conversational, characters_animation, social_media, entertainment_tv" },
    },
  },
  {
    name: "create_speech",
    description: "Generate one narration clip in one voice, with per-word timings. Give the script as text, or as script_file for anything long (draft it first). Up to 3,000 characters; for longer scripts or one clip per scene use create_narration. Audio tags such as [excited] direct delivery. Applies the project's pronunciation rules. Saves the MP3 and a .words.json under assets/ and records both in assets/assets.json. May consume credits; do not retry automatically after a failure.",
    params: {
      text: { type: "string", description: "Exact script, for short narration" },
      script_file: { type: "string", description: "Project text file holding the script; lines starting with # are not spoken" },
      voice_id: { type: "string", description: "Voice ID from list_voices or assets/assets.json" },
      output: OUTPUT,
      same_as: SAME_AS,
      ...DELIVERY,
    },
  },
  {
    name: "create_narration",
    description: "Narrate a script as one clip per scene in the same voice, settings and seed, each with its own .words.json. Scenes come from script_file, where each '## name' heading starts a scene, or from the scenes array. Saves <output_dir>/<scene>.mp3. Runs in the background: returns the results if they finish within about a minute, otherwise a job ID for narration_status. May consume credits; do not retry automatically after a failure.",
    params: {
      output_dir: { type: "string", description: "New folder under assets/, such as assets/vo", required: true },
      script_file: { type: "string", description: "Project text file with '## scene-name' headings" },
      scenes: {
        type: "array",
        description: "Short scripts given inline instead of script_file",
        items: {
          type: "object",
          description: "One scene",
          properties: {
            name: { type: "string", description: "Scene name, used as the file name", required: true },
            text: { type: "string", description: "Exact script for this scene", required: true },
          },
        },
      },
      only: { type: "array", description: "Narrate only these scene names from script_file", items: { type: "string", description: "Scene name" } },
      voice_id: { type: "string", description: "Voice ID from list_voices or assets/assets.json" },
      same_as: SAME_AS,
      ...DELIVERY,
    },
  },
  {
    name: "narration_status",
    description: "Wait up to 25 seconds for a create_narration job and report each clip: finished with its length and words file, still running, or failed with the reason.",
    params: { job_id: { type: "string", description: "Job ID from create_narration; omit for the latest job" } },
  },
  {
    name: "create_dialogue",
    description: "Generate a conversation between 2 to 10 voices as one MP3, with word timings that name the speaker and a timeline of who speaks when. Lines come from the lines array or script_file ('Name: what they say' per line). Up to 6,000 characters. Audio tags work in each line. Applies the project's pronunciation rules. May consume credits; do not retry automatically after a failure.",
    params: {
      speakers: {
        type: "array",
        description: "Every speaker name used in the lines, with its voice",
        items: {
          type: "object",
          description: "One speaker",
          properties: {
            name: { type: "string", description: "Speaker name as written in the lines", required: true },
            voice_id: { type: "string", description: "Voice ID for this speaker", required: true },
          },
        },
      },
      lines: {
        type: "array",
        description: "The conversation in order, for short dialogue",
        items: {
          type: "object",
          description: "One line",
          properties: {
            speaker: { type: "string", description: "Speaker name", required: true },
            text: { type: "string", description: "What they say", required: true },
          },
        },
      },
      script_file: { type: "string", description: "Project text file with one 'Name: line' per line" },
      output: OUTPUT,
      same_as: { type: "string", description: "A dialogue from assets/assets.json whose cast, settings and seed to reuse" },
      ...DELIVERY,
    },
  },
  {
    name: "set_pronunciation",
    description: "Make every later clip in this project say a word a set way, such as a brand name. Each rule gives the word as written and either say_as (a respelling) or ipa. Rules are saved in assets/pronunciation.json and an ElevenLabs pronunciation dictionary. Existing clips do not change until regenerated. Call with no arguments to list the rules.",
    params: {
      rules: {
        type: "array",
        description: "Rules to add or replace",
        items: {
          type: "object",
          description: "One word",
          properties: {
            word: { type: "string", description: "The word exactly as written in scripts (case-sensitive)", required: true },
            say_as: { type: "string", description: "Respelling to say instead, such as 'hey jen'" },
            ipa: { type: "string", description: "IPA transcription, such as ˈkjuːbərˌnɛtiːz" },
          },
        },
      },
      remove: { type: "array", description: "Words whose rules to delete", items: { type: "string", description: "Word" } },
    },
  },
];

// ---------- background narration jobs, shared across one bridge process ----------
export const narrationJobs = new Map();
let jobCounter = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isNum01 = (v) => typeof v === "number" && v >= 0 && v <= 1;
const secs = (n) => (n == null ? "?" : `${Math.round(n * 10) / 10}s`);

// The asset ledger as an array; never throws.
function readLedger(project) {
  try { const j = JSON.parse(fs.readFileSync(path.join(project.root, ASSET_LEDGER), "utf8")); return Array.isArray(j) ? j : []; } catch { return []; }
}
function ledgerEntry(project, file, kinds) {
  const list = readLedger(project).filter((e) => e?.file === file);
  const e = list[list.length - 1];
  if (!e) throw new Error(`${file} is not in ${ASSET_LEDGER}. Read that file to find a clip made earlier.`);
  if (kinds && !kinds.includes(e.kind)) throw new Error(`${file} is a ${e.kind}, not a ${kinds.join(" or ")}.`);
  return e;
}

// Pronunciation rules for this project; { dictionary_id, version_id, rules }.
export function readPronunciation(project) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(project.root, PRONUNCIATION_FILE), "utf8"));
    return { dictionary_id: j.dictionary_id || null, version_id: j.version_id || null, rules: Array.isArray(j.rules) ? j.rules : [] };
  } catch { return { dictionary_id: null, version_id: null, rules: [] }; }
}
function locators(pron) {
  return pron.rules.length && pron.dictionary_id ? [{ pronunciation_dictionary_id: pron.dictionary_id, ...(pron.version_id ? { version_id: pron.version_id } : {}) }] : undefined;
}
const toApiRule = (r) => (r.ipa
  ? { string_to_replace: r.word, type: "phoneme", phoneme: r.ipa, alphabet: "ipa" }
  : { string_to_replace: r.word, type: "alias", alias: r.say_as });
const describeRule = (r) => `${r.word} → ${r.ipa ? `/${r.ipa}/` : r.say_as}`;

// Turn ElevenLabs errors into something the agent can act on.
function explain(e, what) {
  const m = String(e?.message || e);
  if (/voice_id .* not found|voice .* not found/i.test(m)) return new Error(`${m} Pick a voice ID from list_voices.`);
  if (/pronunciation dictionar/i.test(m)) return new Error(`${m} The project's pronunciation dictionary is missing: call set_pronunciation with the rules in ${PRONUNCIATION_FILE} to recreate it.`);
  if (e?.name === "TimeoutError" || /aborted|timeout/i.test(m)) return new Error(`${what} took too long and was stopped. Use create_narration, which runs in the background, or shorten the script.`);
  if (e?.status === 401) return new Error(`${m} The ElevenLabs key was refused; the user can run: hf-elevenagent setup`);
  return e instanceof Error ? e : new Error(m);
}

export function tools(project, ctx) {
  const cfg = () => ctx.cfg || {};
  const ttsModel = () => cfg().tts_model || "eleven_v4";

  // Script text from text= or script_file= (a drafted but unsaved file counts).
  async function scriptFrom({ text, script_file }, { clean = true } = {}) {
    if (text != null && script_file) throw new Error("Give text or script_file, not both.");
    if (typeof text === "string") {
      const t = clean ? cleanScript(text) : text.trim();
      if (!t) throw new Error("text is empty.");
      return { text: t, raw: text };
    }
    if (!script_file) return null;
    const f = project.resolve(script_file);
    // A script the agent drafted in its reply (```text file=...) counts even if it
    // has not called write_file yet; it is saved so the file matches the audio.
    const drafts = ctx.drafts;
    let raw = null;
    if (drafts?.blocks?.has(f.rel) && !drafts.saved?.has(f.rel)) raw = drafts.blocks.get(f.rel);
    else if (fs.existsSync(f.abs)) return finish(readText(f.abs), f.rel, clean, script_file);
    else if (drafts?.wait) raw = await drafts.wait(f.rel, 10_000); // the reply text may land just after the call
    if (raw != null) {
      needWrite(project);
      const w = project.resolve(f.rel, { write: true });
      await fsp.mkdir(path.dirname(w.abs), { recursive: true });
      await fsp.writeFile(w.abs, raw);
      drafts.saved?.add(f.rel); ctx.changed?.add(f.rel);
    }
    if (raw == null) throw new Error(`${script_file} does not exist. Draft it in your reply as a \`\`\`text file=${f.rel} block, then call this tool again.`);
    return finish(raw, f.rel, clean, script_file);
  }
  function finish(raw, rel, clean, name) {
    const t = clean ? cleanScript(raw) : raw;
    if (!t.trim()) throw new Error(`${name} has no spoken text (lines starting with # are skipped).`);
    return { text: t, raw, file: rel };
  }

  // Voice, model and delivery for a request: explicit arguments win over same_as.
  function delivery(args, kinds) {
    const base = args.same_as ? ledgerEntry(project, args.same_as, kinds) : {};
    const s = base.settings || {};
    const out = {
      voice_id: args.voice_id || base.voice_id || null,
      model: base.model || null,
      stability: args.stability ?? s.stability,
      similarity: args.similarity ?? s.similarity,
      language: args.language || base.language || null,
      seed: args.seed ?? base.seed ?? Math.floor(Math.random() * 4_294_967_295),
      base,
    };
    for (const k of ["stability", "similarity"]) if (out[k] != null && !isNum01(out[k])) throw new Error(`${k} must be a number from 0 to 1.`);
    if (!Number.isInteger(out.seed) || out.seed < 0 || out.seed > 4_294_967_295) throw new Error("seed must be a whole number from 0 to 4294967295.");
    if (out.language != null && !/^[a-z]{2,3}$/i.test(out.language)) throw new Error("language must be an ISO 639-1 code such as en.");
    return out;
  }
  const voiceSettings = (d) => {
    const v = {};
    if (d.stability != null) v.stability = d.stability;
    if (d.similarity != null) v.similarity_boost = d.similarity;
    return Object.keys(v).length ? v : undefined;
  };
  const settingsRecord = (d) => {
    const s = {};
    if (d.stability != null) s.stability = d.stability;
    if (d.similarity != null) s.similarity = d.similarity;
    return s;
  };
  function checkText(text, model, max, what, hint = "") {
    if (text.length > max) throw new Error(`${what} is ${text.length} characters; the limit is ${max}.${hint}`);
    if (hasTags(text) && !TAG_MODELS.has(model)) throw new Error(`Audio tags like [excited] only work with Eleven v4 or v3; this project's model is ${model}, which would read them aloud. Remove the tags.`);
  }
  function pronNote(pron, model) {
    if (!pron.rules.length) return "";
    const ipa = pron.rules.some((r) => r.ipa) && !IPA_VERIFIED_MODELS.has(model);
    return ` Applied ${pron.rules.length} pronunciation rule${pron.rules.length > 1 ? "s" : ""}.${ipa ? ` IPA rules are only verified on eleven_v4; listen for them with ${model}.` : ""}`;
  }
  const textRecord = (t, file) => ({
    ...(t.length <= LEDGER_TEXT_MAX ? { text: t } : { text_chars: t.length, text_start: clip(t, 200) }),
    ...(file ? { script_file: file } : {}),
  });
  const names = new Map();
  async function voiceName(id) {
    if (!names.has(id)) {
      try { const v = await api("GET", `/v1/voices/${encodeURIComponent(id)}`, { key: ctx.key, timeoutMs: 3_000 }); names.set(id, v?.name || null); } catch { return null; }
    }
    return names.get(id);
  }
  // Length from ffprobe, or from the MP3 frames when ffprobe is missing.
  const lengthOf = (saved, buf) => saved.seconds ?? (Math.round(mp3Frames(buf).seconds * 100) / 100 || null);
  async function writeWords(target, payload) {
    const wt = project.resolve(target.rel.replace(/\.mp3$/i, ".words.json"), { write: true });
    await fsp.writeFile(wt.abs, JSON.stringify({ audio: target.rel, ...payload }, null, 1));
    ctx.changed.add(wt.rel);
    return wt.rel;
  }

  // One text-to-speech request saved as target. Returns what the ledger and the
  // agent need. Throws with an actionable message.
  async function speak(target, text, d, model, { previous_text, next_text, timeoutMs, extraRecord = {} } = {}) {
    const pron = readPronunciation(project);
    const body = {
      text, model_id: model, seed: d.seed,
      ...(voiceSettings(d) ? { voice_settings: voiceSettings(d) } : {}),
      ...(d.language ? { language_code: d.language } : {}),
      ...(previous_text ? { previous_text } : {}),
      ...(next_text ? { next_text } : {}),
      ...(locators(pron) ? { pronunciation_dictionary_locators: locators(pron) } : {}),
    };
    let j;
    try {
      j = await api("POST", `/v1/text-to-speech/${encodeURIComponent(d.voice_id)}/with-timestamps?output_format=mp3_44100_128`, { key: ctx.key, body, timeoutMs });
    } catch (e) { throw explain(e, "Speech generation"); }
    const buf = Buffer.from(j.audio_base64 || "", "base64");
    if (!buf.length) throw new Error("ElevenLabs returned no audio.");
    ctx.changed.add(target.rel); ctx.generated.push(target.rel);
    const saved = await saveAudio(target, buf);
    saved.seconds = lengthOf(saved, buf);
    const words = wordsFromAlignment(j.alignment || j.normalized_alignment);
    const wordsFile = words.length ? await writeWords(target, { words, ...(saved.seconds ? { duration: saved.seconds } : {}) }) : null;
    const name = await voiceName(d.voice_id);
    recordAsset(project, ctx, {
      file: target.rel, kind: "speech", ...extraRecord, ...textRecord(text, extraRecord.script_file),
      voice_id: d.voice_id, ...(name ? { voice_name: name } : {}), model, settings: settingsRecord(d), seed: d.seed,
      ...(d.language ? { language: d.language } : {}),
      ...(previous_text ? { previous_text } : {}), ...(next_text ? { next_text } : {}),
      ...(pron.rules.length && pron.dictionary_id ? { pronunciation: { dictionary_id: pron.dictionary_id, version_id: pron.version_id, rules: pron.rules.length } } : {}),
      measured_seconds: saved.seconds, ...(wordsFile ? { words_file: wordsFile } : {}),
    });
    return { saved, words, wordsFile, name, pron };
  }

  // ---------- narration jobs ----------
  function jobReport(job) {
    const done = job.clips.filter((c) => c.status === "done");
    const failed = job.clips.filter((c) => c.status === "failed");
    const running = job.clips.filter((c) => c.status !== "done" && c.status !== "failed");
    const head = running.length
      ? `Narration ${job.id}: ${done.length} of ${job.clips.length} clips done${failed.length ? `, ${failed.length} failed` : ""}; still working. Call narration_status with job_id "${job.id}".`
      : `Narration ${job.id} finished: ${done.length} of ${job.clips.length} clips${failed.length ? `, ${failed.length} failed (not retried)` : ""}. Voice ${job.voiceName ? `${job.voiceName} (${job.voice_id})` : job.voice_id}, ${job.model}, seed ${job.seed}.`;
    let t = 0;
    const lines = job.clips.map((c) => {
      if (c.status === "done") {
        const at = `${secs(t)}–${secs(t + (c.seconds || 0))}`; t += c.seconds || 0;
        return `- ${c.name}: ${c.output} (${secs(c.seconds)}; back to back ${at}${c.wordsFile ? `; ${c.words} word${c.words === 1 ? "" : "s"} in ${c.wordsFile}` : ""})`;
      }
      if (c.status === "failed") return `- ${c.name}: failed: ${c.error}`;
      return `- ${c.name}: ${c.status} (${c.chars} characters)`;
    });
    const tail = running.length ? "" : (done.length ? "\nRead a .words.json to time captions and visuals to the words." : "");
    return `${head}\n${lines.join("\n")}${tail}`;
  }

  function runJob(job, d, model) {
    const queue = [...job.clips];
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        c.status = "generating";
        try {
          const r = await speak(c.target, c.text, d, model, {
            previous_text: c.previous_text, next_text: c.next_text,
            timeoutMs: Math.min(15 * 60_000, 30_000 + estimateSeconds(c.text.length) * 2_000),
            extraRecord: { scene: c.name, narration: job.output_dir, ...(job.script_file ? { script_file: job.script_file } : {}) },
          });
          Object.assign(c, { status: "done", seconds: r.saved.seconds, wordsFile: r.wordsFile, words: r.words.length });
          job.voiceName ||= r.name;
        } catch (e) { c.status = "failed"; c.error = clip(e.message, 300); }
      }
    };
    const n = Math.max(1, Math.min(job.clips.length, Number(cfg().speech_concurrency) || 3));
    job.done = Promise.all(Array.from({ length: n }, worker)).then(() => { job.finished = true; });
  }

  async function waitJob(job, ms) {
    const until = Date.now() + ms;
    const progress = () => job.clips.filter((c) => c.status === "done" || c.status === "failed").length;
    const start = progress();
    while (!job.finished && Date.now() < until) {
      await sleep(250);
      if (ms <= STATUS_WAIT_MS && progress() > start && Date.now() > until - ms + 3_000) break; // report progress promptly
    }
  }

  return {
    list_voices: {
      step: (a) => `Looking up voices${a.library ? " in the Voice Library" : ""}${[a.search, a.gender, a.age, a.accent, a.use_case].filter(Boolean).length ? `: ${[a.search, a.gender, a.age, a.accent, a.use_case].filter(Boolean).join(", ")}` : ""}`,
      run: async ({ search, library, gender, age, accent, language, use_case }) => {
        needAssets(ctx);
        const used = new Map();
        for (const e of readLedger(project)) {
          for (const v of e?.kind === "dialogue" ? (e.speakers || []) : [{ voice_id: e?.voice_id, name: e?.voice_name }]) {
            if (!v?.voice_id) continue;
            const u = used.get(v.voice_id) || { name: v.name || e.voice_name, files: [] };
            u.files.push(e.file); used.set(v.voice_id, u);
          }
        }
        const usedNote = (id) => { const u = used.get(id); return u ? ` | used in this project: ${u.files.slice(-2).join(", ")}${u.files.length > 2 ? ` and ${u.files.length - 2} more` : ""}` : ""; };
        const q = new URLSearchParams();
        if (search) q.set("search", search);
        if (gender) q.set("gender", gender);
        if (age) q.set("age", age);
        if (accent) q.set("accent", accent);
        if (language) q.set("language", language);
        if (use_case) q.append("use_cases", use_case);
        let rows;
        if (library) {
          q.set("page_size", "15"); q.set("include_custom_rates", "false");
          const j = await api("GET", `/v1/shared-voices?${q}`, { key: ctx.key });
          rows = (j.voices || []).map((v) => {
            const traits = [v.gender, v.age, v.accent, v.language].filter(Boolean).join(", ");
            const use = [v.use_case, v.descriptive].filter(Boolean).join(", ");
            const notes = [
              v.rate && v.rate !== 1 ? `costs ${v.rate}x credits` : "",
              v.live_moderation_enabled ? "live moderated" : "",
              v.notice_period ? `notice period ${v.notice_period} days` : "",
              v.is_added_by_user ? "already in My Voices" : "",
            ].filter(Boolean).join("; ");
            return `${v.voice_id} | ${v.name} | ${traits}${use ? ` | ${use}` : ""}${v.description ? ` | ${clip(v.description.replace(/\s+/g, " "), 180)}` : ""}${notes ? ` | ${notes}` : ""}${usedNote(v.voice_id)}`;
          });
          if (rows.length) rows.push("Library voices work directly by ID. The first use saves the voice to the user's My Voices; it does not take a custom voice slot. Free plans cannot use library voices through the API.");
        } else {
          q.set("page_size", "20");
          const j = await api("GET", `/v2/voices?${q}`, { key: ctx.key });
          rows = (j.voices || []).map((v) => {
            const l = v.labels || {};
            const traits = [l.gender, l.age, l.accent, l.language].filter(Boolean).join(", ");
            const use = [l.use_case, l.descriptive || l.description].filter(Boolean).join(", ");
            return `${v.voice_id} | ${v.name}${v.category ? ` (${v.category})` : ""}${traits ? ` | ${traits}` : ""}${use ? ` | ${use}` : ""}${v.description ? ` | ${clip(v.description.replace(/\s+/g, " "), 140)}` : ""}${usedNote(v.voice_id)}`;
          });
        }
        const shown = new Set(rows.map((r) => r.split(" | ")[0]));
        const elsewhere = [...used].filter(([id]) => !shown.has(id)).map(([id, u]) => `${id} | ${u.name || "voice"}${usedNote(id)}`);
        const out = rows.length ? rows : [`No voices matched${library ? " in the Voice Library" : " in the user's voices; try library=true"}.`];
        if (elsewhere.length) out.push("Voices this project already used:", ...elsewhere);
        return out.join("\n");
      },
    },

    create_speech: {
      step: (a) => `Generating narration → ${a.output}`,
      run: async (args) => {
        needWrite(project); needAssets(ctx);
        const d = delivery(args, ["speech"]);
        if (!d.voice_id) throw new Error("voice_id is required (from list_voices or assets/assets.json), or give same_as.");
        const model = d.model || ttsModel();
        let s = await scriptFrom(args);
        if (!s && args.same_as) {
          if (d.base.text) s = { text: d.base.text };
          else if (d.base.script_file) s = await scriptFrom({ script_file: d.base.script_file });
        }
        if (!s) throw new Error("Give the script as text or script_file.");
        checkText(s.text, model, Math.min(SPEECH_MAX, modelMaxChars(model)), "The script", " Use create_narration for long scripts: it runs in the background and can split the script into scenes.");
        const t = assetTarget(project, args.output);
        const r = await speak(t, s.text, d, model, {
          previous_text: args.same_as && !args.text && !args.script_file ? d.base.previous_text : undefined,
          next_text: args.same_as && !args.text && !args.script_file ? d.base.next_text : undefined,
          timeoutMs: TOOL_BUDGET_MS - 15_000,
          extraRecord: s.file ? { script_file: s.file } : {},
        });
        const voice = r.name ? `${r.name} (${d.voice_id})` : d.voice_id;
        let msg = `${r.saved.text} Voice ${voice}, ${model}, seed ${d.seed}.${pronNote(r.pron, model)}`;
        if (r.wordsFile) {
          const preview = r.words.slice(0, 6).map((w) => `${w.text}@${w.start}`).join(" ");
          msg += ` Word timings (seconds) for ${r.words.length} words saved to ${r.wordsFile}; read it to time captions or visuals. First words: ${preview}${r.words.length > 6 ? " …" : ""}`;
        }
        return msg;
      },
    },

    create_narration: {
      step: (a) => `Narrating ${a.scenes?.length ? `${a.scenes.length} scenes` : a.script_file || "script"} → ${a.output_dir}/`,
      run: async (args) => {
        needWrite(project); needAssets(ctx);
        const d = delivery(args, ["speech"]);
        if (!d.voice_id) throw new Error("voice_id is required (from list_voices or assets/assets.json), or give same_as.");
        const model = d.model || ttsModel();
        const dir = String(args.output_dir || "").replace(/\/+$/, "");
        if (!/^assets\/[\w.\-\/ ]+$/.test(dir)) throw new Error("output_dir must be a folder under assets/, such as assets/vo.");
        let scenes, scriptFile = null;
        if (args.script_file && args.scenes?.length) throw new Error("Give script_file or scenes, not both.");
        if (args.script_file) {
          const s = await scriptFrom({ script_file: args.script_file }, { clean: false });
          scenes = parseScenes(s.raw, slug(path.basename(s.file).replace(/\.[^.]+$/, "")) || "narration");
          scriptFile = s.file;
        } else if (Array.isArray(args.scenes) && args.scenes.length) {
          scenes = args.scenes.map((x, i) => ({ name: slug(x?.name) || `scene-${i + 1}`, text: cleanScript(x?.text) }));
          const dup = scenes.find((x, i) => scenes.findIndex((y) => y.name === x.name) !== i);
          if (dup) throw new Error(`Two scenes are named ${dup.name}; scene names must differ.`);
        } else throw new Error("Give script_file (with '## scene-name' headings) or scenes.");
        if (!scenes.length) throw new Error("The script has no spoken text.");
        let chosen = scenes;
        if (Array.isArray(args.only) && args.only.length) {
          const want = new Set(args.only.map(slug));
          chosen = scenes.filter((x) => want.has(x.name));
          const missing = [...want].filter((w) => !scenes.some((x) => x.name === w));
          if (missing.length) throw new Error(`No scene named ${missing.join(", ")}. Scenes: ${scenes.map((x) => x.name).join(", ")}.`);
        }
        const empty = chosen.find((x) => !x.text);
        if (empty) throw new Error(`Scene ${empty.name} has no text.`);
        for (const x of chosen) checkText(x.text, model, Math.min(SCENE_MAX, modelMaxChars(model)), `Scene ${x.name}`);
        if (chosen.length > 40) throw new Error(`That is ${chosen.length} scenes; narrate at most 40 per call (use only to pick some).`);
        // Check every output name before spending anything.
        const clips = chosen.map((x) => {
          const i = scenes.indexOf(x);
          return {
            name: x.name, text: x.text, chars: x.text.length, status: "queued",
            target: assetTarget(project, `${dir}/${x.name}.mp3`), output: `${dir}/${x.name}.mp3`,
            previous_text: i > 0 ? clip(scenes[i - 1].text.slice(-300), 300) : undefined,
            next_text: i < scenes.length - 1 ? scenes[i + 1].text.slice(0, 300) : undefined,
          };
        });
        const job = { id: `narration-${Date.now().toString(36)}-${++jobCounter}`, clips, output_dir: dir, script_file: scriptFile, voice_id: d.voice_id, model, seed: d.seed, started: Date.now(), finished: false };
        narrationJobs.set(job.id, job);
        runJob(job, d, model);
        await waitJob(job, NARRATION_WAIT_MS);
        return jobReport(job);
      },
    },

    narration_status: {
      step: null, // polled; stay quiet
      run: async ({ job_id }) => {
        const job = job_id ? narrationJobs.get(job_id) : [...narrationJobs.values()].at(-1);
        if (!job) throw new Error(job_id ? `No narration job ${job_id} in this request. Check assets/assets.json for clips that finished.` : "No narration job has been started in this request.");
        await waitJob(job, STATUS_WAIT_MS);
        return jobReport(job);
      },
    },

    create_dialogue: {
      step: (a) => `Generating dialogue → ${a.output}`,
      run: async (args) => {
        needWrite(project); needAssets(ctx);
        const d = delivery(args, ["dialogue"]);
        const base = d.base;
        const speakers = Array.isArray(args.speakers) && args.speakers.length ? args.speakers : base.speakers;
        if (!Array.isArray(speakers) || !speakers.length) throw new Error("speakers is required: one { name, voice_id } per speaker.");
        const cast = new Map();
        for (const s of speakers) {
          if (!s?.name || !s?.voice_id) throw new Error("Each speaker needs a name and a voice_id.");
          cast.set(String(s.name).trim().toLowerCase(), { name: String(s.name).trim(), voice_id: s.voice_id });
        }
        if (new Set([...cast.values()].map((s) => s.voice_id)).size > 10) throw new Error("A dialogue can use at most 10 different voices.");
        let lines, scriptFile = null;
        if (args.script_file && args.lines?.length) throw new Error("Give lines or script_file, not both.");
        if (args.script_file) { const s = await scriptFrom({ script_file: args.script_file }, { clean: false }); lines = parseDialogue(s.raw); scriptFile = s.file; }
        else if (Array.isArray(args.lines) && args.lines.length) lines = args.lines.map((l) => ({ speaker: String(l?.speaker ?? "").trim(), text: cleanScript(l?.text) })).filter((l) => l.text);
        else if (base.lines) lines = base.lines;
        else if (base.script_file) { const s = await scriptFrom({ script_file: base.script_file }, { clean: false }); lines = parseDialogue(s.raw); scriptFile = s.file; }
        if (!lines?.length) throw new Error("Give the conversation as lines or script_file.");
        const unknown = [...new Set(lines.map((l) => l.speaker).filter((n) => !cast.has(n.toLowerCase())))];
        if (unknown.length) throw new Error(`No voice for ${unknown.join(", ")}. Add them to speakers (cast: ${[...cast.values()].map((s) => s.name).join(", ")}).`);
        lines = lines.map((l) => ({ speaker: cast.get(l.speaker.toLowerCase()).name, voice_id: cast.get(l.speaker.toLowerCase()).voice_id, text: l.text }));
        const model = d.model || (DIALOGUE_MODELS.has(cfg().dialogue_model) ? cfg().dialogue_model : DIALOGUE_MODELS.has(ttsModel()) ? ttsModel() : "eleven_v4");
        const total = lines.reduce((n, l) => n + l.text.length, 0);
        if (total > DIALOGUE_MAX) throw new Error(`The dialogue is ${total} characters; the limit is ${DIALOGUE_MAX} per call. Split it by scene into several create_dialogue calls.`);
        for (const l of lines) if (l.text.length > 1_900) throw new Error(`One line by ${l.speaker} is ${l.text.length} characters; keep each line under 1,900.`);
        const t = assetTarget(project, args.output);
        const pron = readPronunciation(project);
        const chunks = chunkLines(lines, 1_900);
        const flat = (idx) => idx.map((i) => lines[i].text.replace(/\[[^\]]*\]\s*/g, "")).join(" ");
        const ds = {};
        if (d.stability != null) ds.stability = d.stability;
        if (d.similarity != null) ds.similarity = d.similarity;
        let parts;
        try {
          parts = await Promise.all(chunks.map((idx, k) => api("POST", "/v1/text-to-dialogue/with-timestamps?output_format=mp3_44100_128", {
            key: ctx.key, timeoutMs: TOOL_BUDGET_MS - 15_000,
            body: {
              inputs: idx.map((i) => ({ text: lines[i].text, voice_id: lines[i].voice_id })),
              model_id: model, seed: d.seed,
              ...(Object.keys(ds).length ? { settings: ds } : {}),
              ...(d.language ? { language_code: d.language } : {}),
              ...(k > 0 ? { previous_text: flat(chunks[k - 1]).slice(-100) } : {}),
              ...(k < chunks.length - 1 ? { future_text: flat(chunks[k + 1]).slice(0, 100) } : {}),
              ...(locators(pron) ? { pronunciation_dictionary_locators: locators(pron) } : {}),
            },
          })));
        } catch (e) { throw explain(e, "Dialogue generation"); }
        const bufs = parts.map((p) => Buffer.from(p.audio_base64 || "", "base64"));
        if (bufs.some((b) => !b.length)) throw new Error("ElevenLabs returned no audio for part of the dialogue.");
        const joined = bufs.length === 1 ? { buf: bufs[0], seconds: [null] } : joinMp3(bufs);
        const words = [], segments = [];
        let offset = 0;
        parts.forEach((p, k) => {
          const tl = dialogueTimeline(p, lines, chunks[k], offset);
          words.push(...tl.words); segments.push(...tl.segments);
          offset += joined.seconds[k] ?? 0;
        });
        ctx.changed.add(t.rel); ctx.generated.push(t.rel);
        const saved = await saveAudio(t, joined.buf);
        saved.seconds = lengthOf(saved, joined.buf);
        const castList = [...new Map(lines.map((l) => [l.speaker, { name: l.speaker, voice_id: l.voice_id }])).values()];
        const wordsFile = await writeWords(t, { words, segments, speakers: castList, ...(saved.seconds ? { duration: saved.seconds } : {}) });
        const textChars = lines.reduce((n, l) => n + l.text.length, 0);
        recordAsset(project, ctx, {
          file: t.rel, kind: "dialogue",
          ...(textChars <= LEDGER_TEXT_MAX ? { lines: lines.map(({ speaker, text }) => ({ speaker, text })) } : { text_chars: textChars }),
          ...(scriptFile ? { script_file: scriptFile } : {}),
          speakers: castList, model, settings: settingsRecord(d), seed: d.seed, ...(d.language ? { language: d.language } : {}),
          ...(pron.rules.length && pron.dictionary_id ? { pronunciation: { dictionary_id: pron.dictionary_id, version_id: pron.version_id, rules: pron.rules.length } } : {}),
          parts: chunks.length, measured_seconds: saved.seconds, words_file: wordsFile,
        });
        const who = segments.slice(0, 4).map((s) => `${s.speaker}@${s.start}`).join(" ");
        return `${saved.text} ${lines.length} lines by ${castList.map((s) => s.name).join(", ")}, ${model}, seed ${d.seed}${chunks.length > 1 ? `, generated in ${chunks.length} parts and joined` : ""}.${pronNote(pron, model)} Word timings with speakers and a per-line timeline (segments) saved to ${wordsFile}. First lines: ${who}${segments.length > 4 ? " …" : ""}`;
      },
    },

    set_pronunciation: {
      step: (a) => (a.rules?.length || a.remove?.length ? `Saving pronunciation: ${[...(a.rules || []).map((r) => r?.word), ...(a.remove || []).map((w) => `-${w}`)].filter(Boolean).join(", ")}` : null),
      run: async ({ rules, remove }) => {
        const cur = readPronunciation(project);
        if (!rules?.length && !remove?.length) {
          return cur.rules.length ? `Pronunciation rules in ${PRONUNCIATION_FILE}:\n${cur.rules.map(describeRule).join("\n")}` : "This project has no pronunciation rules yet.";
        }
        needWrite(project); needAssets(ctx);
        const next = new Map(cur.rules.map((r) => [r.word, r]));
        for (const w of remove || []) next.delete(String(w));
        for (const r of rules || []) {
          const word = String(r?.word ?? "").trim();
          const say = typeof r?.say_as === "string" ? r.say_as.trim() : "";
          const ipa = typeof r?.ipa === "string" ? r.ipa.trim().replace(/^\/|\/$/g, "") : "";
          if (!word || word.length > 100) throw new Error("Each rule needs a word of 1 to 100 characters.");
          if (!!say === !!ipa) throw new Error(`Give ${word} either say_as or ipa, not both or neither.`);
          next.set(word, ipa ? { word, ipa } : { word, say_as: say });
        }
        const list = [...next.values()];
        const state = { dictionary_id: cur.dictionary_id, version_id: cur.version_id, rules: list };
        if (list.length) {
          const apiRules = list.map(toApiRule);
          let res = null;
          if (cur.dictionary_id) {
            try { res = await api("POST", `/v1/pronunciation-dictionaries/${encodeURIComponent(cur.dictionary_id)}/set-rules`, { key: ctx.key, body: { rules: apiRules } }); }
            catch (e) { if (e.status !== 404 && e.status !== 400) throw e; } // gone or not ours: make a new one
          }
          if (!res) {
            const name = `hf-elevenagent ${path.basename(project.root)}`.slice(0, 100);
            res = await api("POST", "/v1/pronunciation-dictionaries/add-from-rules", { key: ctx.key, body: { name, description: "Pronunciations for a HyperFrames project, managed by hf-elevenagent.", rules: apiRules } });
            state.dictionary_id = res.id;
          }
          state.version_id = res.version_id || null;
        } else state.version_id = null; // no rules: nothing is applied
        const f = project.resolve(PRONUNCIATION_FILE, { write: true });
        await fsp.mkdir(path.dirname(f.abs), { recursive: true });
        await fsp.writeFile(f.abs, JSON.stringify(state, null, 1) + "\n");
        ctx.changed.add(f.rel);
        const model = ttsModel();
        const ipaWarn = list.some((r) => r.ipa) && !IPA_VERIFIED_MODELS.has(model) ? ` IPA rules are only verified on eleven_v4; this project uses ${model}, so prefer say_as.` : "";
        return list.length
          ? `Saved ${list.length} pronunciation rule${list.length > 1 ? "s" : ""} to ${PRONUNCIATION_FILE}; every new clip uses them:\n${list.map(describeRule).join("\n")}\nRegenerate existing clips that contain these words.${ipaWarn}`
          : `Removed all pronunciation rules from ${PRONUNCIATION_FILE}.`;
      },
    },
  };
}
