// Maintainer helper: refresh agent/template.json from a working agent.
//   node scripts/export-template.mjs <agent_id>
// The template holds the prompt, tool definitions and settings, with no IDs, so
// `hf-elevenagent setup` can recreate the agent in someone else's workspace.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { api, apiKey } from "../src/core.mjs";

const agentId = process.argv[2];
if (!agentId) { console.error("Usage: node scripts/export-template.mjs <agent_id>"); process.exit(2); }
const key = apiKey();
if (!key) { console.error("No ElevenLabs API key found."); process.exit(2); }

const a = await api("GET", `/v1/convai/agents/${agentId}`, { key });
const cc = a.conversation_config;
const p = cc.agent.prompt;
const keepPrompt = ["prompt", "llm", "reasoning_effort", "max_tokens", "temperature", "enable_prompt_caching", "ignore_default_personality", "enable_parallel_tool_calls", "cascade_timeout_seconds", "backup_llm_config"];
const prompt = Object.fromEntries(keepPrompt.filter((k) => p[k] !== undefined && p[k] !== null).map((k) => [k, p[k]]));
const tools = (p.tools || []).map(({ id, tool_id, ...rest }) => rest);

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, "..", "agent", "template.json");
const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
const template = {
  template_version: (previous?.template_version || 0) + 1,
  name: "ElevenAgents Harness - HyperFrames",
  tags: ["elevenagents-harness", "hyperframes", "hf-elevenagent"],
  first_message: "",
  language: cc.agent.language || "en",
  prompt,
  tools,
  conversation: {
    text_only: true,
    max_duration_seconds: Math.max(cc.conversation.max_duration_seconds || 0, 7200),
    client_events: cc.conversation.client_events,
  },
  overrides: a.platform_settings.overrides,
};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(template, null, 2) + "\n");
console.log(`Wrote ${path.relative(process.cwd(), file)}: version ${template.template_version}, ${tools.length} tools, prompt ${prompt.prompt.length} chars, model ${prompt.llm}.`);
