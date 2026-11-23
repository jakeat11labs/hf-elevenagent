// The agent's client tools, carried out inside the project folder HyperFrames
// started us in: files, checks, renders and ElevenLabs audio generation.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { api, out, clip, tail, stripAnsi, sleep } from "./core.mjs";

const SKIP_DIRS = new Set(["node_modules", ".git", ".hyperframes", ".cache", ".next", "dist", ".DS_Store"]);
const SECRET_RE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_rsa.*|\.npmrc|credentials\.json)$/i;
export const CHECKS = ["lint", "check", "timeline", "inspect"];
const TOOL_BUDGET_MS = 110_000; // the agent waits 120s for each client tool

// ---------- project sandbox ----------
export class Project {
  constructor(root, { readOnly, guidePaths }) {
    this.root = root;
    this.readOnly = readOnly;
    this.guidePaths = guidePaths; // absolute .md files the request named
    this.skillRoots = [path.join(os.homedir(), ".claude", "skills"), path.join(os.homedir(), ".agents", "skills")];
    // HyperFrames' own bundled guides are read-only reference material too.
    this.guideRoots = [...this.skillRoots, path.join(os.homedir(), "Library", "Application Support", "HyperFrames", "guides")];
  }
  inside(abs) { return abs === this.root || abs.startsWith(this.root + path.sep); }
  // Resolve a project-relative path; follows symlinks of existing parents.
  resolve(p, { write = false } = {}) {
    if (typeof p !== "string" || !p.trim()) throw new Error("A relative path is required.");
    if (path.isAbsolute(p)) throw new Error("Use a project-relative path, not an absolute one.");
    const abs = path.resolve(this.root, p);
    let probe = abs;
    while (!fs.existsSync(probe) && probe !== this.root) probe = path.dirname(probe);
    const real = path.join(fs.realpathSync(probe), path.relative(probe, abs));
    if (!this.inside(real)) throw new Error(`${p} is outside the project.`);
    const rel = path.relative(this.root, real).split(path.sep).join("/");
    if (SECRET_RE.test(rel)) throw new Error(`${p} looks like a secrets file; it is off limits.`);
    if (write && rel.split("/").some((seg) => SKIP_DIRS.has(seg))) throw new Error(`${p} is inside a protected folder.`);
    return { abs: real, rel: rel || "." };
  }
  // read_file also accepts @reference/ guides and installed Markdown guide paths.
  resolveReadable(p) {
    if (typeof p === "string" && p.startsWith("@reference/")) {
      const sub = p.slice("@reference/".length);
      if (!sub.endsWith(".md") || sub.includes("..")) throw new Error("Only Markdown guides can be read from @reference/.");
      for (const r of this.skillRoots) {
        const abs = path.join(r, sub);
        if (fs.existsSync(abs)) return { abs, rel: p };
      }
      throw new Error(`No guide at ${p}.`);
    }
    if (typeof p === "string" && path.isAbsolute(p)) {
      const abs = path.resolve(p); // not realpath: installed skills are often symlinks
      const ok = abs.endsWith(".md") && (this.guidePaths.has(abs) || this.guideRoots.some((r) => abs.startsWith(r + path.sep)));
      if (!ok) throw new Error("Absolute paths are limited to Markdown guides: the ones named in the request, installed skills, and HyperFrames' own guides.");
      if (!fs.existsSync(abs)) throw new Error(`No guide at ${p}.`);
      return { abs, rel: p };
    }
    return this.resolve(p);
  }
  walk(dirAbs, onFile, limit = 4000) {
    let n = 0;
    const stack = [dirAbs];
    while (stack.length && n < limit) {
      const d = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const abs = path.join(d, e.name);
        const rel = path.relative(this.root, abs).split(path.sep).join("/");
        if (SECRET_RE.test(rel)) continue;
        if (e.isDirectory()) stack.push(abs);
        else if (e.isFile()) { n++; if (onFile(abs, rel) === false) return; }
      }
    }
  }
}

function readText(abs) {
  const st = fs.statSync(abs);
  if (st.size > 3_000_000) throw new Error("File is too large to read as text.");
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error("File is binary, not UTF-8 text.");
  return buf.toString("utf8");
}

// ---------- commands (checks and renders) ----------
function runCommand(args, cwd, { timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn("npx", ["--yes", "hyperframes", ...args], {
      cwd, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGTERM"); } catch {} text += "\n[stopped: took longer than the tool time limit]"; }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, text: `Could not start npx: ${e.message}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, text: stripAnsi(text) }); });
  });
}

const renders = new Map();
function startRender(cwd) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const output = `renders/${path.basename(cwd).replace(/[^\w.-]+/g, "-")}_${stamp}.mp4`;
  const id = "render-" + stamp;
  const job = { id, output, status: "running", code: null, log: "", started: Date.now() };
  const child = spawn("npx", ["--yes", "hyperframes", "render", "--output", output], {
    cwd, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  job.child = child;
  child.stdout.on("data", (d) => (job.log = tail(job.log + d, 20_000)));
  child.stderr.on("data", (d) => (job.log = tail(job.log + d, 20_000)));
  child.on("error", (e) => { job.status = "failed"; job.code = 127; job.log += `\nCould not start npx: ${e.message}`; });
  child.on("close", (code) => { job.code = code ?? 1; job.status = job.code === 0 ? "succeeded" : "failed"; });
  renders.set(id, job);
  return job;
}
export function stopRenders() { for (const j of renders.values()) if (j.status === "running") try { process.kill(-j.child.pid, "SIGTERM"); } catch {} }

// ---------- asset generation ----------
function assetTarget(project, output) {
  if (typeof output !== "string" || !/^assets\/[\w.\-\/ ]+\.mp3$/i.test(output)) throw new Error("output must be a new file like assets/NAME.mp3.");
  const t = project.resolve(output, { write: true });
  if (fs.existsSync(t.abs)) throw new Error(`${output} already exists; choose a new filename.`);
  return t;
}
function mp3Seconds(abs) {
  return new Promise((resolve) => {
    const p = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", abs], { stdio: ["ignore", "pipe", "ignore"] });
    let s = ""; p.stdout.on("data", (d) => (s += d));
    p.on("error", () => resolve(null));
    p.on("close", () => { const v = parseFloat(s); resolve(Number.isFinite(v) ? Math.round(v * 100) / 100 : null); });
  });
}
// Character timings from ElevenLabs → [{ text, start, end }] per word.
function wordTimings(al) {
  if (!al?.characters?.length) return [];
  const words = [];
  let cur = null;
  al.characters.forEach((ch, i) => {
    const s = al.character_start_times_seconds[i], e = al.character_end_times_seconds[i];
    if (/\s/.test(ch)) { if (cur) { words.push(cur); cur = null; } return; }
    if (!cur) cur = { text: "", start: s, end: e };
    cur.text += ch; cur.end = e;
  });
  if (cur) words.push(cur);
  return words.map((w) => ({ text: w.text, start: Math.round(w.start * 1000) / 1000, end: Math.round(w.end * 1000) / 1000 }));
}

async function saveAudio(target, buf) {
  await fsp.mkdir(path.dirname(target.abs), { recursive: true });
  await fsp.writeFile(target.abs, buf);
  const secs = await mp3Seconds(target.abs);
  return `Saved ${target.rel} (${(buf.length / 1024).toFixed(0)} KB${secs ? `, ${secs}s long` : ""}).`;
}

// ---------- drafted files ----------
// Files the agent writes in its reply text as ```lang file=path blocks.
export class Drafts {
  constructor() { this.blocks = new Map(); this.saved = new Set(); this.waiters = new Map(); }
  static norm(p) { return String(p).trim().replace(/^["']|["']$/g, "").replace(/^\.\//, ""); }
  // Pull drafted blocks out of a reply; returns the reply with each block replaced by a short note.
  take(text) {
    const found = [];
    const shown = text.replace(/```[^\n`]*?\bfile=("[^"]+"|'[^']+'|[^\s`]+)[^\n]*\n([\s\S]*?)\n?```/g, (_, p, body) => {
      const rel = Drafts.norm(p);
      this.blocks.set(rel, body.endsWith("\n") ? body : body + "\n");
      this.saved.delete(rel);
      found.push({ rel, lines: body.split("\n").length });
      for (const w of this.waiters.get(rel) || []) w();
      this.waiters.delete(rel);
      return "";
    });
    return { shown, found };
  }
  wait(rel, ms) {
    if (this.blocks.has(rel)) return Promise.resolve(this.blocks.get(rel));
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.blocks.get(rel) ?? null), ms);
      const list = this.waiters.get(rel) || [];
      list.push(() => { clearTimeout(t); resolve(this.blocks.get(rel)); });
      this.waiters.set(rel, list);
    });
  }
  unsaved() { return [...this.blocks.keys()].filter((r) => !this.saved.has(r)); }
}

// ---------- the agent's client tools ----------
export function makeTools(project, ctx) {
  const needWrite = () => { if (project.readOnly) throw new Error("Read-only mode: writes and commands are not allowed."); };
  const needAssets = () => {
    if (!ctx.assets) throw new Error("Asset tools are off on this computer. The user can turn them on by running: hf-elevenagent assets on");
  };
  return {
    list_files: {
      step: (a) => `Listing ${a.directory && a.directory !== "." ? a.directory : "files"}`,
      run: async ({ directory = "." }) => {
        const d = project.resolve(directory);
        const files = [];
        project.walk(d.abs, (abs, rel) => { files.push(rel); if (files.length >= 1500) return false; });
        return files.length ? files.join("\n") + (files.length >= 1500 ? "\n[list truncated at 1500 files]" : "") : "(no files)";
      },
    },
    read_file: {
      step: (a) => `Reading ${a.path}`,
      run: async ({ path: p, start_line = 1, max_lines = 400 }) => {
        const f = project.resolveReadable(p);
        const lines = readText(f.abs).split("\n");
        const start = Math.max(1, Math.floor(start_line) || 1);
        const count = Math.min(400, Math.max(1, Math.floor(max_lines) || 400));
        const slice = lines.slice(start - 1, start - 1 + count);
        const end = start + slice.length - 1;
        const head = `${f.rel} — lines ${start}-${end} of ${lines.length}${end < lines.length ? ` (more: start_line=${end + 1})` : ""}`;
        return head + "\n" + slice.map((l, i) => `${start + i}\t${l}`).join("\n");
      },
    },
    search_files: {
      step: (a) => `Searching: ${clip(String(a.text ?? ""), 60)}`,
      run: async ({ text, directory = "." }) => {
        if (typeof text !== "string" || !text) throw new Error("text is required.");
        const d = project.resolve(directory);
        const hits = [];
        project.walk(d.abs, (abs, rel) => {
          let body; try { if (fs.statSync(abs).size > 1_000_000) return; body = readText(abs); } catch { return; }
          if (!body.includes(text)) return;
          body.split("\n").forEach((line, i) => { if (line.includes(text) && hits.length < 200) hits.push(`${rel}:${i + 1}: ${clip(line.trim(), 240)}`); });
          if (hits.length >= 200) return false;
        });
        return hits.length ? hits.join("\n") + (hits.length >= 200 ? "\n[stopped at 200 matches]" : "") : `No matches for "${text}".`;
      },
    },
    write_file: {
      step: (a) => `Writing ${a.path}`,
      run: async ({ path: p, content, overwrite = false }) => {
        needWrite();
        if (typeof content !== "string") throw new Error("content is required.");
        const f = project.resolve(p, { write: true });
        // content "@draft": take the file from the agent's reply text, where it
        // wrote it as a fenced block tagged file=<path>. Long tool arguments time
        // out on ElevenLabs; reply text streams without that limit.
        if (content.trim() === "@draft") {
          const draft = await ctx.drafts.wait(f.rel, 15_000);
          if (draft == null) throw new Error(`No drafted block for ${f.rel} in your reply. Put the full file in your reply as one fenced block whose info string includes file=${f.rel}, then call write_file again with content "@draft".`);
          content = draft;
        }
        if (fs.existsSync(f.abs) && !overwrite) throw new Error(`${f.rel} exists; read it first and pass overwrite=true to replace it.`);
        await fsp.mkdir(path.dirname(f.abs), { recursive: true });
        await fsp.writeFile(f.abs, content, "utf8");
        ctx.changed.add(f.rel); ctx.drafts.saved.add(f.rel);
        return `Wrote ${f.rel} (${Buffer.byteLength(content)} bytes, ${content.split("\n").length} lines).`;
      },
    },
    edit_file: {
      step: (a) => `Editing ${a.path}`,
      run: async ({ path: p, old_text, new_text, replace_all = false }) => {
        needWrite();
        if (typeof old_text !== "string" || !old_text) throw new Error("old_text must be non-empty.");
        if (typeof new_text !== "string") throw new Error("new_text is required.");
        const f = project.resolve(p, { write: true });
        const body = readText(f.abs);
        const count = body.split(old_text).length - 1;
        if (count === 0) throw new Error(`old_text was not found in ${f.rel}.`);
        if (count > 1 && !replace_all) throw new Error(`old_text appears ${count} times in ${f.rel}; add surrounding text to make it unique or pass replace_all=true.`);
        await fsp.writeFile(f.abs, replace_all ? body.split(old_text).join(new_text) : body.replace(old_text, () => new_text), "utf8");
        ctx.changed.add(f.rel);
        return `Edited ${f.rel}: replaced ${replace_all ? count : 1} occurrence${(replace_all ? count : 1) === 1 ? "" : "s"}.`;
      },
    },
    run_check: {
      step: (a) => `Running check: ${a.name}`,
      run: async ({ name }) => {
        needWrite();
        if (!CHECKS.includes(name)) throw new Error(`Unknown check "${name}". Available: ${CHECKS.join(", ")}.`);
        const { code, text } = await runCommand([name], project.root, { timeoutMs: TOOL_BUDGET_MS - 5_000 });
        return `hyperframes ${name} exit code ${code}\n${tail(text.trim(), 12_000)}`;
      },
    },
    start_render: {
      step: () => "Starting render",
      run: async () => {
        needWrite();
        const job = startRender(project.root);
        ctx.renderOutputs.push(job.output);
        return JSON.stringify({ job_id: job.id, status: job.status, output: job.output });
      },
    },
    render_status: {
      step: null, // polled often; stay quiet
      run: async ({ job_id, wait_seconds = 5 }) => {
        const job = renders.get(job_id);
        if (!job) throw new Error(`No render job ${job_id} in this conversation.`);
        const until = Date.now() + Math.min(5, Math.max(0, Number(wait_seconds) || 0)) * 1000;
        while (job.status === "running" && Date.now() < until) await sleep(250);
        if (job.status !== "running" && !job.reported) {
          job.reported = true;
          out(job.status === "succeeded" ? `› Render finished: ${job.output}` : `› Render failed (exit ${job.code})`);
        }
        return JSON.stringify({
          job_id, status: job.status, exit_code: job.code, output: job.output,
          elapsed_seconds: Math.round((Date.now() - job.started) / 1000), log_tail: tail(stripAnsi(job.log).trim(), 3_000),
        });
      },
    },
    list_voices: {
      step: (a) => `Looking up voices${a.search ? `: ${a.search}` : ""}`,
      run: async ({ search }) => {
        needAssets();
        const q = new URLSearchParams({ page_size: "20", ...(search ? { search } : {}) });
        const j = await api("GET", `/v2/voices?${q}`, { key: ctx.key });
        const rows = (j.voices || []).map((v) => {
          const l = v.labels || {};
          const desc = [l.gender, l.age, l.accent, l.descriptive || l.description, l.use_case || l.use_case].filter(Boolean).join(", ");
          return `${v.voice_id} | ${v.name}${v.category ? ` (${v.category})` : ""}${desc ? ` | ${desc}` : ""}`;
        });
        return rows.length ? rows.join("\n") : "No voices matched.";
      },
    },
    create_speech: {
      step: (a) => `Generating narration → ${a.output}`,
      run: async ({ text, voice_id, output }) => {
        needWrite(); needAssets();
        if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new Error("text must be 1–2000 characters.");
        if (typeof voice_id !== "string" || !voice_id) throw new Error("voice_id is required (from list_voices).");
        const t = assetTarget(project, output);
        // With timestamps, so the narration comes with each word's timing for
        // captions and for landing visuals on the words.
        const j = await api("POST", `/v1/text-to-speech/${encodeURIComponent(voice_id)}/with-timestamps?output_format=mp3_44100_128`, {
          key: ctx.key, body: { text, model_id: ctx.cfg.tts_model }, timeoutMs: TOOL_BUDGET_MS,
        });
        const buf = Buffer.from(j.audio_base64 || "", "base64");
        if (!buf.length) throw new Error("ElevenLabs returned no audio.");
        ctx.changed.add(t.rel); ctx.generated.push(t.rel);
        const saved = await saveAudio(t, buf);
        const words = wordTimings(j.alignment || j.normalized_alignment);
        if (!words.length) return saved;
        const wt = project.resolve(t.rel.replace(/\.mp3$/i, ".words.json"), { write: true });
        await fsp.writeFile(wt.abs, JSON.stringify({ audio: t.rel, words }, null, 1));
        ctx.changed.add(wt.rel);
        const preview = words.slice(0, 6).map((w) => `${w.text}@${w.start}`).join(" ");
        return `${saved} Word timings (seconds) for ${words.length} words saved to ${wt.rel}; read it to time captions or visuals. First words: ${preview}${words.length > 6 ? " …" : ""}`;
      },
    },
    create_sound_effect: {
      step: (a) => `Generating sound effect → ${a.output}`,
      run: async ({ text, duration_seconds, loop = false, output }) => {
        needWrite(); needAssets();
        const d = Number(duration_seconds);
        if (!(d >= 0.5 && d <= 30)) throw new Error("duration_seconds must be 0.5–30.");
        if (typeof text !== "string" || !text.trim()) throw new Error("text is required.");
        const t = assetTarget(project, output);
        const buf = await api("POST", "/v1/sound-generation?output_format=mp3_44100_128", {
          key: ctx.key, body: { text, duration_seconds: d, loop: !!loop }, timeoutMs: TOOL_BUDGET_MS, raw: true,
        });
        ctx.changed.add(t.rel); ctx.generated.push(t.rel);
        return saveAudio(t, buf);
      },
    },
    create_music: {
      step: (a) => `Generating music (${a.duration_seconds}s) → ${a.output}`,
      run: async ({ text, duration_seconds, instrumental = true, output }) => {
        needWrite(); needAssets();
        const d = Number(duration_seconds);
        if (!(d >= 3 && d <= 120)) throw new Error("duration_seconds must be 3–120.");
        if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new Error("text must be 1–2000 characters.");
        const t = assetTarget(project, output);
        const buf = await api("POST", "/v1/music?output_format=mp3_44100_128", {
          key: ctx.key, body: { prompt: text, music_length_ms: Math.round(d * 1000), model_id: ctx.cfg.music_model, force_instrumental: instrumental !== false },
          timeoutMs: TOOL_BUDGET_MS, raw: true,
        });
        ctx.changed.add(t.rel); ctx.generated.push(t.rel);
        return saveAudio(t, buf);
      },
    },
  };
}

