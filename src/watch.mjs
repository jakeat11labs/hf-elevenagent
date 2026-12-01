// `hf-elevenagent watch`: follow what the agent is doing while HyperFrames runs
// a request. Shows the current (or last) run, then follows new events live, with
// a status line that counts up while the model thinks or a tool runs. Pressing m
// opens the model picker without leaving; the next request uses the new choice.
import fs from "node:fs";
import readline from "node:readline";
import { config, out } from "./core.mjs";
import { ACTIVITY_LOG } from "./activity.mjs";
import { c } from "./tui.mjs";

const tty = process.stdout.isTTY;
const width = () => Math.max(50, Math.min(process.stdout.columns || 90, 120));
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const dur = (ms) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const kfmt = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

function wrap(text, indent, w) {
  const lines = [];
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      if (line && (line + " " + word).length > w - indent.length) { lines.push(line); line = word; }
      else line = line ? line + " " + word : word;
    }
    lines.push(line);
  }
  return lines.map((l) => indent + l);
}

// The line shown between requests: the longest version that fits the window.
// `using` is the model the next request will run on; `keys` says whether the
// keyboard shortcuts are on (they need a real terminal on stdin).
export function idleMessage(room, { using = "", keys = false } = {}) {
  const quit = keys ? "q quit" : "ctrl-c to quit";
  const all = [
    keys && using ? `○ waiting for the next HyperFrames request · ${using}  (m change model · ${quit})` : null,
    keys && using ? `○ waiting · ${using}  (m change model · ${quit})` : null,
    keys ? `○ waiting for a request…  (m model · ${quit})` : null,
    `○ waiting for the next HyperFrames request…  (${quit})`,
    `○ waiting for a request…  (${quit})`,
    "○ waiting…",
  ].filter(Boolean);
  return all.find((m) => m.length <= room) || all.at(-1).slice(0, Math.max(0, room));
}
const usingNow = () => { try { const cfg = config(); return cfg.model ? `${cfg.model}${cfg.effort ? " " + cfg.effort : ""}` : "agent default"; } catch { return ""; } };

export async function watch(argv) {
  const once = argv.includes("--once");
  let pos = 0;
  let text = "";
  try { text = fs.readFileSync(ACTIVITY_LOG, "utf8"); } catch {}
  const lines = text.split("\n").filter(Boolean);
  pos = Buffer.byteLength(text);

  // Replay the latest run so a watcher opened mid-request catches up.
  let startIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].includes('"type":"start"')) { startIdx = i; break; } }
  const replay = startIdx >= 0 ? lines.slice(startIdx).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];

  const run = { id: null, start: 0, pending: new Map(), lastEvent: 0, active: false, model: "", pid: 0 };
  // The status line is redrawn in place. A line wider than the window would wrap,
  // and each redraw would then push a copy up the screen, so it is cut to fit,
  // drawn with line-wrap off, and left alone while it hasn't changed.
  let statusShown = false;
  let lastStatus = "";
  const cols = () => Math.max(8, process.stdout.columns || 90);
  const clearStatus = () => { if (tty && statusShown) { process.stdout.write("\r\x1b[K"); statusShown = false; lastStatus = ""; } };
  const print = (s) => { clearStatus(); out(s); };
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  const keysOn = tty && process.stdin.isTTY; // m and q work only with a real keyboard
  let using = usingNow();
  let picking = false; // the model picker has the screen
  const drawStatus = () => {
    if (!tty) return;
    if (run.active && run.pid && !alive(run.pid)) { run.active = false; print("  " + c.yellow("! the bridge stopped without finishing (HyperFrames may have cancelled it)")); }
    const room = cols() - 3; // two spaces of indent, and the last column stays empty
    let s, key;
    if (run.active) {
      const now = Date.now();
      const tools = [...run.pending.values()];
      const doing = tools.length
        ? `${tools.length > 1 ? tools.length + " tools: " : ""}${tools.map((t) => t.step).join(", ")} · ${dur(now - Math.min(...tools.map((t) => t.t)))}`
        : `${run.model} is thinking · ${dur(now - run.lastEvent)}`;
      const full = ` · total ${dur(now - run.start)}`;
      const total = full.length + 12 <= room ? full : "";
      const left = Math.max(1, room - 2 - total.length); // the spinner and a space come first
      const spin = frames[frame++ % frames.length];
      s = `  ${c.accent(spin)} ${c.gray(doing.length > left ? doing.slice(0, left - 1) + "…" : doing)}${c.faint(total)}`;
      key = s;
    } else {
      const msg = idleMessage(room, { using, keys: keysOn });
      s = `  ${c.faint(msg)}`;
      key = "idle:" + msg;
    }
    if (statusShown && key === lastStatus) return; // nothing new to draw
    process.stdout.write("\r\x1b[K\x1b[?7l" + s + "\x1b[?7h");
    statusShown = true;
    lastStatus = key;
  };
  if (tty) process.stdout.on("resize", () => { lastStatus = ""; });

  const handle = (e, live) => {
    run.lastEvent = e.t;
    switch (e.type) {
      case "start": {
        run.id = e.run; run.start = e.t; run.pending.clear(); run.active = true; run.pid = e.pid; run.model = `${e.model}${e.effort ? " · " + e.effort : ""}`;
        print("");
        print(c.accentBold("◆ ") + c.bold(e.project) + c.gray(`   ${clock(e.t)}   ${run.model}`));
        for (const l of wrap(`“${e.request.replace(/\s+/g, " ").slice(0, 280)}${e.request.length > 280 ? "…" : ""}”`, "  ", width())) print(c.gray(l));
        break;
      }
      case "connected": print(c.faint(`  ${clock(e.t)}  connected · ${e.conversation_id}`)); break;
      case "retry": print(c.yellow(`  ${clock(e.t)}  ↻ model didn't answer (${e.why}); retrying`)); break;
      case "resume": print(c.yellow(`  ${clock(e.t)}  ↻ model stopped partway (${e.why}); picking up where it left off`)); break;
      case "tool": run.pending.set(e.id, { step: e.step, t: e.t, quiet: e.quiet }); break;
      case "tool_done": {
        const p = run.pending.get(e.id); run.pending.delete(e.id);
        if (p?.quiet) {
          const st = /"status":"(\w+)"/.exec(e.summary || "")?.[1];
          if (st && st !== "running") print(`  ${c.faint(clock(e.t))}  ${st === "succeeded" ? c.green("✓ render finished") : c.red("✗ render " + st)}`);
          break;
        }
        const step = p?.step || e.name;
        const detail = !e.ok ? c.red(e.summary.replace(/^Error: /, "")) : /^(Wrote|Edited|Saved|hyperframes)/.test(e.summary) ? c.gray(e.summary) : "";
        print(`  ${c.faint(clock(e.t))}  ${e.ok ? c.green("✓") : c.red("✗")} ${step}${c.faint("  " + dur(e.ms))}${detail ? "  " + detail : ""}`);
        break;
      }
      case "draft": print(c.faint(`  ${clock(e.t)}  ✎ drafted ${e.path} (${e.lines} lines)`)); break;
      case "plan": {
        // The agent's plan, written in its reply before a long build; the bridge shows only its first line.
        print(c.faint(`  ${clock(e.t)}  `) + c.accent("▸ plan"));
        const lines = String(e.text || "").split("\n");
        for (const l of lines.slice(0, 40)) for (const w of wrap(l, "    ", width())) print(c.gray(w));
        if (lines.length > 40) print(c.faint(`    … ${lines.length - 40} more lines`));
        break;
      }
      case "nudge": print(c.yellow(`  ${clock(e.t)}  ↻ the reply was only a plan; asked the agent to carry it out`)); break;
      case "say":
        print("");
        for (const l of wrap(e.text, "  │ ", width())) print(c.accent("  │ ") + l.slice(4));
        print("");
        break;
      case "context": run.context = e; break;
      case "error": print(c.red(`  ${clock(e.t)}  ✗ ${e.text}`)); break;
      case "end": {
        run.active = false; run.pending.clear();
        using = usingNow(); // it may have been changed from another window
        const bits = [dur(Math.round((e.seconds || 0) * 1000))];
        if (e.tool_calls != null) bits.push(`${e.tool_calls} tool call${e.tool_calls === 1 ? "" : "s"}`);
        if (e.files_changed?.length) bits.push(`${e.files_changed.length} file${e.files_changed.length === 1 ? "" : "s"} changed`);
        if (e.credits != null) bits.push(`${e.credits} credits`);
        if (e.backup?.length) bits.push(`backup ${e.backup.join(", ")} stepped in`);
        if (e.resumes) bits.push(`resumed ${e.resumes}×`);
        if (run.context?.tokens) bits.push(`context ${kfmt(run.context.tokens)} / ${kfmt(run.context.limit)}`);
        const ok = !e.error && ["complete", "idle", "closed"].includes(e.reason);
        print((ok ? c.green("  ✓ done") : c.red(`  ✗ ${e.reason === "stopped" ? "stopped" : "failed"}`)) + c.gray("  " + bits.join(" · ")));
        if (e.error) for (const l of wrap(e.error, "    ", width())) print(c.red(l));
        if (e.files_changed?.length) print(c.faint("    " + e.files_changed.slice(0, 8).join(", ") + (e.files_changed.length > 8 ? ", …" : "")));
        break;
      }
    }
  };

  if (!replay.length) print(c.gray("No HyperFrames requests yet."));
  for (const e of replay) handle(e, false);
  // A replayed run that never ended but whose bridge is gone was cancelled.
  if (run.active && run.pid && !alive(run.pid)) { run.active = false; print("  " + c.yellow("! that run stopped without finishing")); }
  if (once || !tty && !argv.includes("--follow")) return 0;

  let partial = "";
  const poll = () => {
    let size = 0;
    try { size = fs.statSync(ACTIVITY_LOG).size; } catch { return; }
    if (size < pos) pos = 0; // the log was rotated
    if (size === pos) return;
    const fd = fs.openSync(ACTIVITY_LOG, "r");
    const buf = Buffer.alloc(size - pos);
    fs.readSync(fd, buf, 0, buf.length, pos);
    fs.closeSync(fd);
    pos = size;
    const chunk = partial + buf.toString("utf8");
    const parts = chunk.split("\n");
    partial = parts.pop();
    for (const l of parts) { if (!l) continue; try { handle(JSON.parse(l), true); } catch {} }
  };
  const restore = () => {
    clearStatus(); process.stdout.write("\x1b[?7h\x1b[?25h");
    if (keysOn) try { process.stdin.setRawMode(false); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", restore); process.on("SIGTERM", restore);
  if (tty) process.stdout.write("\x1b[?25l");

  // Keys: m opens the model picker on its own screen (the log stays where it was
  // and catches up afterwards), q or ctrl-c quits. Raw mode is what lets a single
  // key through, and it also means ctrl-c arrives here as a key, not a signal.
  const listen = () => { try { process.stdin.setRawMode(true); } catch {} process.stdin.resume(); process.stdout.write("\x1b[?25l"); };
  const changeModel = async () => {
    picking = true;
    clearStatus();
    const before = using;
    try { await (await import("./picker.mjs")).pick(); } catch (e) { out(c.red("✗ ") + e.message); }
    using = usingNow();
    listen(); // the picker hands the keyboard back in its normal mode
    picking = false;
    if (run.active && using !== before) print(c.faint("  The request running now keeps its model. The next one uses the new choice."));
  };
  if (keysOn) {
    readline.emitKeypressEvents(process.stdin);
    listen();
    process.stdin.on("keypress", (str, key = {}) => {
      if (picking) return; // the picker is reading the keys
      if ((key.ctrl && key.name === "c") || str === "q") return restore();
      if (str === "m" || str === "M") changeModel();
    });
  }
  setInterval(() => { if (picking) return; poll(); drawStatus(); }, 120);
  return new Promise(() => {});
}
