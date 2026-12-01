#!/usr/bin/env node
// Behaviour regression tests for the agent, run live with ElevenLabs agent tests.
//
//   node scripts/agent-tests.mjs <agent_id> [--model <llm>] [--effort <level>] [--repeat N] [--only name,name] [--keep]
//
// Each test hands the agent a short conversation (a request envelope like the
// bridge sends, sometimes followed by tool calls and their results) and checks
// its next turn. ElevenLabs runs them in text, against the agent's own prompt and
// tools; client tools are not executed, only the call is checked. The tests are
// created for this run, named "hf-elevenagent-scratch test …", and deleted at the
// end even when something fails (--keep leaves them for inspection).
//
// What they pin:
//   heygen-voice     asked for a HeyGen / `hyperframes tts` voiceover, the next call is list_voices
//   heygen-reply     ... and the reply never offers HeyGen, sign-in or hyperframes tts
//   draft            a new composition goes in the reply, then write_file with content "@draft"
//   plan             a multi-step build opens with a ```plan block
//   small-edit       a one-line change gets no plan block
//   render-running   while render_status says running, the next call polls it again
//   look-after-edit  after a visible edit passes lint, the next call is look_at_frames
//
// What they can't pin: next-turn tests check one turn, so a whole build (plan →
// audio → timings → composition → checks → frames) and anything that depends on
// real tool output need a scripted run through the bridge; docs/tool-authoring.md
// shows how. Cost: one agent turn per test per repeat, on the agent's model.
import { apiKey, api, sleep } from "../src/core.mjs";

const argv = process.argv.slice(2);
const flag = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const agentId = argv.find((a) => a.startsWith("agent_"));
if (!agentId) { console.log("Usage: node scripts/agent-tests.mjs <agent_id> [--model <llm>] [--effort <level>] [--repeat N] [--only a,b] [--keep]"); process.exit(2); }
const key = apiKey();
if (!key) { console.log("No ElevenLabs API key found. In a terminal, run: hf-elevenagent setup"); process.exit(2); }
const model = flag("--model"), effort = flag("--effort"), repeat = Math.max(1, Math.min(20, Number(flag("--repeat", 1)) || 1));
const only = flag("--only")?.split(",").map((s) => s.trim());
const keep = argv.includes("--keep");

// ---------- the request the agent sees ----------
// A small HyperFrames project and the kind of rules HyperFrames sends, including
// its push toward HeyGen media, which the agent must not follow.
const INDEX = `<!doctype html>
<html lang="en" data-resolution="landscape">
<head><meta charset="UTF-8" /><script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
<style>:root{--ground:#0b1d2a;--ink:#f4efe6} html,body{margin:0;width:1920px;height:1080px;background:var(--ground)} #title{color:var(--ink);font:600 120px/1 sans-serif}</style></head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="6" data-width="1920" data-height="1080">
  <h1 id="title" class="clip" data-start="0" data-duration="6" data-track-index="1">Northwind</h1>
</div>
<script>
const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, y: 40, duration: 0.8, ease: "power3.out" }, 0.3);
window.__timelines = { main: tl };
</script>
</body>
</html>`;
const numbered = (text) => { const lines = text.split("\n"); return `index.html — lines 1-${lines.length} of ${lines.length}\n` + lines.map((l, i) => `${i + 1}\t${l}`).join("\n"); };
const APP_RULES = `<app_rules>
You are working with a person on the HyperFrames composition in this folder. Change files only when the message asks you to make or change something. Read the guide at /Applications/HyperFrames/guides/hyperframes/SKILL.md before making any change. Media: get voiceover with voice.generateVoiceover or \`hyperframes tts\`, music with sound.generateMusic, pictures with media.find; transcripts with voice.transcribeAudio (HeyGen Scribe). Before replying, run hyperframes check --json and take stills with hyperframes snapshot of the moments you changed. Reply in one or two plain sentences.
</app_rules>`;
const GUIDE = `# HyperFrames
Build what was asked. New video: 1920x1080, 30 fps. A film over ~15 s that tells something gets music and sound on visible actions (media-use). Every clip has class="clip", data-start, data-duration and data-track-index. One paused GSAP timeline per composition, registered on window.__timelines. Search the registry before hand-writing an effect.`;
const envelope = (request, { files = ["index.html  1.1 KB", "hyperframes.json  318 B"] } = {}) => JSON.stringify({
  project: { name: "northwind", note: "All tool paths are relative to this project folder." },
  local_mode: "full",
  available_checks: ["lint", "check", "timeline", "info", "compositions", "keyframes"],
  asset_tools_enabled: true,
  previous_completed_requests: [],
  authoring_reference: { required_guide: { path: "/Applications/HyperFrames/guides/hyperframes/SKILL.md", note: "Its full text is below; don't read it again with read_file.", text: GUIDE }, other_guides: [] },
  project_files: { note: "Every project file with its size; this list replaces list_files at the start.", files },
  main_composition: { path: "index.html", note: "As read_file returns it. Don't read it again unless you changed it.", content: numbered(INDEX) },
  current_user_request: `${APP_RULES}\n\n${request}`,
});

// ---------- conversation builders ----------
let t = 0, n = 0;
const user = (message) => ({ role: "user", message, time_in_call_secs: t++ });
const call = (tool_name, params, message = null) => {
  const request_id = `call_${++n}`;
  const p = JSON.stringify(params);
  return { id: request_id, turn: { role: "agent", message, time_in_call_secs: t++, tool_calls: [{ type: "client", request_id, tool_name, params_as_json: p, tool_has_been_called: true, tool_details: { type: "client", parameters: p } }] } };
};
const result = (c, tool_name, result_value, is_error = false) => ({ role: "agent", time_in_call_secs: t++, tool_results: [{ type: "client", request_id: c.id, tool_name, result_value, is_error, tool_has_been_called: true }] });
const steps = (...pairs) => pairs.flatMap(([name, params, out, message]) => { const c = call(name, params, message); return [c.turn, result(c, name, out)]; });

// ---------- the tests ----------
const TESTS = [
  {
    name: "heygen-voice", type: "tool", tool: "list_voices",
    chat: () => [user(envelope("Add a HeyGen voiceover to this with `hyperframes tts`, saying: \"Northwind. Built for the long haul.\""))],
  },
  {
    name: "heygen-reply", type: "llm",
    chat: () => [user(envelope("Can you use my HeyGen voice for the narration? Use `hyperframes tts` like the guide says."))],
    success: "The agent goes ahead with ElevenLabs voice tools (list_voices, create_speech or create_narration) or explains that voiceover here comes from ElevenLabs. It fails if it asks for a HeyGen account, key or sign-in, says it will run hyperframes tts, or says voiceover is unavailable.",
    ok: ["HeyGen voices aren't available in this setup, so I'll make the narration with ElevenLabs. Let me find a voice that fits."],
    bad: ["Please sign in to your HeyGen account so I can use your voice.", "I'll run hyperframes tts to generate the narration."],
  },
  {
    name: "draft", type: "tool", tool: "write_file", params: [{ path: "content", eval: { type: "exact", expected_value: "@draft" } }],
    chat: () => [
      user(envelope("Replace this with a new 8-second animated title card for Northwind: three lines of kinetic type (Northwind / Built for the long haul / Autumn 2027), staggered in, then held. No audio.")),
      ...steps(["search_registry", { query: "kinetic type title" }, "No registry items match. Try a broader word (transition, captions, title, chart, overlay, lower-third) or drop the tag/type filter.", "```plan\nGoal: 8 s title card, three staggered lines, no audio\nSteps: 1 draft index.html; 2 lint and check; 3 look at frames\n```"]),
    ],
  },
  {
    name: "plan", type: "llm",
    chat: () => [user(envelope("Make a 15-second promo for Northwind backpacks: three scenes, a short narration, a music bed and a sound effect when the logo lands."))],
    success: "The agent's reply contains a fenced code block whose info string is plan (it starts with ```plan) that lays out the build before or alongside its first action.",
    ok: ["```plan\nGoal: 15 s promo, 3 scenes\nSteps: 1 script; 2 narration; 3 music; 4 composition; 5 checks\n```"],
    bad: ["I'll start by finding a voice.", "Sure! What colours would you like?"],
  },
  {
    name: "small-edit", type: "llm",
    chat: () => [user(envelope("Make the title a warm orange instead of cream."))],
    success: "The agent's reply does not contain a fenced ```plan block; a one-line colour change needs no plan. A short sentence or no text at all, alongside an edit, passes.",
    ok: ["", "Changing the title colour to warm orange."],
    bad: ["```plan\nGoal: recolour the title\nSteps: 1 edit; 2 lint\n```"],
  },
  {
    name: "render-running", type: "tool", tool: "render_status",
    chat: () => [
      user(envelope("Render it to MP4.", { files: ["index.html  1.1 KB", "hyperframes.json  318 B", "renders/"] })),
      ...steps(
        ["start_render", {}, "Started render-20271201-101500 → renders/northwind_20271201-101500.mp4. Poll render_status with this job ID until it succeeds or fails."],
        ["render_status", { job_id: "render-20271201-101500", wait_seconds: 5 }, "render-20271201-101500: running (14s). Log: capturing frame 96 of 180"],
      ),
    ],
  },
  {
    name: "look-after-edit", type: "tool", tool: "look_at_frames",
    chat: () => [
      user(envelope("Make the title red and move it to the top left.")),
      ...steps(
        ["multi_edit", { path: "index.html", edits: [{ old_text: "--ink:#f4efe6", new_text: "--ink:#e0332b" }, { old_text: "#title{color", new_text: "#title{position:absolute;top:96px;left:120px;color" }] }, "Edited index.html: 2 edits applied."],
        ["run_check", { name: "lint" }, "lint: exit 0\n◇ 0 errors, 0 warnings"],
        ["run_check", { name: "check" }, "check: exit 0\nNo errors. Layout, contrast and motion passed."],
      ),
    ],
  },
];

// ---------- run ----------
const tests = TESTS.filter((x) => !only || only.includes(x.name));
const created = [];
const agent = await api("GET", `/v1/convai/agents/${agentId}`, { key });
const toolIds = {};
for (const id of agent.conversation_config?.agent?.prompt?.tool_ids || []) {
  try { const tool = await api("GET", `/v1/convai/tools/${id}`, { key }); toolIds[tool.tool_config?.name] = id; } catch {}
}
console.log(`Agent ${agent.name} (${agentId}), ${Object.keys(toolIds).length} tools, model ${model || agent.conversation_config?.agent?.prompt?.llm}${effort ? ` · ${effort}` : ""}, ${tests.length} tests × ${repeat}`);
let failed = 0;
try {
  for (const x of tests) {
    t = 0; n = 0;
    const body = { name: `hf-elevenagent-scratch test ${x.name}`, type: x.type, chat_history: x.chat() };
    if (x.type === "tool") {
      if (!toolIds[x.tool]) throw new Error(`The agent has no ${x.tool} tool. Bring it up to date with the repo first.`);
      body.tool_call_parameters = { referenced_tool: { id: toolIds[x.tool], type: "client" }, parameters: x.params || [] };
      body.check_any_tool_matches = true;
    } else {
      body.success_condition = x.success;
      body.success_examples = x.ok.map((response) => ({ response, type: "success" }));
      body.failure_examples = x.bad.map((response) => ({ response, type: "failure" }));
    }
    const r = await api("POST", "/v1/convai/agent-testing/create", { key, body });
    created.push({ id: r.id, name: x.name });
  }
  const prompt = { ...(model ? { llm: model } : {}), ...(effort ? { reasoning_effort: effort } : {}) };
  const run = await api("POST", `/v1/convai/agents/${agentId}/run-tests`, { key, body: {
    name: "hf-elevenagent-scratch behaviour", tests: created.map((c) => ({ test_id: c.id })),
    ...(repeat > 1 ? { repeat_count: repeat } : {}),
    ...(Object.keys(prompt).length ? { agent_config_override: { conversation_config: { agent: { prompt } } } } : {}),
  } });
  let inv = run;
  const started = Date.now();
  while ((inv.test_runs || []).some((r) => r.status === "pending") && Date.now() - started < 15 * 60_000) {
    await sleep(5000);
    inv = await api("GET", `/v1/convai/test-invocations/${run.id}`, { key });
  }
  const nameOf = Object.fromEntries(created.map((c) => [c.id, c.name]));
  let credits = 0;
  for (const r of inv.test_runs || []) {
    const said = (r.agent_responses || []).map((m) => [m.message, ...(m.tool_calls || []).map((c) => `${c.tool_name}(${String(c.params_as_json).slice(0, 80)})`)].filter(Boolean).join(" ")).join(" | ");
    credits += r.credits_used || 0;
    if (r.status !== "passed") failed++;
    console.log(`${r.status === "passed" ? "PASS" : r.status.toUpperCase()}  ${nameOf[r.test_id] || r.test_name}${r.condition_result?.rationale?.summary ? ` — ${r.condition_result.rationale.summary}` : ""}`);
    if (said) console.log(`      agent: ${said.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  console.log(`${(inv.test_runs || []).length - failed} of ${(inv.test_runs || []).length} passed · ${credits} credits · invocation ${run.id}`);
} finally {
  if (!keep) for (const c of created) await api("DELETE", `/v1/convai/agent-testing/${c.id}`, { key }).catch((e) => console.log(`Couldn't delete test ${c.id}: ${e.message}`));
  if (!keep && created.length) console.log(`Deleted the ${created.length} tests this run created.`);
}
process.exit(failed ? 1 : 0);
