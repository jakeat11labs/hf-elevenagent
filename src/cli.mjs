import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HISTORY, apiKey, config, readJson, saveConfig, writeJson, listModels, agentDefaults, out } from "./core.mjs";

const VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;

const HELP = `hf-elevenagent ${VERSION} — an ElevenLabs agent as a HyperFrames Studio custom agent

  hf-elevenagent setup            guided setup: key, agent in your workspace, install,
                                  and the entry in HyperFrames' agent list
      --yes                       accept every default (no questions)
      --agent <agent_id>          connect to that agent instead of searching
  hf-elevenagent update           get the latest version from GitHub and update the agent
  hf-elevenagent                  (in a terminal) pick the model and effort
  hf-elevenagent watch            follow the agent live while HyperFrames works
                                  (m changes the model and effort, q quits)
  hf-elevenagent doctor           check that everything is working
  hf-elevenagent usage [--days N] credits and tokens per day
  hf-elevenagent models           list models and their effort levels
  hf-elevenagent use <model> [effort] | use agent
                                  set the default without the picker
  hf-elevenagent assets on|off    allow or block narration, music, sound effects and images
  hf-elevenagent video on|off     allow generated video clips (off by default: costly)
  hf-elevenagent forget [folder]  drop remembered requests for a project folder
  hf-elevenagent uninstall [--all]

HyperFrames runs it with the request on stdin. Per-agent options for the
HyperFrames "Arguments" field: --model M  --effort E  --read-only  --no-assets  --fresh`;

export async function main(argv) {
  const cmd = argv[0];
  if (cmd === "setup") return (await import("./setup.mjs")).setup(argv.slice(1));
  if (cmd === "doctor") return (await import("./setup.mjs")).doctor();
  if (cmd === "uninstall") return (await import("./setup.mjs")).uninstall(argv.slice(1));
  if (cmd === "update") return (await import("./setup.mjs")).update(argv.slice(1));
  if (cmd === "pick" || (!cmd && process.stdin.isTTY && process.stdout.isTTY)) return (await import("./picker.mjs")).pick();
  if (cmd === "usage") return (await import("./bridge.mjs")).showUsage(argv.slice(1));
  if (cmd === "watch") return (await import("./watch.mjs")).watch(argv.slice(1));
  if (cmd === "help" || cmd === "-h" || cmd === "--help") { out(HELP); return 0; }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") { out(VERSION); return 0; }
  if (cmd === "assets") {
    if (!["on", "off"].includes(argv[1])) { out("Usage: hf-elevenagent assets on|off"); return 2; }
    saveConfig({ asset_tools: argv[1] === "on" });
    out(`Narration, music, sound effect and image generation is now ${argv[1]}.`); return 0;
  }
  if (cmd === "video") {
    if (!["on", "off"].includes(argv[1])) { out("Usage: hf-elevenagent video on|off"); return 2; }
    saveConfig({ video_tools: argv[1] === "on" });
    out(argv[1] === "on"
      ? "Video clip generation is now on. Each clip can cost thousands of credits. Turn it off with: hf-elevenagent video off"
      : "Video clip generation is now off."); return 0;
  }
  if (cmd === "forget") {
    const folder = fs.realpathSync(argv[1] || process.cwd());
    const h = readJson(HISTORY, {}); delete h[folder]; writeJson(HISTORY, h);
    out(`Forgot earlier requests for ${folder}.`); return 0;
  }
  if (cmd === "models" || cmd === "use") {
    const cfg = config(), key = apiKey();
    if (!key || !cfg.agent_id) { out("Not set up yet. Run: hf-elevenagent setup"); return 2; }
    const models = await listModels(key, cfg.agent_id, { refresh: cmd === "models" });
    const base = await agentDefaults(key, cfg.agent_id).catch(() => ({}));
    if (cmd === "models") {
      const current = cfg.model || base.model;
      out(`Default: ${current}${(cfg.model ? cfg.effort : base.effort) ? ` · effort ${cfg.model ? cfg.effort : base.effort}` : ""}${cfg.model ? "" : " (agent default)"}\n`);
      for (const m of models) out(`${m.id === current ? "*" : " "} ${m.id.padEnd(26)} ${m.efforts.length ? m.efforts.join(" / ") : "(no effort setting)"}`);
      return 0;
    }
    if (argv[1] === "agent" || argv[1] === "reset") {
      saveConfig({ model: null, effort: null });
      out(`Using the agent default: ${base.model}${base.effort ? ` · effort ${base.effort}` : ""}.`); return 0;
    }
    const m = models.find((x) => x.id === argv[1]);
    if (!m) { out("Usage: hf-elevenagent use <model> [effort]   (see: hf-elevenagent models)"); return 2; }
    const effort = argv[2] || null;
    if (effort && !m.efforts.includes(effort)) { out(m.efforts.length ? `${m.id} takes effort ${m.efforts.join(", ")}.` : `${m.id} has no effort setting.`); return 2; }
    saveConfig({ model: m.id, effort });
    out(`Now using ${m.id}${effort ? ` · effort ${effort}` : ""}.`); return 0;
  }
  return (await import("./bridge.mjs")).run(argv);
}
