// Shared pieces: paths, settings, the ElevenLabs API client and the model list.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const API = "https://api.elevenlabs.io";
export const HOME_DIR = path.join(os.homedir(), ".hf-elevenagent");
export const CONFIG = path.join(HOME_DIR, "config.json");
export const HISTORY = path.join(HOME_DIR, "history.json");
export const USAGE_LOG = path.join(HOME_DIR, "usage.jsonl");
export const LLM_CACHE = path.join(HOME_DIR, "models.json");
export const KEY_FILE = path.join(HOME_DIR, "api_key");
export const INSTALL_DIR = path.join(os.homedir(), ".local", "share", "hf-elevenagent", "app");
export const LAUNCHER = path.join(os.homedir(), ".local", "bin", "hf-elevenagent");
export const AGENT_TAG = "elevenagents-harness";
// Where `update` and the installer fetch this tool from.
export const GITHUB_REPO = "jakeat11labs/hf-elevenagent";
// HyperFrames' own settings folder, where it keeps its custom agents. Tests and
// trial runs point it elsewhere with HF_ELEVENAGENT_HF_DIR.
export const hfDataDir = () => process.env.HF_ELEVENAGENT_HF_DIR || path.join(os.homedir(), "Library", "Application Support", "HyperFrames");
export const DEFAULTS = {
  agent_id: null,
  model: null, // null = the agent's own setting in ElevenLabs
  effort: null,
  asset_tools: true, // narration, music, sound effects and images
  video_tools: false, // generated video clips: off unless turned on (hf-elevenagent video on)
  history_turns: 6,
  tts_model: "eleven_v4",
  music_model: "music_v2_5",
  sfx_model: "eleven_text_to_sound_v3",
  stt_model: "scribe_v3",
  image_model: "gemini-3.1-flash-lite-image", // the workspace must approve it for API use
  video_model: "veo-3.1-fast-generate-001",
  video_resolution: "720p",
  speech_concurrency: 3,
};

export const out = (s = "") => process.stdout.write(s.endsWith("\n") ? s : s + "\n");
export const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };
export function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
}
export const config = () => ({ ...DEFAULTS, ...readJson(CONFIG, {}) });
export function saveConfig(patch) {
  const c = readJson(CONFIG, {});
  for (const [k, v] of Object.entries(patch)) { if (v === undefined || v === null) delete c[k]; else c[k] = v; }
  writeJson(CONFIG, c);
}
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
export const tail = (s, n) => (s.length > n ? "…" + s.slice(-n) : s);
export const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

// Where the key comes from, in order: environment, this tool's own file, the
// shared ~/.elevenlabs/api_key file.
export function keySources() {
  const list = [];
  if (process.env.ELEVENLABS_API_KEY?.trim()) list.push({ key: process.env.ELEVENLABS_API_KEY.trim(), from: "ELEVENLABS_API_KEY" });
  for (const p of [KEY_FILE, path.join(os.homedir(), ".elevenlabs", "api_key")]) {
    try { const k = fs.readFileSync(p, "utf8").trim(); if (k) list.push({ key: k, from: p.replace(os.homedir(), "~") }); } catch {}
  }
  return list;
}
export const apiKey = () => keySources()[0]?.key || null;

// body: sent as JSON. form: a FormData sent as multipart (fetch sets the boundary).
export async function api(method, url, { key, body, form, timeoutMs = 30_000, raw = false } = {}) {
  const res = await fetch(API + url, {
    method,
    headers: { "xi-api-key": key, ...(body && !form ? { "content-type": "application/json" } : {}) },
    body: form || (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    let detail = await res.text().catch(() => "");
    try { const j = JSON.parse(detail); detail = j.detail?.message || j.detail || detail; } catch {}
    const err = new Error(`ElevenLabs ${res.status}: ${clip(String(typeof detail === "string" ? detail : JSON.stringify(detail)), 300)}`);
    err.status = res.status;
    throw err;
  }
  if (raw) return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

// ---------- models and effort ----------
// Current models only: no dated snapshots, nothing being retired.
export async function listModels(key, agentId, { refresh = false } = {}) {
  const cached = readJson(LLM_CACHE, null);
  if (!refresh && cached && cached.agent_id === agentId && Date.now() - cached.at < 86_400_000) return cached.models;
  const j = await api("GET", `/v1/convai/llm/list?agent_id=${encodeURIComponent(agentId)}`, { key });
  const models = (j.llms || [])
    .filter((m) => !m.is_checkpoint && !m.deprecation_info?.is_deprecated && m.llm !== "custom-llm")
    .map((m) => ({ id: m.llm, efforts: m.available_reasoning_efforts || [], context: m.max_context_limit }));
  writeJson(LLM_CACHE, { agent_id: agentId, at: Date.now(), models });
  return models;
}
export async function agentDefaults(key, agentId) {
  const a = await api("GET", `/v1/convai/agents/${agentId}`, { key });
  const p = a.conversation_config?.agent?.prompt || {};
  return { model: p.llm || null, effort: p.reasoning_effort || null, name: a.name };
}
// Check a model/effort pair against the live list; returns an error message or null.
export async function checkChoice(key, agentId, model, effort) {
  if (!model && !effort) return null;
  let models;
  try { models = await listModels(key, agentId); } catch { return null; } // never block a run on the lookup
  const target = model || (await agentDefaults(key, agentId).catch(() => ({}))).model;
  const m = models.find((x) => x.id === target);
  if (model && !m) return `"${model}" isn't an available model. Run hf-elevenagent to see the list.`;
  if (effort && m && !m.efforts.includes(effort))
    return m.efforts.length ? `${m.id} takes effort ${m.efforts.join(", ")} (not "${effort}").` : `${m.id} has no effort setting.`;
  return null;
}

export const PROVIDERS = [["claude", "Anthropic"], ["gemini", "Google"], ["gpt", "OpenAI"]];
export const providerOf = (id) => (PROVIDERS.find(([p]) => id?.startsWith(p)) || [null, "Open models"])[1];
export const fmtCtx = (n) => (!n ? "" : n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}k`);
export const EFFORT_NOTES = {
  none: "no extra thinking, fastest",
  minimal: "barely any thinking",
  low: "light thinking, the best choice for builds",
  medium: "more careful, but a big build can stall",
  high: "careful, but big builds can time out",
  xhigh: "very thorough; big builds usually time out",
  max: "the most thinking; big builds usually time out",
};
