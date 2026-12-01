// Shared pieces for the media tools (transcribe.mjs, images.mjs): background
// jobs the agent can poll with media_status, ffmpeg audio extraction, and
// turning ElevenLabs permission errors into a next step the user can take.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const AUDIO_EXTS = ["mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "aif", "aiff", "weba"];
export const VIDEO_EXTS = ["mp4", "mov", "m4v", "webm", "mkv", "avi"];
export const IMAGE_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", heic: "image/heic", heif: "image/heif" };
export const extOf = (p) => path.extname(String(p)).slice(1).toLowerCase();

// ---------- errors ----------
// An ElevenLabs error from api() → a message that says what to do next.
// `access` is the name of the API-key permission, as the ElevenLabs UI shows it.
export function explain(err, access) {
  const s = err?.status;
  const said = String(err?.message || err).replace(/^ElevenLabs \d+:\s*/, "");
  if (/not been approved|model_access_denied/i.test(said)) {
    return new Error(`The user's ElevenLabs workspace has not approved this model (ElevenLabs said: ${said}). Tell the user: a workspace admin can approve it in ElevenLabs, or they can pick an approved model in hf-elevenagent's settings. Do not retry before that.`);
  }
  // A model the account can't use right now: retired, withdrawn, or switched off until someone approves it.
  if (s === 410 || /has been retired|not currently available|disabled by default|require[s]? explicit approval/i.test(said)) {
    return new Error(`ElevenLabs will not run this model for the user's workspace (ElevenLabs said: ${said}). Tell the user to pick another model in hf-elevenagent's settings, or have a workspace admin enable this one. Do not retry before that.`);
  }
  if (s === 401 || s === 403 || /missing.{0,20}permission/i.test(said)) {
    return new Error(`The user's ElevenLabs API key cannot use ${access} (ElevenLabs said: ${said}). Tell the user to add the "${access}" permission to their key at https://elevenlabs.io/app/settings/api-keys, then ask again. Do not retry before that.`);
  }
  if (s === 402) return new Error(`ElevenLabs refused for billing reasons (${said}). ${access} may need a higher plan or more credits; tell the user. Do not retry.`);
  if (s === 429) return new Error(`ElevenLabs is busy or rate-limited (${said}). Wait a little before trying once more.`);
  return err instanceof Error ? err : new Error(String(err));
}

// ---------- jobs ----------
// Work that can outlast one tool call (image and video generation, long
// transcriptions). A job is { id, kind, output, wait(ms) }: wait resolves the
// final result text, or null if it is still running when ms runs out, and
// rejects if it failed. Jobs live for the whole bridge process.
export const jobs = new Map();
export function addJob(job) { jobs.set(job.id, job); return job; }

// A job around a promise that is already running.
export function promiseJob({ id, kind, output, promise }) {
  let settled = null;
  promise.then((v) => (settled = { ok: true, v }), (e) => (settled = { ok: false, e }));
  return addJob({
    id, kind, output,
    async wait(ms) {
      if (!settled) {
        let timer;
        await Promise.race([promise.catch(() => {}), new Promise((r) => (timer = setTimeout(r, Math.max(0, ms))))]);
        clearTimeout(timer);
      }
      if (!settled) return null;
      if (!settled.ok) throw settled.e;
      return settled.v;
    },
  });
}

// ---------- ffmpeg ----------
// Run a command, resolve { code, err }. code 127 means it could not start.
export function run(cmd, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let err = "";
    let child;
    try { child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] }); } catch (e) { return resolve({ code: 127, err: e.message }); }
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} err += "\n[stopped: took too long]"; }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, err: e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, err }); });
  });
}

// Small mono MP3 of a media file's first audio track, in a temp folder, for
// upload. Returns { file, cleanup } or null when ffmpeg is not installed.
// Throws when the file has no audio track or ffmpeg fails.
export async function extractAudio(abs, rel, { timeoutMs = 60_000 } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "hfe-media-"));
  const file = path.join(dir, "audio.mp3");
  const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  const r = await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", abs, "-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k", file], { timeoutMs });
  if (r.code === 127) { await cleanup(); return null; }
  if (r.code !== 0 || !fs.existsSync(file)) {
    await cleanup();
    if (/matches no streams|does not contain any stream|no audio/i.test(r.err)) throw new Error(`${rel} has no audio track to transcribe.`);
    throw new Error(`Could not read the audio in ${rel} with ffmpeg: ${r.err.trim().split("\n").pop() || "unknown error"}`);
  }
  return { file, cleanup };
}

// The file to upload for a project audio/video file: the original when it is
// already a small audio file, else an extracted mono MP3. Without ffmpeg the
// original is sent if it is not too big. Returns { file, cleanup, note }.
export const DIRECT_AUDIO_BYTES = 10_000_000;
export const NO_FFMPEG_MAX_BYTES = 150_000_000;
export async function uploadable(abs, rel) {
  const size = fs.statSync(abs).size;
  const isAudio = AUDIO_EXTS.includes(extOf(rel));
  if (isAudio && size <= DIRECT_AUDIO_BYTES) return { file: abs, cleanup: async () => {}, note: null };
  const x = await extractAudio(abs, rel);
  if (x) return { ...x, note: null };
  if (size <= NO_FFMPEG_MAX_BYTES) return { file: abs, cleanup: async () => {}, note: "ffmpeg is not installed, so the whole file was uploaded." };
  throw new Error(`${rel} is ${(size / 1e6).toFixed(0)} MB. ffmpeg is needed to pull out just the audio before uploading. Tell the user to install it (in a terminal: brew install ffmpeg), or to export the audio as an MP3 into the project.`);
}

// A FormData file part without reading the whole file into memory.
export async function filePart(file) {
  return fs.openAsBlob ? await fs.openAsBlob(file) : new Blob([await fsp.readFile(file)]);
}

// Word timings in the create_speech format: { text, start, end } (+ speaker).
export const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
