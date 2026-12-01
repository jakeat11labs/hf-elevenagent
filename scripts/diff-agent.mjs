// Maintainer helper: show how a live agent differs from the agent defined in
// this repo (agent/prompt, agent/settings.json, src/tools). Read-only.
//   node scripts/diff-agent.mjs <agent_id>
// Uses the same comparison as `hf-elevenagent doctor` and setup. To push the
// repo definition to the agent, run setup and choose "Update it".
import { api, apiKey } from "../src/core.mjs";
import { evaluate } from "../src/setup.mjs";
import { loadTemplate, splitPrompt } from "../src/template.mjs";

const agentId = process.argv[2];
if (!agentId) { console.error("Usage: node scripts/diff-agent.mjs <agent_id>"); process.exit(2); }
const key = apiKey();
if (!key) { console.error("No ElevenLabs API key found."); process.exit(2); }

const agent = await api("GET", `/v1/convai/agents/${agentId}`, { key });
const f = evaluate(agent);
const t = loadTemplate();
console.log(`${f.name} (${f.id}) against the repo definition ${t.hash}`);
if (!f.issues.length) { console.log("  No differences."); process.exit(0); }

for (const s of f.settings) console.log(`  settings: ${s}`);
for (const n of f.missing) console.log(`  tool missing: ${n}`);
for (const x of f.changed) console.log(`  tool differs: ${x.name} (${x.what.join(", ")})`);
for (const n of f.extra) console.log(`  tool not in the repo: ${n}`);
if (f.promptDiffers) {
  const want = splitPrompt(t.prompt.prompt);
  const have = splitPrompt(agent.conversation_config?.agent?.prompt?.prompt);
  for (const [h, text] of want) {
    if (!have.has(h)) console.log(`  prompt: section "# ${h}" is missing on the agent`);
    else if (have.get(h) !== text) console.log(`  prompt: section "# ${h}" differs`);
  }
  for (const h of have.keys()) if (!want.has(h)) console.log(`  prompt: section "# ${h}" is only on the agent`);
  if ([...want.keys()].join("\n") !== [...have.keys()].filter((h) => want.has(h)).join("\n")) console.log("  prompt: sections are in a different order");
}
process.exit(1);
