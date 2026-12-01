// look_at_frames: render stills of the composition with `hyperframes snapshot`
// and show them to the model as an image in the live conversation, so it can see
// overlapping text, empty scenes or a broken layout and fix them. Works in
// read-only mode too: stills go to a temporary folder outside the project.
// Never uses snapshot --describe (that would send frames to Gemini).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { api, sleep, tail } from "../core.mjs";
import { TOOL_BUDGET_MS, runHyperframes } from "../project.mjs";
import {
  FRAME_ID_PREFIX, MAX_FRAMES, MAX_LOOKS_PER_CONVERSATION, explainUploadError, fitForUpload, fmtTime, framesMessage,
  mimeOf, parseSnapshotJson, parseTimes, pickUploads, snapshotArgs, visionSupport,
} from "./_frames.mjs";

export const order = 25;

export const definitions = [
  {
    name: "look_at_frames",
    description: `See rendered stills of the composition as an image (one labelled contact sheet, or one still). Use after building or visibly changing a composition, before the final answer. Give times for specific moments, or frames for evenly spaced stills (default 6, max ${MAX_FRAMES}). zoom crops one element or region at high resolution.`,
    params: {
      times: { type: "string", description: `Comma-separated seconds on the root timeline, e.g. "0.5, 4, 9.2" (at most ${MAX_FRAMES}). Overrides frames.` },
      frames: { type: "integer", description: `Number of evenly spaced stills when times is empty, 1 to ${MAX_FRAMES} (default 6)` },
      zoom: { type: "string", description: "CSS selector or x,y,w,h pixel region to crop at high resolution; use with one or two times" },
      composition: { type: "string", description: "data-composition-id to sample instead of the whole video" },
    },
  },
];

export function tools(project, ctx) {
  const looks = new Map(); // conversation id → looks shown in it
  let blocked = null; // a reason looking is impossible for the rest of this request
  let seq = 0;

  return {
    look_at_frames: {
      step: (a) => {
        const at = (() => { try { return parseTimes(a.times); } catch { return []; } })();
        const when = at.length ? `at ${at.map(fmtTime).join(", ")}` : `${a.frames || 6} evenly spaced frames`;
        return a.zoom ? `Looking closely at ${a.zoom} ${when}` : `Looking at the video: ${when}`;
      },
      run: async (args) => {
        const started = Date.now();
        const left = () => TOOL_BUDGET_MS - (Date.now() - started);
        if (blocked) throw new Error(blocked);
        snapshotArgs(args, "-"); // validate the arguments before any work
        const conv = ctx.conversation;
        if (!conv?.id || typeof conv.send !== "function") throw new Error("There is no live conversation to show frames in. Carry on without looking.");
        const used = looks.get(conv.id) || 0;
        if (used >= MAX_LOOKS_PER_CONVERSATION) throw new Error(`You have looked ${used} times in this conversation, the limit. Carry on without looking again and finish.`);

        const v = await visionSupport(ctx);
        if (v.vision === false) {
          blocked = `The model running this request (${v.model}) can't take images, so looking at frames isn't possible. Carry on without looking and don't call look_at_frames again; say in your final answer that the frames were not visually checked.`;
          throw new Error(blocked);
        }

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-frames-"));
        try {
          const argv = snapshotArgs(args, tmp);
          const { code, text } = await runHyperframes(argv, project.root, { timeoutMs: Math.max(10_000, left() - 25_000) });
          const json = parseSnapshotJson(text);
          if (code !== 0 || !json?.ok) {
            const why = code === 127 ? "npx could not start" : `exit code ${code}`;
            throw new Error(`hyperframes snapshot failed (${why}). Fix what it reports (run_check check helps), then look again.\n${tail(text.replace(/\{[\s\S]*$/, "").trim(), 2_000)}`);
          }
          const pick = pickUploads(json);
          if (!pick.files.length) throw new Error("hyperframes snapshot captured no frames. Check that the composition has a duration and the times are inside it.");

          const fileIds = [];
          for (const f of pick.files) {
            if (left() < 6_000) throw new Error("Ran out of time before the frames could be shown. Look at fewer frames.");
            const file = fitForUpload(f, tmp);
            const fd = new FormData();
            fd.append("file", new Blob([fs.readFileSync(file)], { type: mimeOf(file) }), path.basename(file));
            try {
              const r = await api("POST", `/v1/convai/conversations/${encodeURIComponent(conv.id)}/files`, { key: ctx.key, form: fd, timeoutMs: Math.min(40_000, left() - 3_000) });
              if (!r?.file_id) throw new Error("the upload returned no file id");
              fileIds.push(r.file_id);
            } catch (e) {
              const x = explainUploadError(e);
              if (x.kind === "no_vision" || x.kind === "disabled") blocked = x.message;
              if (x.kind === "budget") looks.set(conv.id, MAX_LOOKS_PER_CONVERSATION);
              throw new Error(x.message);
            }
          }
          // The request may have moved to a new conversation while we worked; files belong to one.
          if (ctx.conversation?.id !== conv.id) throw new Error("The conversation restarted while the frames were captured. Look again if you still need to.");

          const times = pick.times.map(fmtTime).join(", ");
          const id = `${FRAME_ID_PREFIX}${Date.now().toString(36)}-${++seq}`;
          const what = pick.kind === "contact sheet" ? `One contact sheet of ${pick.times.length} stills, each tile labelled with its time` : pick.kind === "still" ? `One still at ${times}${args.zoom ? `, zoomed into ${args.zoom}` : ""}` : `${pick.files.length} stills`;
          // Order matters: the image must reach the conversation before this tool's result does.
          conv.send(framesMessage(fileIds, id, `${what} (${times}).`));
          looks.set(conv.id, used + 1);
          await sleep(300);
          return `${what}: ${times}. The image is attached in the user message tagged [look_at_frames] that accompanies this result. Look at it now: check for overlapping or cut-off text, empty or unfinished scenes, unreadable contrast and elements off the frame, then fix real problems before your final answer.`;
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      },
    },
  };
}
