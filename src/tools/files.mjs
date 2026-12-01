// Project files: list, read, search, write (including drafted files) and edit.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { clip } from "../core.mjs";
import { needWrite, readText, numberLines } from "../project.mjs";

export const order = 10;

const RELATIVE_PATH = { type: "string", description: "Relative file path", required: true };
export const READ_MAX_LINES = 2000;
export const READ_MAX_CHARS = 60_000;

export const definitions = [
  {
    name: "list_files",
    description: "List project files recursively, excluding secrets and dependencies. Paths are project-relative.",
    params: { directory: { type: "string", description: "Directory, default ." } },
  },
  {
    name: "read_file",
    description: "Read UTF-8 project file with numbered lines (number, tab, text). Read before editing.",
    params: {
      path: RELATIVE_PATH,
      start_line: { type: "integer", description: "First line, 1-based" },
      max_lines: { type: "integer", description: `Maximum lines, up to ${READ_MAX_LINES}` },
    },
  },
  {
    name: "search_files",
    description: "Find literal text in project UTF-8 files. Returns file paths and numbered matches.",
    params: {
      text: { type: "string", description: "Literal text, not regex", required: true },
      directory: { type: "string", description: "Directory, default ." },
    },
  },
  {
    name: "write_file",
    description: "Write an entire UTF-8 file. Existing files require overwrite=true; read first. No secret files.",
    params: {
      path: RELATIVE_PATH,
      content: { type: "string", description: "Complete UTF-8 contents", required: true },
      overwrite: { type: "boolean", description: "Allow replacing an existing file" },
    },
  },
  {
    name: "edit_file",
    description: "Replace an exact unique substring in a UTF-8 file. Fails if not found or ambiguous.",
    params: {
      path: RELATIVE_PATH,
      old_text: { type: "string", description: "Exact nonempty existing text, without read_file line numbers", required: true },
      new_text: { type: "string", description: "Replacement text", required: true },
      replace_all: { type: "boolean", description: "Replace all occurrences intentionally" },
    },
  },
  {
    name: "multi_edit",
    description: "Apply several short exact replacements to one UTF-8 file, in order, each on the result of the one before. Writes nothing if any edit fails. Use instead of several edit_file calls on one file.",
    params: {
      path: RELATIVE_PATH,
      edits: {
        type: "array",
        description: "Edits in order; keep each short",
        required: true,
        items: {
          type: "object",
          description: "One replacement",
          properties: {
            old_text: { type: "string", description: "Exact nonempty existing text, without line numbers", required: true },
            new_text: { type: "string", description: "Replacement text", required: true },
            replace_all: { type: "boolean", description: "Replace every occurrence" },
          },
        },
      },
    },
  },
];

// ---------- one writer per file ----------
// The agent often sends several edits to one file in the same turn, and the
// bridge runs them concurrently. Each change to a file runs only after the one
// before it finished, so no edit reads a file another is halfway through writing.
const queues = new Map();
export function withFileLock(abs, fn) {
  const run = (queues.get(abs) || Promise.resolve()).then(fn);
  const settled = run.then(() => {}, () => {});
  queues.set(abs, settled);
  settled.then(() => { if (queues.get(abs) === settled) queues.delete(abs); });
  return run;
}

// Write to a temporary file beside the target, then rename it into place, so a
// reader (another tool, the HyperFrames preview) never sees a half-written file.
let tmpCount = 0;
export async function writeAtomic(abs, content) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.hfe-${process.pid}-${++tmpCount}.tmp`);
  try {
    await fsp.writeFile(tmp, content, "utf8");
    try { await fsp.chmod(tmp, (await fsp.stat(abs)).mode & 0o7777); } catch {} // keep an existing file's permissions
    await fsp.rename(tmp, abs);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// ---------- replacements ----------
const LINE_NUMBER_PREFIX = /^\s*\d+\t/;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Apply one replacement to body. Returns { body, count } or throws an Error the
// agent can act on, explaining why old_text didn't match.
export function replaceIn(body, rel, { old_text, new_text, replace_all = false }) {
  if (typeof old_text !== "string" || !old_text) throw new Error("old_text must be non-empty.");
  if (typeof new_text !== "string") throw new Error("new_text is required.");
  const count = body.split(old_text).length - 1;
  if (count === 0) throw new Error(explainMissing(body, old_text, rel));
  if (count > 1 && !replace_all) {
    const at = [];
    for (let i = body.indexOf(old_text); i >= 0 && at.length < 6; i = body.indexOf(old_text, i + 1)) at.push(lineAt(body, i));
    throw new Error(`old_text appears ${count} times in ${rel} (lines ${at.join(", ")}${count > at.length ? ", …" : ""}); add surrounding text to make it unique or pass replace_all=true.`);
  }
  return { body: replace_all ? body.split(old_text).join(new_text) : body.replace(old_text, () => new_text), count: replace_all ? count : 1 };
}

const lineAt = (body, index) => body.slice(0, index).split("\n").length;

// Why old_text isn't in body, with the nearest real text so the agent can retry
// without another read: line-number prefixes copied from read_file, a match that
// differs only in whitespace, or the lines closest to what it looked for.
export function explainMissing(body, oldText, rel) {
  const lines = body.split("\n");
  const msg = [`old_text was not found in ${rel}.`];
  const oldLines = oldText.split("\n");
  const nonEmpty = oldLines.filter((l) => l.trim());
  if (nonEmpty.length && nonEmpty.filter((l) => LINE_NUMBER_PREFIX.test(l)).length >= Math.ceil(nonEmpty.length / 2)) {
    msg.push(`It starts with read_file's line numbers ("12<tab>"); those are not part of the file. Send the text without them, in new_text too.`);
    const stripped = oldLines.map((l) => l.replace(LINE_NUMBER_PREFIX, "")).join("\n");
    const i = body.indexOf(stripped);
    if (i >= 0) msg.push(`Without the numbers it matches at line ${lineAt(body, i)}.`);
    return msg.join(" ");
  }
  const ws = whitespaceMatch(body, oldText);
  if (ws) {
    msg.push(`${ws.count > 1 ? `${ws.count} places match` : "One place matches"} if spaces, tabs and line breaks are ignored${ws.count > 1 ? "; the first is" : ""} at lines ${ws.start}-${ws.end}. Copy the exact text from there:`);
    msg.push(numberLines(lines.slice(ws.start - 1, ws.end), ws.start, 160));
    return msg.join("\n");
  }
  const near = closestLines(lines, oldLines);
  if (near) {
    msg.push(`The closest text is at lines ${near.start}-${near.end}; it may have changed since you read it:`);
    msg.push(numberLines(lines.slice(near.start - 1, near.end), near.start, 160));
  } else msg.push("Nothing like it is in the file. Read the file again before retrying.");
  return msg.join("\n");
}

// Find oldText in body with every run of whitespace treated as one space.
function whitespaceMatch(body, oldText) {
  const needle = oldText.replace(/\s+/g, " ").trim();
  if (!needle) return null;
  let norm = "";
  const map = []; // norm index → body index
  let inWs = false;
  for (let i = 0; i < body.length; i++) {
    if (/\s/.test(body[i])) { if (!inWs) { norm += " "; map.push(i); inWs = true; } }
    else { norm += body[i]; map.push(i); inWs = false; }
  }
  const first = norm.indexOf(needle);
  if (first < 0) return null;
  let count = 0;
  for (let i = first; i >= 0 && count < 50; i = norm.indexOf(needle, i + 1)) count++;
  return { count, start: lineAt(body, map[first]), end: lineAt(body, map[first + needle.length - 1]) };
}

// The window of the file most like oldText: anchor on the old line that matches
// a file line best, then show as many lines as oldText has, plus one either side.
function closestLines(lines, oldLines) {
  const tokens = (s) => new Set(s.toLowerCase().match(/[a-z0-9_#.-]+/g) || []);
  const fileTokens = lines.map(tokens);
  let best = null;
  oldLines.forEach((ol, oi) => {
    const t = tokens(ol);
    if (t.size === 0) return;
    fileTokens.forEach((ft, li) => {
      if (!ft.size) return;
      let shared = 0;
      for (const w of t) if (ft.has(w)) shared++;
      const score = (2 * shared) / (t.size + ft.size) + (lines[li].trim() === ol.trim() ? 1 : 0);
      if (!best || score > best.score) best = { score, li, oi };
    });
  });
  if (!best || best.score < 0.34) return null;
  const start = Math.max(1, best.li + 1 - best.oi - 1);
  const end = Math.min(lines.length, start + Math.min(oldLines.length, 16) + 1);
  return { start, end };
}

export function tools(project, ctx) {
  // Shared by edit_file and multi_edit: read, apply in order, write once.
  const applyEdits = async (p, edits) => {
    needWrite(project);
    const f = project.resolve(p, { write: true });
    return withFileLock(f.abs, async () => {
      if (!fs.existsSync(f.abs)) throw new Error(`${f.rel} does not exist; use write_file to create it.`);
      let body = readText(f.abs);
      let total = 0;
      edits.forEach((e, i) => {
        try { const r = replaceIn(body, f.rel, e || {}); body = r.body; total += r.count; }
        catch (err) { throw new Error(edits.length > 1 ? `Edit ${i + 1} of ${edits.length} failed, so nothing was written. ${err.message}` : err.message); }
      });
      await writeAtomic(f.abs, body);
      ctx.changed.add(f.rel);
      return { rel: f.rel, total };
    });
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
      run: async ({ path: p, start_line = 1, max_lines = READ_MAX_LINES }) => {
        const f = project.resolveReadable(p);
        const lines = readText(f.abs).split("\n");
        const start = Math.max(1, Math.floor(start_line) || 1);
        const count = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(max_lines) || READ_MAX_LINES));
        // Stop at whichever comes first: the line count or the size budget.
        const slice = [];
        let size = 0;
        for (const l of lines.slice(start - 1, start - 1 + count)) {
          if (slice.length && size + l.length > READ_MAX_CHARS) break;
          slice.push(l); size += l.length + 8;
        }
        const end = start + slice.length - 1;
        const head = `${f.rel} — lines ${start}-${end} of ${lines.length}${end < lines.length ? ` (more: start_line=${end + 1})` : ""}`;
        return head + "\n" + numberLines(slice, start, READ_MAX_CHARS);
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
        needWrite(project);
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
        return withFileLock(f.abs, async () => {
          if (fs.existsSync(f.abs) && !overwrite) throw new Error(`${f.rel} exists; read it first and pass overwrite=true to replace it.`);
          await writeAtomic(f.abs, content);
          ctx.changed.add(f.rel); ctx.drafts.saved.add(f.rel);
          return `Wrote ${f.rel} (${Buffer.byteLength(content)} bytes, ${content.split("\n").length} lines).`;
        });
      },
    },
    edit_file: {
      step: (a) => `Editing ${a.path}`,
      run: async ({ path: p, old_text, new_text, replace_all = false }) => {
        const { rel, total } = await applyEdits(p, [{ old_text, new_text, replace_all }]);
        return `Edited ${rel}: replaced ${plural(total, "occurrence")}.`;
      },
    },
    multi_edit: {
      step: (a) => `Editing ${a.path}${Array.isArray(a.edits) ? ` (${plural(a.edits.length, "change")})` : ""}`,
      run: async ({ path: p, edits }) => {
        if (!Array.isArray(edits) || !edits.length) throw new Error("edits must be a non-empty list of { old_text, new_text }.");
        const { rel, total } = await applyEdits(p, edits);
        return `Edited ${rel}: applied ${plural(edits.length, "edit")}, replaced ${plural(total, "occurrence")}.`;
      },
    },
  };
}
