// The model and effort picker: `hf-elevenagent` with no arguments in a terminal.
import { apiKey, config, saveConfig, listModels, agentDefaults, providerOf, fmtCtx, EFFORT_NOTES, out } from "./core.mjs";
import { c, card, pickList, session, withSpinner, providerColor } from "./tui.mjs";

const GROUP_ORDER = ["Anthropic", "Google", "OpenAI", "Open models"];
// Inside a provider: flagship family first (Opus, Sonnet, Haiku…), newest version first.
const FAMILY = ["opus", "sonnet", "haiku", "pro", "flash"];
const familyRank = (id) => { const i = FAMILY.findIndex((f) => id.includes(f)); return i < 0 ? -1 : i; };
const versionOf = (id) => (id.match(/\d+(?:[.-]\d+)*/)?.[0] || "0").split(/[.-]/).map(Number);
function compareModels(a, b) {
  const fr = familyRank(a.id) - familyRank(b.id);
  if (fr) return fr;
  const va = versionOf(a.id), vb = versionOf(b.id);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) if ((vb[i] || 0) !== (va[i] || 0)) return (vb[i] || 0) - (va[i] || 0);
  return 0;
}
const effortSpan = (e) => (!e.length ? "no effort setting" : e.length === 1 ? e[0] : `${e[0]} → ${e.at(-1)}`);

export async function pick() {
  const cfg = config();
  const key = apiKey();
  if (!cfg.agent_id || !key) { out("Not set up yet. Run: hf-elevenagent setup"); return 2; }

  const result = await session(async () => {
    const loading = card("ElevenAgents for HyperFrames", "model picker", [c.gray("connecting to ElevenLabs…")]);
    let models, base;
    try {
      [models, base] = await withSpinner(loading, "Loading the models your workspace offers…", () =>
        Promise.all([listModels(key, cfg.agent_id, { refresh: true }), agentDefaults(key, cfg.agent_id)]));
    } catch (e) { return { error: `Could not load models: ${e.message}` }; }

    const using = cfg.model
      ? `${cfg.model}${cfg.effort ? c.gray(" · ") + cfg.effort : ""}`
      : `${base.model}${base.effort ? c.gray(" · ") + base.effort : ""} ${c.gray("(agent default)")}`;
    const header = card("ElevenAgents for HyperFrames", "model picker", [
      c.gray("now using  ") + c.green(using),
      c.gray("agent      ") + base.name,
    ]);

    const items = [{ value: "__agent__", label: "Agent default", group: "Default", groupColor: c.accent,
      detail: c.gray(`${base.model}${base.effort ? " · " + base.effort : ""}  (set in ElevenLabs)`), marked: !cfg.model }];
    for (const g of GROUP_ORDER) {
      for (const m of models.filter((x) => providerOf(x.id) === g).reverse().sort(compareModels)) {
        items.push({ value: m.id, label: m.id, group: g, groupColor: providerColor(g),
          detail: c.gray(fmtCtx(m.context).padStart(4) + " ctx   ") + c.faint(effortSpan(m.efforts)), marked: m.id === cfg.model });
      }
    }

    for (;;) {
      const initial = Math.max(0, items.findIndex((it) => it.marked));
      const choice = await pickList({ header, items, initial, filterable: true,
        hint: [["↑↓", "move"], ["type", "filter"], ["⏎", "choose"], ["esc", "quit"]] });
      if (choice === undefined) return { message: "No change." };
      if (choice === "__agent__") {
        saveConfig({ model: null, effort: null });
        return { message: `Using the agent default: ${base.model}${base.effort ? " · " + base.effort : ""}.` };
      }
      const m = models.find((x) => x.id === choice);
      if (!m.efforts.length) { saveConfig({ model: m.id, effort: null }); return { message: `Now using ${m.id}.` }; }

      const prov = providerOf(m.id);
      const effortHeader = card("ElevenAgents for HyperFrames", "choose effort", [
        providerColor(prov)("● ") + c.bold(m.id) + c.gray(`   ${prov} · ${fmtCtx(m.context)} context`),
        c.gray("higher effort thinks longer: more careful, slower, more credits"),
      ]);
      const current = m.id === cfg.model && cfg.effort ? cfg.effort : null;
      // ElevenLabs gives a model 15s to start answering, thinking included, so
      // high effort often times out on big builds; medium is the safe default.
      const recommended = m.efforts.includes("medium") ? "medium" : m.efforts[Math.floor(m.efforts.length / 2)];
      const effortItems = m.efforts.map((e) => ({
        value: e, label: e, labelWidth: 10, detail: c.gray(EFFORT_NOTES[e] || ""),
        marked: e === current ? true : (!current && e === recommended ? "recommended" : false),
      }));
      const effort = await pickList({ header: effortHeader, items: effortItems,
        initial: Math.max(0, m.efforts.indexOf(current || recommended)),
        hint: [["↑↓", "move"], ["⏎", "save"], ["esc", "back to models"]] });
      if (effort === undefined) continue;
      saveConfig({ model: m.id, effort });
      return { message: `Now using ${m.id} · effort ${effort}.` };
    }
  });

  if (result.error) { out(c.red("✗ ") + result.error); return 1; }
  out(c.accentBold("◆ ") + result.message + (result.message === "No change." ? "" : c.gray("  New HyperFrames requests use this right away.")));
  return 0;
}
