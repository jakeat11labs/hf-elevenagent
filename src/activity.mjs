// The live activity log: one JSON line per event, written by the bridge while
// HyperFrames is running a request, followed by `hf-elevenagent watch`.
import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "./core.mjs";

export const ACTIVITY_LOG = path.join(HOME_DIR, "activity.jsonl");
const MAX_BYTES = 5 * 1024 * 1024;

export const newRunId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export function activity(event) {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
    if (event.type === "start") {
      try { if (fs.statSync(ACTIVITY_LOG).size > MAX_BYTES) fs.renameSync(ACTIVITY_LOG, ACTIVITY_LOG + ".1"); } catch {}
    }
    fs.appendFileSync(ACTIVITY_LOG, JSON.stringify({ t: Date.now(), ...event }) + "\n");
  } catch {} // the log must never break a run
}
