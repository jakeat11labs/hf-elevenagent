// Helpers for look_at_frames (src/tools/frames.mjs): turning the agent's
// arguments into a `hyperframes snapshot` call, picking what to upload, checking
// that the model can see images, and the multimodal message that carries them.
//
// What we learned against the live API (December 2026):
// - Upload: POST /v1/convai/conversations/{id}/files, multipart field "file".
//   Returns { file_id }. Limits: 10 MB per file; extensions webp, jpeg, jpg, png,
//   gif, pdf, txt; max_files_per_conversation on the agent (400 once reached).
//   A model without image input gets 400 "File uploads are not supported by the
//   current language model"; an agent with file_input off gets 403.
// - Message: { type: "multimodal_message", text: { type: "user_message", id, text },
//   files: [{ type: "file_input", file_id }] } (at most 5 files; `file` is the
//   deprecated single form).
// - Mid-turn: sent while a client tool call is pending and BEFORE its
//   client_tool_result, the image is in the model's context when it continues
//   after the result. Sent after the result, it is not (the model carries on
//   blind). The platform also treats it as a queued user turn: once the agent's
//   whole turn ends, it answers it once more ("echo"). That echo's
//   agent_response_event.in_response_to_ids holds the id we set on text.id, so
//   the bridge can recognise and hide it (isFramesEcho).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { api } from "../core.mjs";

export const FRAME_ID_PREFIX = "hfe-frames-";
export const FRAMES_TAG = "[look_at_frames]";
export const MAX_FRAMES = 9; // a 3×3 contact sheet stays readable
export const MAX_LOOKS_PER_CONVERSATION = 8; // the agent setting allows 12 files; keep headroom
export const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;
const SAFE_BYTES = 9.5 * 1024 * 1024;

// "1.5, 3,7" or [1.5, 3, 7] → [1.5, 3, 7]: unique, sorted, non-negative, at most MAX_FRAMES.
export function parseTimes(times) {
  if (times == null || times === "") return [];
  const parts = Array.isArray(times) ? times : String(times).split(/[\s,;]+/);
  const out = [];
  for (const p of parts) {
    if (p === "" || p == null) continue;
    const n = Number(String(p).replace(/s$/i, ""));
    if (!Number.isFinite(n) || n < 0) throw new Error(`times must be seconds like "1.5, 4, 8" (got "${p}").`);
    const r = Math.round(n * 1000) / 1000;
    if (!out.includes(r)) out.push(r);
  }
  if (out.length > MAX_FRAMES) throw new Error(`Ask for at most ${MAX_FRAMES} times in one look.`);
  return out.sort((a, b) => a - b);
}

// The agent's arguments → `hyperframes snapshot` arguments. Values go in
// --flag=value form so a value can never be read as another flag.
export function snapshotArgs({ times, frames, zoom, composition } = {}, outDir) {
  const at = parseTimes(times);
  const args = ["snapshot", "--json", `--output=${outDir}`];
  if (at.length) args.push(`--at=${at.join(",")}`, "--no-end");
  else {
    const n = frames == null || frames === "" ? 6 : Math.round(Number(frames));
    if (!Number.isFinite(n) || n < 1 || n > MAX_FRAMES) throw new Error(`frames must be 1 to ${MAX_FRAMES}.`);
    args.push(`--frames=${n}`);
  }
  if (zoom != null && String(zoom).trim()) {
    const z = String(zoom).trim();
    if (z.length > 200 || /[\n\r]/.test(z)) throw new Error("zoom must be one CSS selector or x,y,w,h.");
    args.push(`--zoom=${z}`);
  }
  if (composition != null && String(composition).trim()) {
    const c = String(composition).trim();
    if (!/^[\w.:-]{1,120}$/.test(c)) throw new Error("composition must be a data-composition-id.");
    args.push(`--composition=${c}`);
  }
  return args;
}

// `snapshot --json` prints log lines, then one JSON object. Take the last one that parses.
export function parseSnapshotJson(text) {
  const s = String(text || "");
  let i = s.lastIndexOf("\n{");
  const starts = [];
  while (i >= 0) { starts.push(i + 1); i = s.lastIndexOf("\n{", i - 1); }
  if (s.startsWith("{")) starts.push(0);
  for (const st of starts) {
    try { const j = JSON.parse(s.slice(st)); if (j && typeof j === "object") return j; } catch {}
  }
  return null;
}

// One image per look when possible: a lone still (or zoomed crop) as itself,
// several stills as the contact sheet HyperFrames makes (labelled with times).
// Without a sheet, fall back to at most 4 stills in the same message.
export function pickUploads(json) {
  const frames = (json?.frames || []).filter((f) => f?.path);
  const sheets = (json?.contactSheets || []).filter(Boolean);
  if (frames.length === 1) return { kind: "still", files: [frames[0].path], times: [frames[0].time] };
  if (frames.length > 1 && sheets.length) return { kind: "contact sheet", files: [sheets[0]], times: frames.map((f) => f.time) };
  if (frames.length > 1) {
    const step = Math.max(1, Math.ceil(frames.length / 4));
    const pick = frames.filter((_, i) => i % step === 0).slice(0, 4);
    return { kind: "stills", files: pick.map((f) => f.path), times: pick.map((f) => f.time) };
  }
  return { kind: "none", files: [], times: [] };
}

export const fmtTime = (t) => (Number.isFinite(t) ? `${Math.round(t * 100) / 100}s` : "?");

// Keep each upload under the 10 MB limit: re-encode a big still as JPEG with
// macOS `sips` (scaled to 2400 px). Throws if it cannot.
export function fitForUpload(file, workDir) {
  const size = fs.statSync(file).size;
  if (size <= SAFE_BYTES) return file;
  const out = path.join(workDir, path.basename(file).replace(/\.\w+$/, "") + "-small.jpg");
  const r = spawnSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", "-Z", "2400", file, "--out", out], { stdio: "ignore", timeout: 20_000 });
  if (r.status === 0 && fs.existsSync(out) && fs.statSync(out).size <= SAFE_BYTES) return out;
  throw new Error(`The still ${path.basename(file)} is ${(size / 1048576).toFixed(1)} MB, over the 10 MB upload limit, and could not be shrunk. Look at fewer frames or zoom into a region.`);
}

export const mimeOf = (file) => ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" })[path.extname(file).toLowerCase()] || "application/octet-stream";

// The message that puts the images in front of the model. `id` lets the bridge
// recognise the platform's echo turn for it.
export function framesMessage(fileIds, id, note) {
  return {
    type: "multimodal_message",
    text: { type: "user_message", id, text: `${FRAMES_TAG} ${note} This only delivers the images for your look_at_frames call; it is not a new request.` },
    files: fileIds.map((file_id) => ({ type: "file_input", file_id })),
  };
}

// True for an agent_response the platform made only in answer to our frames
// message(s). The bridge should neither print nor record it.
export function isFramesEcho(ev) {
  const ids = (ev?.agent_response_event || ev)?.in_response_to_ids;
  return Array.isArray(ids) && ids.length > 0 && ids.every((x) => typeof x === "string" && x.startsWith(FRAME_ID_PREFIX));
}

// Upload errors → messages the agent can act on. `kind` tells the tool what to remember.
export function explainUploadError(e) {
  const m = String(e?.message || e);
  if (/not supported by the current language model/i.test(m)) return { kind: "no_vision", message: "The model running this request can't take images, so looking at frames isn't possible. Carry on without looking and don't call look_at_frames again; say in your final answer that the frames were not visually checked." };
  if (e?.status === 403 || /disabled for this agent/i.test(m)) return { kind: "disabled", message: "Image input is turned off on this ElevenLabs agent, so frames can't be shown. Carry on without looking and don't call look_at_frames again. Tell the user that to turn it on, they run in a terminal: hf-elevenagent setup (and choose Update it)." };
  if (/maximum files per conversation/i.test(m)) return { kind: "budget", message: "This conversation has used up its image allowance. Carry on without looking again, and rely on run_check for the rest." };
  if (/file size exceeds/i.test(m)) return { kind: "size", message: "The image was over the 10 MB upload limit. Look at fewer frames, or zoom into one region." };
  return { kind: "other", message: `Uploading the frames failed: ${m}` };
}

// Can the model see images? true / false / null (unknown: go ahead and let the
// upload decide). Lookups are cached for the life of the process.
const llmCache = { list: null, agents: new Map() };
export async function visionSupport(ctx, { timeoutMs = 8_000 } = {}) {
  try {
    let model = ctx.model || ctx.cfg?.model || null;
    const agentId = ctx.agentId || ctx.cfg?.agent_id;
    if (!model && agentId && ctx.key) {
      if (!llmCache.agents.has(agentId)) {
        const a = await api("GET", `/v1/convai/agents/${encodeURIComponent(agentId)}`, { key: ctx.key, timeoutMs });
        llmCache.agents.set(agentId, a?.conversation_config?.agent?.prompt?.llm || null);
      }
      model = llmCache.agents.get(agentId);
    }
    if (!model) return { model: null, vision: null };
    if (!llmCache.list && ctx.key) llmCache.list = (await api("GET", "/v1/convai/llm/list", { key: ctx.key, timeoutMs }))?.llms || [];
    const m = (llmCache.list || []).find((x) => x.llm === model);
    return { model, vision: m ? m.supports_image_input !== false : null };
  } catch { return { model: null, vision: null }; }
}
export function _resetVisionCache() { llmCache.list = null; llmCache.agents.clear(); }
