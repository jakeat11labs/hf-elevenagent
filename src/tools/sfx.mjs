// Sound effects from ElevenLabs.
import { api } from "../core.mjs";
import { TOOL_BUDGET_MS, assetTarget, needAssets, needWrite, recordAsset, saveAudio } from "../project.mjs";
import { explain } from "./_media.mjs";

export const order = 40;

// eleven_text_to_sound_v2 (the API default) retires on 1 March 2027, so name the model.
export const SFX_MODEL = "eleven_text_to_sound_v3";

export const definitions = [
  {
    name: "create_sound_effect",
    description: "Generate a requested sound effect using the user’s ElevenLabs key and save MP3 under assets/. Requires enabled asset tools and sound-effect access; may consume credits. Several sounds can be described in one prompt. Do not regenerate automatically after a failure.",
    params: {
      text: { type: "string", description: "Describe the action, setting and feel of the sound", required: true },
      duration_seconds: { type: "number", description: "0.5 to 30 seconds", required: true },
      loop: { type: "boolean", description: "Whether the sound should loop smoothly" },
      prompt_influence: { type: "number", description: "0 to 1; higher follows the prompt more literally (default 0.3)" },
      output: { type: "string", description: "New filename assets/NAME.mp3", required: true },
    },
  },
];

export function tools(project, ctx) {
  return {
    create_sound_effect: {
      step: (a) => `Generating sound effect → ${a.output}`,
      run: async ({ text, duration_seconds, loop = false, prompt_influence, output }) => {
        needWrite(project); needAssets(ctx);
        const d = Number(duration_seconds);
        if (!(d >= 0.5 && d <= 30)) throw new Error("duration_seconds must be 0.5–30.");
        if (typeof text !== "string" || !text.trim()) throw new Error("text is required.");
        let pi = null;
        if (prompt_influence != null) {
          pi = Number(prompt_influence);
          if (!(pi >= 0 && pi <= 1)) throw new Error("prompt_influence must be 0–1.");
        }
        const t = assetTarget(project, output);
        const model = ctx.cfg?.sfx_model ?? SFX_MODEL;
        let buf;
        try {
          buf = await api("POST", "/v1/sound-generation?output_format=mp3_44100_128", {
            key: ctx.key, body: { text, model_id: model, duration_seconds: d, loop: !!loop, ...(pi != null ? { prompt_influence: pi } : {}) }, timeoutMs: TOOL_BUDGET_MS, raw: true,
          });
        } catch (e) { throw explain(e, "Sound Effects"); }
        ctx.changed.add(t.rel); ctx.generated.push(t.rel);
        const saved = await saveAudio(t, buf);
        recordAsset(project, ctx, { file: t.rel, kind: "sound_effect", text, model, duration_seconds: d, loop: !!loop, ...(pi != null ? { prompt_influence: pi } : {}), measured_seconds: saved.seconds });
        return saved.text;
      },
    },
  };
}
