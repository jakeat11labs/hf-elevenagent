// A tiny terminal UI kit: colours, a header card, scrolling pick lists with
// filtering, text input and a spinner. No dependencies.
import readline from "node:readline";

const useColor = !process.env.NO_COLOR && process.stdout.isTTY;
const esc = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  bold: esc("1"), dim: esc("2"), italic: esc("3"),
  accent: esc("38;5;183"), accentBold: esc("1;38;5;183"),
  green: esc("38;5;114"), yellow: esc("38;5;221"), red: esc("38;5;203"), gray: esc("38;5;245"), faint: esc("38;5;240"),
  selBg: esc("48;5;236"),
  anthropic: esc("38;5;209"), google: esc("38;5;75"), openai: esc("38;5;114"), other: esc("38;5;250"),
};
export const providerColor = (p) => ({ Anthropic: c.anthropic, Google: c.google, OpenAI: c.openai }[p] || c.other);
export const visibleLen = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
export const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
export function pad(s, w) {
  const v = visibleLen(s);
  if (v <= w) return s + " ".repeat(w - v);
  return strip(s).slice(0, Math.max(0, w - 1)) + "…";
}
export const cols = () => Math.max(40, Math.min(process.stdout.columns || 80, 110));
export const rows = () => process.stdout.rows || 24;

// Rounded card: a title on the left, a tag on the right, then body lines.
export function card(title, tag = "", body = []) {
  const w = cols() - 2;
  const inner = w - 4;
  const top = c.faint("╭" + "─".repeat(w - 2) + "╮");
  const bottom = c.faint("╰" + "─".repeat(w - 2) + "╯");
  const line = (s) => c.faint("│") + "  " + pad(s, inner - 1) + " " + c.faint("│");
  const head = c.accentBold("◆ ") + c.bold(title);
  const headLine = tag ? head + " ".repeat(Math.max(1, inner - 1 - visibleLen(head) - visibleLen(tag))) + c.gray(tag) : head;
  return [top, line(headLine), ...body.map(line), bottom];
}
export const rule = () => c.faint("─".repeat(cols() - 2));
export const keys = (pairs) => "  " + pairs.map(([k, v]) => c.accent(k) + " " + c.gray(v)).join(c.faint("   "));

// ---------- full-screen session ----------
let active = 0;
function enter() {
  if (active++ > 0) return;
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write("\x1b[?1049h\x1b[?25l");
}
function leave() {
  if (--active > 0) return;
  process.stdout.write("\x1b[?25h\x1b[?1049l");
  if (process.stdin.isTTY) try { process.stdin.setRawMode(false); } catch {}
  process.stdin.pause();
}
export function session(fn) {
  enter();
  const restore = () => { active = 1; leave(); };
  process.once("exit", restore);
  return Promise.resolve(fn()).finally(() => { process.removeListener("exit", restore); leave(); });
}
const paint = (lines) => process.stdout.write("\x1b[H\x1b[2J" + lines.join("\n"));

function loop(render, onKey) {
  return new Promise((resolve) => {
    const handler = (str, key = {}) => {
      if (key.ctrl && key.name === "c") { cleanup(); resolve(null); process.stdout.write("\x1b[?25h\x1b[?1049l"); process.exit(130); }
      const r = onKey(str, key);
      if (r && r.done) { cleanup(); resolve(r.value); } else paint(render());
    };
    const onResize = () => paint(render());
    const cleanup = () => { process.stdin.removeListener("keypress", handler); process.stdout.removeListener("resize", onResize); };
    process.stdin.on("keypress", handler);
    process.stdout.on("resize", onResize);
    paint(render());
  });
}

// ---------- pick list ----------
// items: [{ value, label, detail, group, groupColor, note, marked }]
// Returns the chosen value, or undefined on escape.
export function pickList({ header = [], items, initial = 0, filterable = false, hint = [], emptyText = "nothing matches", footer = [] }) {
  let filter = "", idx = Math.max(0, initial), top = 0;
  const visible = () => {
    if (!filter) return items;
    const f = filter.toLowerCase();
    return items.filter((it) => `${it.label} ${it.group || ""} ${strip(it.detail || "")}`.toLowerCase().includes(f));
  };
  const render = () => {
    const list = visible();
    idx = Math.min(idx, Math.max(0, list.length - 1));
    const lines = [...header, ""];
    if (filterable) {
      const count = c.gray(`${list.length} of ${items.length}`);
      const left = filter ? "  " + c.accent("⌕ ") + filter + c.accent("▏") : "  " + c.faint("⌕ type to filter");
      lines.push(left + " ".repeat(Math.max(1, cols() - 3 - visibleLen(left) - visibleLen(count))) + count, "");
    }
    // Build display rows with group headings, then scroll to keep the cursor in view.
    const display = [];
    let lastGroup;
    list.forEach((it, i) => {
      if (it.group && it.group !== lastGroup) { if (display.length) display.push({ blank: true }); display.push({ heading: it.group, color: it.groupColor }); lastGroup = it.group; }
      display.push({ item: it, i });
    });
    const height = Math.max(4, rows() - lines.length - 4 - footer.length);
    const cursorRow = display.findIndex((d) => d.i === idx);
    if (cursorRow < top) top = Math.max(0, cursorRow - 1);
    if (cursorRow >= top + height) top = cursorRow - height + 1;
    if (idx === 0) top = 0;
    if (!list.length) lines.push("  " + c.gray(emptyText));
    const w = cols() - 2;
    for (const d of display.slice(top, top + height)) {
      if (d.blank) lines.push("");
      else if (d.heading) lines.push("  " + (d.color || c.gray)(c.bold(d.heading.toUpperCase())));
      else {
        const it = d.item, sel = d.i === idx;
        const pointer = sel ? c.accentBold("❯") : " ";
        const label = sel ? c.bold(it.label) : it.label;
        const mark = it.marked ? "  " + c.green("● " + (it.marked === true ? "in use" : it.marked)) : "";
        let row = ` ${pointer} ${pad(label, it.labelWidth || 24)} ${it.detail || ""}${mark}`;
        row = pad(row, w);
        lines.push(sel ? c.selBg(row) : row);
      }
    }
    const more = display.length - (top + height);
    lines.push(more > 0 ? c.faint(`    ↓ ${more} more`) : "");
    lines.push(...footer, rule(), keys(hint.length ? hint : [["↑↓", "move"], ...(filterable ? [["type", "filter"]] : []), ["⏎", "choose"], ["esc", "back"]]));
    return lines;
  };
  return loop(render, (str, key) => {
    const list = visible();
    switch (key.name) {
      case "up": idx = idx > 0 ? idx - 1 : list.length - 1; return;
      case "down": idx = idx < list.length - 1 ? idx + 1 : 0; return;
      case "pageup": idx = Math.max(0, idx - 10); return;
      case "pagedown": idx = Math.min(list.length - 1, idx + 10); return;
      case "home": idx = 0; return;
      case "end": idx = list.length - 1; return;
      case "return": return list[idx] ? { done: true, value: list[idx].value } : undefined;
      case "escape": if (filter) { filter = ""; idx = 0; return; } return { done: true, value: undefined };
      case "backspace": if (filterable) { filter = filter.slice(0, -1); idx = 0; } return;
    }
    if (filterable && str && str.length === 1 && /[\w.\- ]/.test(str) && !key.ctrl && !key.meta) { filter += str; idx = 0; }
  });
}

// ---------- text input ----------
export function textInput({ header = [], label, mask = false, hint, validate }) {
  let value = "", error = "";
  const render = () => {
    const shown = mask ? "•".repeat(Math.min(value.length, 48)) : value;
    return [...header, "", "  " + c.bold(label), "", "  " + c.accent("› ") + shown + c.accent("▏"), "",
      error ? "  " + c.red(error) : hint ? "  " + c.gray(hint) : "", "", rule(), keys([["⏎", "continue"], ["esc", "back"]])];
  };
  return loop(render, (str, key) => {
    error = "";
    if (key.name === "return") { const e = validate?.(value.trim()); if (e) { error = e; return; } return { done: true, value: value.trim() }; }
    if (key.name === "escape") return { done: true, value: undefined };
    if (key.name === "backspace") { value = value.slice(0, -1); return; }
    if (str && !key.ctrl && !key.meta && str >= " ") value += str.replace(/[\r\n]/g, "");
  });
}

// ---------- message screen (wait for any key) ----------
export function message({ header = [], body = [], hint = [["⏎", "continue"]] }) {
  return loop(() => [...header, "", ...body, "", rule(), keys(hint)], (str, key) => {
    if (key.name === "return" || key.name === "escape" || key.name === "space") return { done: true, value: key.name !== "escape" };
  });
}

// ---------- spinner for work between screens ----------
export async function withSpinner(header, text, fn) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const draw = () => paint([...header, "", "  " + c.accent(frames[i++ % frames.length]) + " " + (typeof text === "function" ? text() : text)]);
  draw();
  const t = setInterval(draw, 80);
  try { return await fn(); } finally { clearInterval(t); }
}
