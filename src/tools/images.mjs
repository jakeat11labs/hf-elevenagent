// Images and video clips from the ElevenLabs Image & Video API (/v1/flows/*).
// Generation is asynchronous: create, poll the generation, then download the
// signed content URL. Video is off unless the user turns it on (cfg.video_tools).
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { api, sleep } from "../core.mjs";
import { TOOL_BUDGET_MS, assetTarget, needAssets, needWrite, recordAsset } from "../project.mjs";
import { IMAGE_MIME, addJob, explain, extOf, jobs } from "./_media.mjs";

export const order = 60;

export const IMAGE_MODEL = "gemini-3.1-flash-lite-image"; // Nano Banana 2 Lite: the low-cost model, fixed 1K
export const VIDEO_MODEL = "veo-3.1-fast-generate-001";
const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"];
const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp"];
const REF_MAX_BYTES = 25_000_000;
const ACCESS = "Image & Video";
const POLL_MS = { image: 2_000, video: 10_000 };
const DOWNLOAD_RESERVE_MS = { image: 10_000, video: 40_000 }; // time kept back from polling for the download
const EXT_FOR_MIME = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };

export const definitions = [
  {
    name: "create_image",
    description: "Generate a still image with ElevenLabs Image & Video and save it under assets/. Optionally guided by a reference image from the project. Requires enabled asset tools and Image & Video access; costs credits (a few hundred per image). Do not regenerate automatically after a failure. May return a job ID: then call media_status.",
    params: {
      prompt: { type: "string", description: "Subject, setting, composition, lighting and style; quote any text to render", required: true },
      output: { type: "string", description: "New filename assets/NAME.png (.jpg and .webp also accepted)", required: true },
      aspect_ratio: { type: "string", description: "Frame shape; match the composition", enum: ASPECTS },
      reference_image: { type: "string", description: "Optional project image to edit or draw from; say in the prompt what it is for" },
    },
  },
  {
    name: "create_video",
    description: "Generate a short video clip with ElevenLabs Image & Video and save MP4 under assets/. Only when the user asked for generated footage and video generation is turned on. Costs many credits. Returns a job ID at once: call media_status until it is saved. Never retry automatically.",
    params: {
      prompt: { type: "string", description: "Shot description: subject, action, camera move, setting, light, style", required: true },
      output: { type: "string", description: "New filename assets/NAME.mp4", required: true },
      duration_seconds: { type: "integer", description: "Clip length: 4, 6 or 8 seconds" },
      aspect_ratio: { type: "string", description: "Frame shape", enum: ["16:9", "9:16"] },
      start_frame: { type: "string", description: "Optional project image to use as the first frame" },
      with_audio: { type: "boolean", description: "Generate sound with the clip; default false (add ElevenLabs audio separately)" },
    },
  },
  {
    name: "media_status",
    description: "Wait for an image, video or transcription job that is still running, and save its result when it finishes. Use the job_id a media tool returned.",
    params: {
      job_id: { type: "string", description: "Job ID from create_image, create_video or transcribe_media", required: true },
    },
  },
];

// A project image as an inline reference for the Image & Video API.
function imageRef(project, p) {
  const src = project.resolve(p);
  if (!fs.existsSync(src.abs) || !fs.statSync(src.abs).isFile()) throw new Error(`${src.rel} does not exist.`);
  const mime = IMAGE_MIME[extOf(src.rel)];
  if (!mime) throw new Error(`${src.rel} must be a .png, .jpg, .webp or .heic image.`);
  const size = fs.statSync(src.abs).size;
  if (size > REF_MAX_BYTES) throw new Error(`${src.rel} is larger than 25 MB; use a smaller image.`);
  return { rel: src.rel, ref: { type: "inline_base64", mime_type: mime, content_base64: fs.readFileSync(src.abs).toString("base64") } };
}

// Poll one generation until it finishes or `ms` runs out, then save it.
// Resolves the result text, or null if still running; rejects when it failed.
function generationJob(project, ctx, { id, kind, target, ledger }) {
  let done = null;
  const route = `/v1/flows/${kind}/${encodeURIComponent(id)}`;
  return addJob({
    id, kind, output: target.rel,
    async wait(ms) {
      if (done) return done;
      const deadline = Date.now() + ms;
      while (true) {
        let g;
        try { g = await api("GET", route, { key: ctx.key, timeoutMs: Math.max(3_000, Math.min(20_000, deadline - Date.now())) }); }
        catch (e) { throw explain(e, ACCESS); }
        if (g.status === "failed") {
          jobs.delete(id);
          throw new Error(`The ${kind} generation failed (${g.failure_reason || "unknown"}): ${g.error_message || "no detail"}. Failed generations are not charged.${g.failure_reason === "moderated" ? " Rephrase the prompt before trying again." : " Do not retry automatically."}`);
        }
        if (g.status === "completed" && g.content_url) {
          done = await save(project, ctx, { kind, target, g, ledger, id, timeoutMs: Math.max(5_000, deadline - Date.now()) });
          return done;
        }
        if (Date.now() + POLL_MS[kind] > deadline - DOWNLOAD_RESERVE_MS[kind]) return null;
        await sleep(POLL_MS[kind]);
      }
    },
  });
}

async function save(project, ctx, { kind, target, g, ledger, id, timeoutMs }) {
  let res;
  try { res = await fetch(g.content_url, { signal: AbortSignal.timeout(timeoutMs) }); }
  catch { throw new Error(`The ${kind} is ready but downloading it took too long. Call media_status with job_id ${id} to try the download again.`); }
  if (!res.ok) throw new Error(`Could not download the finished ${kind} (HTTP ${res.status}). Call media_status again with job_id ${id} for a fresh link.`);
  const buf = Buffer.from(await res.arrayBuffer());
  // Keep the name the agent chose, but fix the extension if the model sent another format.
  let t = target;
  const want = EXT_FOR_MIME[String(g.content_mime_type || "").split(";")[0]];
  if (want && !(want === extOf(t.rel) || (want === "jpg" && extOf(t.rel) === "jpeg"))) {
    t = project.resolve(t.rel.replace(/\.[^.]+$/, "." + want), { write: true });
  }
  await fsp.mkdir(path.dirname(t.abs), { recursive: true });
  try { await fsp.writeFile(t.abs, buf, { flag: "wx" }); }
  catch (e) { if (e.code === "EEXIST") throw new Error(`${t.rel} appeared while the ${kind} was generating, so it was not overwritten. Ask the user before generating again.`); throw e; }
  ctx.changed.add(t.rel); ctx.generated.push(t.rel);
  recordAsset(project, ctx, { file: t.rel, kind, generation_id: id, ...ledger });
  jobs.delete(id);
  const renamed = t.rel !== target.rel ? ` (the model returned ${want.toUpperCase()}, so it was saved as ${t.rel} instead of ${target.rel})` : "";
  return `Saved ${t.rel} (${(buf.length / 1024).toFixed(0)} KB, ${g.content_mime_type || kind})${renamed}.`;
}

async function create(kind, ctx, body) {
  try { return await api("POST", `/v1/flows/${kind}`, { key: ctx.key, body, timeoutMs: 30_000 }); }
  catch (e) { throw explain(e, ACCESS); }
}

export function tools(project, ctx) {
  return {
    create_image: {
      step: (a) => `Generating image → ${a.output}`,
      run: async ({ prompt, output, aspect_ratio, reference_image }) => {
        needWrite(project); needAssets(ctx);
        const started = Date.now();
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000) throw new Error("prompt must be 1–4000 characters.");
        if (aspect_ratio != null && !ASPECTS.includes(aspect_ratio)) throw new Error(`aspect_ratio must be one of ${ASPECTS.join(", ")}.`);
        const target = assetTarget(project, output, { exts: IMAGE_EXTS });
        const model = ctx.cfg?.image_model ?? IMAGE_MODEL;
        const body = { model_id: model, prompt };
        if (aspect_ratio) body.aspect_ratio = aspect_ratio;
        if (ctx.cfg?.image_resolution) body.resolution = ctx.cfg.image_resolution; // only for models that take it
        if (ctx.cfg?.image_quality) body.quality = ctx.cfg.image_quality; // GPT Image models only
        let ref = null;
        if (reference_image) { ref = imageRef(project, reference_image); body.images = [ref.ref]; }
        const g = await create("image", ctx, body);
        if (!g?.id) throw new Error("ElevenLabs did not return a generation ID.");
        const job = generationJob(project, ctx, {
          id: g.id, kind: "image", target,
          ledger: { prompt, model, aspect_ratio: aspect_ratio ?? null, ...(ref ? { reference_image: ref.rel } : {}) },
        });
        const out = await job.wait(TOOL_BUDGET_MS - 10_000 - (Date.now() - started));
        return out ?? `The image is still generating. Call media_status with job_id ${g.id} to wait for it; it will be saved to ${target.rel}.`;
      },
    },
    create_video: {
      step: (a) => `Generating video clip → ${a.output}`,
      run: async ({ prompt, output, duration_seconds = 8, aspect_ratio = "16:9", start_frame, with_audio = false }) => {
        needWrite(project); needAssets(ctx);
        if (ctx.cfg?.video_tools !== true) {
          throw new Error("Video generation is off on this computer, because each clip can cost thousands of credits. Tell the user that if they want generated video clips, they can turn it on by running this in a terminal: hf-elevenagent video on. Meanwhile build the shot from images (create_image) and HTML/GSAP motion instead.");
        }
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000) throw new Error("prompt must be 1–4000 characters.");
        const model = ctx.cfg?.video_model ?? VIDEO_MODEL;
        const d = Number(duration_seconds);
        if (model.startsWith("veo-") && ![4, 6, 8].includes(d)) throw new Error("duration_seconds must be 4, 6 or 8.");
        if (!Number.isInteger(d) || d < 1 || d > 30) throw new Error("duration_seconds must be a whole number of seconds.");
        if (!["16:9", "9:16"].includes(aspect_ratio)) throw new Error("aspect_ratio must be 16:9 or 9:16.");
        const target = assetTarget(project, output, { exts: ["mp4"] });
        const body = { model_id: model, prompt, duration_secs: d, aspect_ratio, generate_audio: !!with_audio, resolution: ctx.cfg?.video_resolution ?? "720p" };
        let frame = null;
        if (start_frame) { frame = imageRef(project, start_frame); body.start_frame = frame.ref; }
        const g = await create("video", ctx, body);
        if (!g?.id) throw new Error("ElevenLabs did not return a generation ID.");
        generationJob(project, ctx, {
          id: g.id, kind: "video", target,
          ledger: { prompt, model, duration_seconds: d, aspect_ratio, with_audio: !!with_audio, resolution: body.resolution, ...(frame ? { start_frame: frame.rel } : {}) },
        });
        return `Video generation started (job_id ${g.id}). Clips usually take a few minutes. Call media_status with job_id ${g.id} to wait for it; it will be saved to ${target.rel}.`;
      },
    },
    media_status: {
      step: null,
      run: async ({ job_id }) => {
        const job = jobs.get(String(job_id || ""));
        if (!job) throw new Error(`No running media job ${job_id}. It may have finished already (check assets/ with list_files) or belonged to an earlier request; do not start a new generation without the user asking.`);
        const out = await job.wait(TOOL_BUDGET_MS - 10_000);
        return out ?? `Still running (${job.kind} → ${job.output}). Call media_status with job_id ${job.id} again.`;
      },
    },
  };
}
