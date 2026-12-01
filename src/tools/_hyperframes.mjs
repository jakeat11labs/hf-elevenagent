// Helpers for src/tools/hyperframes.mjs: what each named check runs, output
// clean-up, registry result formatting, render options and background jobs.
// Pure functions where possible, so test/hyperframes.test.mjs can cover them offline.
import path from "node:path";
import { clip, tail } from "../core.mjs";
import { renders, spawnHyperframes } from "../project.mjs";

// ---------- run_check ----------
// The arguments behind each name in CHECKS (src/project.mjs). Every one is
// read-only, non-interactive and finishes well inside the tool budget.
export const CHECK_ARGS = {
  lint: ["lint"],
  check: ["check", "--budget", "95s"], // reports what it found so far instead of being killed
  timeline: ["timeline"], // print only; never its edit subcommands
  info: ["info", "--media"],
  compositions: ["compositions"],
  keyframes: ["keyframes"],
};
// Old names the agent may still use. HyperFrames deprecated both in favour of check.
export const CHECK_ALIASES = { inspect: "check", validate: "check" };

// Lines that cost tokens and tell the agent nothing.
const NOISE = [
  /^\[hyperframes\] browserGpuMode/,
  /^\[hyperframes\] check: /, // progress lines, one per sample
  /^Tip: .*`hyperframes /, // suggests CLI commands the agent cannot run
  /is deprecated and will be removed/,
  /^@hf-result /,
  /^HYPERFRAMES_CAPTURE_PHASE /,
];
export function cleanOutput(text) {
  return String(text).split("\n").filter((l) => !NOISE.some((re) => re.test(l))).join("\n").trim();
}

// runHyperframes() merges stdout and stderr, so --json output can follow log
// lines. Return the first JSON object or array that starts a line, or null.
export function parseJsonOutput(text) {
  const s = String(text);
  const ends = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
  const re = /^[ \t]*[{[]/gm;
  let m;
  while ((m = re.exec(s))) {
    try { return JSON.parse(s.slice(m.index, ends + 1)); } catch {}
  }
  return null;
}

// ---------- registry ----------
export const REGISTRY_LIMIT = 12;
export const ITEM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

// `catalog --json` prints an array without a query and { results, ... } with one.
export const catalogItems = (json) => (Array.isArray(json) ? json : Array.isArray(json?.results) ? json.results : []);

export function formatCatalog(json, limit = REGISTRY_LIMIT) {
  const items = catalogItems(json);
  if (!items.length) return "No registry items match. Try a broader word (transition, captions, title, chart, overlay, lower-third) or drop the tag/type filter.";
  const lines = items.slice(0, limit).map((r) => {
    const meta = [r.type, r.duration ? `${r.duration}s` : null].filter(Boolean).join(", ");
    const tags = (r.tags || []).slice(0, 4).join(", ");
    return `- ${r.name} (${meta}): ${clip(String(r.description || r.title || ""), 110)}${tags ? ` [${tags}]` : ""}`;
  });
  const more = items.length - lines.length;
  const head = `${items.length} match${items.length === 1 ? "" : "es"}${more > 0 ? `, showing ${lines.length}; narrow the query to see others` : ""}:`;
  return [head, ...lines, "Install one with add_registry_item (blocks are sub-compositions; components are snippets to paste)."].join("\n");
}

// The CLI lists all ~450 names after "Available:"; keep the error and the "Closest:" hint only.
export function shortError(msg) {
  return clip(String(msg || "").replace(/\s*Available:[\s\S]*$/, "").trim(), 400);
}

// The usage comment at the top of an installed component, which says how to wire it.
export function usageComment(html, max = 1200) {
  const m = /^\s*<!--([\s\S]*?)-->/.exec(String(html));
  if (!m) return "";
  return clip(m[1].split("\n").map((l) => l.trim()).join("\n").trim(), max);
}

// ---------- audio ----------
export const CLIP_ID_RE = /^#?[A-Za-z][\w-]{0,79}$/;
export const RANGE_RE = /^\s*\d+(\.\d+)?\s*,\s*\d+(\.\d+)?\s*$/;

// ---------- render ----------
export const RENDER_FORMATS = ["mp4", "webm", "mov", "gif"];
export const RENDER_QUALITY = ["draft", "standard", "high"];
export const RENDER_FPS = [24, 25, 30, 60];

// Validate render options and return the extra CLI arguments and the file extension.
export function renderOptions({ format, quality, fps } = {}) {
  const fmt = format == null || format === "" ? "mp4" : String(format).toLowerCase();
  if (!RENDER_FORMATS.includes(fmt)) throw new Error(`format must be one of ${RENDER_FORMATS.join(", ")} (webm and mov keep transparency).`);
  const args = ["--format", fmt];
  if (quality != null && quality !== "") {
    if (!RENDER_QUALITY.includes(quality)) throw new Error(`quality must be one of ${RENDER_QUALITY.join(", ")}; leave it out for standard.`);
    args.push("--quality", quality);
  }
  if (fps != null && fps !== "") {
    const n = Number(fps);
    if (!RENDER_FPS.includes(n)) throw new Error(`fps must be one of ${RENDER_FPS.join(", ")}; leave it out to use the composition's own rate.`);
    args.push("--fps", String(n));
  }
  return { args, ext: fmt };
}

// Start `hyperframes render` in the background and register it in `renders`
// (src/project.mjs), so render_status and stopRenders() find it. Returns the job.
export function startRenderJob(cwd, opts = {}) {
  const { args, ext } = renderOptions(opts);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  let id = "render-" + stamp;
  for (let i = 2; renders.has(id); i++) id = `render-${stamp}-${i}`;
  const output = `renders/${path.basename(cwd).replace(/[^\w.-]+/g, "-")}_${id.slice(7)}.${ext}`;
  const job = { id, output, status: "running", code: null, log: "", started: Date.now() };
  const child = spawnHyperframes(["render", "--output", output, ...args], cwd);
  job.child = child;
  child.stdout.on("data", (d) => (job.log = tail(job.log + d, 20_000)));
  child.stderr.on("data", (d) => (job.log = tail(job.log + d, 20_000)));
  child.on("error", (e) => { job.status = "failed"; job.code = 127; job.log += `\nCould not start npx: ${e.message}`; });
  child.on("close", (code) => { job.code = code ?? 1; job.status = job.code === 0 ? "succeeded" : "failed"; });
  renders.set(id, job);
  return job;
}

// ---------- capture ----------
export const slug = (s) => String(s || "").toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

// Only public http(s) sites: no file:, no localhost, no private or link-local addresses.
export function checkCaptureUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error("url must be a full web address like https://example.com."); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("url must start with https:// or http://.");
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const privateV4 = /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || privateV4.test(h) || h.includes(":")) {
    throw new Error("capture_website only captures public websites, not local or private addresses.");
  }
  return u;
}
