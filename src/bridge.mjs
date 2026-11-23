// One request from HyperFrames: open a text-only conversation with the agent,
// send the request as the JSON envelope its prompt expects, carry out its tool
// calls, print its replies and record usage. Every step is also written to the
// activity log that `hf-elevenagent watch` follows live.
import fs from "node:fs";
import path from "node:path";
import {
  HOME_DIR, HISTORY, USAGE_LOG, api, apiKey, config, readJson, writeJson, out, clip, sleep, kfmt, checkChoice,
} from "./core.mjs";
import { Project, makeTools, stopRenders, CHECKS } from "./tools.mjs";
import { activity, newRunId } from "./activity.mjs";

function summarizeCharging(details) {
  const md = details?.metadata || {};
  const ch = md.charging || {};
  const tokens = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  let model = null;
  for (const phase of Object.values(ch.llm_usage || {})) {
    for (const [name, u] of Object.entries(phase?.model_usage || {})) {
      model = model || name;
      tokens.input += u.input?.tokens || 0;
      tokens.cache_read += u.input_cache_read?.tokens || 0;
      tokens.cache_write += u.input_cache_write?.tokens || 0;
      tokens.output += u.output_total?.tokens || 0;
    }
  }
  return {
    credits: typeof md.cost === "number" ? md.cost : null, llm_usd: typeof ch.llm_price === "number" ? ch.llm_price : null, tokens, model,
    status: details?.status, termination: md.termination_reason || null, error: md.error || null,
  };
}
export async function fetchCharging(key, conversationId, attempts = 4) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const d = await api("GET", `/v1/convai/conversations/${conversationId}`, { key, timeoutMs: 10_000 });
      last = summarizeCharging(d);
      if (last.credits !== null && d.status !== "processing" && d.status !== "in-progress") return last;
    } catch {}
    await sleep(1500);
  }
  return last;
}

// One conversation attempt. Returns what happened; prints as it goes.
async function converse({ key, agentId, envelope, promptOverride, tools, log }) {
  let signed;
  try {
    signed = await api("GET", `/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`, { key, timeoutMs: 15_000 });
  } catch (e) {
    const msg = e.status === 401 ? "ElevenLabs rejected the API key (401). In a terminal, run: hf-elevenagent setup"
      : e.status === 404 ? "The agent was not found in this ElevenLabs workspace. In a terminal, run: hf-elevenagent setup"
      : `Could not start the ElevenLabs conversation: ${e.message}`;
    return { fatal: msg };
  }

  const state = { conversationId: null, pending: 0, toolCalls: 0, completeSinceTool: false, textSinceTool: false, sawComplete: false, replies: [], contextUsage: null, error: null, closeReason: "" };
  let finishTimer = null, done;
  const finished = new Promise((r) => (done = r));
  const ws = new WebSocket(signed.signed_url);
  const send = (obj) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

  // Decide when the agent is finished. ElevenLabs can send an empty "response
  // complete" right after connecting, before a slow-thinking model has started, so
  // a complete only counts once the agent has replied or used a tool. A complete
  // with no text after tool work gets a long grace period instead of a short one.
  const settle = () => {
    clearTimeout(finishTimer);
    if (state.pending > 0) return;
    const active = state.toolCalls > 0 || state.replies.length > 0;
    if (state.completeSinceTool && state.textSinceTool) finishTimer = setTimeout(() => done("complete"), 2500);
    else if (state.completeSinceTool && active) finishTimer = setTimeout(() => done("complete"), 45_000);
    else if (!state.sawComplete && state.textSinceTool) finishTimer = setTimeout(() => done("idle"), 12_000);
  };
  const hardStop = setTimeout(() => done("timeout"), 2 * 60 * 60 * 1000 + 60_000);
  const onSignal = () => { stopRenders(); try { ws.close(); } catch {} log({ type: "end", reason: "stopped" }); out("Stopped."); process.exit(130); };
  process.on("SIGTERM", onSignal); process.on("SIGINT", onSignal);

  ws.addEventListener("open", () => send({
    type: "conversation_initiation_client_data",
    conversation_config_override: {
      conversation: { text_only: true },
      ...(Object.keys(promptOverride).length ? { agent: { prompt: promptOverride } } : {}),
    },
  }));
  ws.addEventListener("error", (e) => { state.error = state.error || `Connection error: ${e.message || "websocket failed"}`; done("error"); });
  ws.addEventListener("close", (e) => {
    state.closeReason = e.reason || "";
    if (!state.conversationId) state.error = state.error || `The agent closed the connection (${e.code}${e.reason ? `: ${e.reason}` : ""}).`;
    done("closed");
  });
  ws.addEventListener("message", async (msg) => {
    let ev; try { ev = JSON.parse(msg.data); } catch { return; }
    if (process.env.HF_ELEVENAGENT_DEBUG) process.stderr.write(JSON.stringify(ev).slice(0, 400) + "\n");
    switch (ev.type) {
      case "conversation_initiation_metadata":
        state.conversationId = ev.conversation_initiation_metadata_event?.conversation_id || null;
        log({ type: "connected", conversation_id: state.conversationId });
        send({ type: "user_message", text: JSON.stringify(envelope) });
        break;
      case "ping":
        send({ type: "pong", event_id: ev.ping_event?.event_id });
        break;
      case "agent_response": {
        const text = (ev.agent_response_event?.agent_response || "").trim();
        if (text) { out(text); state.replies.push(text); state.textSinceTool = true; log({ type: "say", text: clip(text, 4000) }); }
        settle();
        break;
      }
      case "agent_response_complete":
        state.sawComplete = true; state.completeSinceTool = true; settle();
        break;
      case "context_usage": {
        const cu = ev.context_usage_event || ev;
        state.contextUsage = cu;
        log({ type: "context", tokens: cu.context_tokens, limit: cu.context_limit_tokens, model: cu.model });
        break;
      }
      case "client_error":
      case "error": {
        const text = clip(JSON.stringify(ev.client_error_event || ev.error_event || ev), 400);
        out(`Agent error: ${text}`); log({ type: "error", text });
        break;
      }
      case "client_tool_call": {
        const call = ev.client_tool_call || {};
        const tool = tools[call.tool_name];
        state.pending++; state.toolCalls++; state.completeSinceTool = false; state.textSinceTool = false;
        clearTimeout(finishTimer);
        const params = call.parameters || {};
        const step = tool?.step ? tool.step(params) : null;
        const t0 = Date.now();
        log({ type: "tool", id: call.tool_call_id, name: call.tool_name, step: step || call.tool_name.replace(/_/g, " "), quiet: !step });
        let result, isError = false;
        try {
          if (!tool) throw new Error(`This computer does not provide a "${call.tool_name}" tool.`);
          if (step) out("› " + step);
          result = await tool.run(params);
        } catch (e) {
          isError = true; result = `Error: ${e.message}`;
          out(`  ✗ ${clip(e.message, 200)}`);
        }
        const first = String(result).split("\n")[0];
        log({ type: "tool_done", id: call.tool_call_id, name: call.tool_name, ok: !isError, ms: Date.now() - t0, summary: clip(first, 200) });
        send({ type: "client_tool_result", tool_call_id: call.tool_call_id, result: String(result), is_error: isError });
        state.pending--;
        settle();
        break;
      }
    }
  });

  const reason = await finished;
  clearTimeout(hardStop); clearTimeout(finishTimer);
  process.removeListener("SIGTERM", onSignal); process.removeListener("SIGINT", onSignal);
  try { ws.close(); } catch {}
  return { state, reason };
}

export async function run(argv) {
  const cfg = config();
  let agentId = cfg.agent_id, readOnly = false, fresh = false, assets = !!cfg.asset_tools;
  let model = cfg.model, effort = cfg.effort;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent" && argv[i + 1]) agentId = argv[++i];
    else if (a === "--model" && argv[i + 1]) model = argv[++i];
    else if (a === "--effort" && argv[i + 1]) effort = argv[++i];
    else if (a === "--read-only") readOnly = true;
    else if (a === "--no-assets") assets = false;
    else if (a === "--fresh") fresh = true;
  }
  if (!agentId) { out("No agent is set up yet. In a terminal, run: hf-elevenagent setup"); return 2; }
  const key = apiKey();
  if (!key) { out("No ElevenLabs API key found. In a terminal, run: hf-elevenagent setup"); return 2; }

  let stdin = "";
  for await (const chunk of process.stdin) stdin += chunk;
  if (!stdin.trim()) { out("No request was sent to the agent."); return 2; }
  const m = /^<app_rules>\n([\s\S]*?)\n<\/app_rules>\n\n([\s\S]*)$/.exec(stdin);
  const requestOnly = (m ? m[2] : stdin).trim();

  const root = fs.realpathSync(process.cwd());
  const guidePaths = new Set([...stdin.matchAll(/(\/[^\s"'`<>()\]]+\.md)\b/g)].map((x) => path.resolve(x[1])).filter((p) => fs.existsSync(p)));
  const project = new Project(root, { readOnly, guidePaths });
  const history = readJson(HISTORY, {});
  const previous = fresh ? [] : (history[root] || []).slice(-cfg.history_turns);
  const guides = ["hyperframes-core/SKILL.md", "hyperframes/SKILL.md", "hyperframes-animation/SKILL.md", "hyperframes-audio/SKILL.md"]
    .filter((g) => project.skillRoots.some((r) => fs.existsSync(path.join(r, g))))
    .map((g) => "@reference/" + g);

  const envelope = {
    project: { name: path.basename(root), note: "All tool paths are relative to this project folder." },
    local_mode: readOnly ? "read-only" : "full",
    available_checks: readOnly ? [] : CHECKS,
    asset_tools_enabled: assets && !readOnly,
    previous_completed_requests: previous,
    authoring_reference: { required_guide: guides[0] || null, other_guides: guides.slice(1) },
    current_user_request: stdin.trim(),
  };

  const ctx = { key, cfg, assets: assets && !readOnly, changed: new Set(), generated: [], renderOutputs: [] };
  const tools = makeTools(project, ctx);

  const choiceError = await checkChoice(key, agentId, model, effort);
  if (choiceError) { out(choiceError); return 2; }
  const promptOverride = { ...(model ? { llm: model } : {}), ...(effort ? { reasoning_effort: effort } : {}) };

  const runId = newRunId();
  const log = (e) => activity({ run: runId, ...e });
  const started = Date.now();
  log({ type: "start", project: path.basename(root), folder: root, model: model || "agent default", effort, request: clip(requestOnly, 600), pid: process.pid });

  // If the model fails before doing anything (it happens with slow-thinking
  // models), try once more before giving up.
  let attempt = await converse({ key, agentId, envelope, promptOverride, tools, log });
  let charging = attempt.state ? await fetchCharging(key, attempt.state.conversationId, attempt.state.toolCalls || attempt.state.replies.length ? 4 : 2) : null;
  const silent = (a) => a.state && a.state.toolCalls === 0 && a.state.replies.length === 0;
  if (!attempt.fatal && silent(attempt)) {
    const why = charging?.termination || attempt.state.closeReason || "no reply";
    out(`› The model didn't answer (${why}). Trying once more…`);
    log({ type: "retry", why });
    attempt = await converse({ key, agentId, envelope, promptOverride, tools, log });
    charging = attempt.state ? await fetchCharging(key, attempt.state.conversationId) : null;
  }
  stopRenders();
  const seconds = Math.round((Date.now() - started) / 100) / 10;

  if (attempt.fatal) { out(attempt.fatal); log({ type: "end", reason: "error", error: attempt.fatal, seconds }); return 1; }
  const { state, reason } = attempt;
  if (!state.conversationId) { out(state.error || "The agent did not start."); log({ type: "end", reason: "error", error: state.error, seconds }); return 1; }

  const usedModel = charging?.model || model;
  let failure = null;
  if (silent(attempt)) {
    const why = charging?.termination || state.closeReason || "the conversation ended without a reply";
    failure = `The model (${usedModel || "agent default"}${effort ? ` · ${effort}` : ""}) didn't answer: ${why}.`;
    out(`✗ ${failure}\n  Try again, or pick a lower effort or another model: run hf-elevenagent in a terminal.`);
  } else if (reason === "timeout") out("The conversation hit the 2-hour limit and was stopped.");
  else if (reason === "error" && state.error) out(state.error);
  else if (charging?.status === "failed" && charging.termination) out(`✗ The conversation ended early: ${charging.termination}.`);

  // Remember this request so the next one has context.
  const finalText = state.replies.at(-1) || "";
  if (!fresh && !failure) {
    const entry = { request: clip(requestOnly, 1500), result: clip(finalText, 2000), files_changed: [...ctx.changed].slice(0, 40) };
    history[root] = [...(history[root] || []), entry].slice(-20);
    writeJson(HISTORY, history);
  }

  const row = {
    at: new Date().toISOString(), agent_id: agentId, model: usedModel, effort, folder: root, conversation_id: state.conversationId,
    seconds, end: failure ? "model_failed" : reason, tool_calls: state.toolCalls, files_changed: ctx.changed.size, generated: ctx.generated,
    renders: ctx.renderOutputs, charging, context_usage: state.contextUsage,
  };
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.appendFileSync(USAGE_LOG, JSON.stringify(row) + "\n");

  const bits = ["ElevenAgents" + (usedModel ? ` · ${usedModel}${effort ? ` ${effort}` : ""}` : ""), `${state.toolCalls} tool call${state.toolCalls === 1 ? "" : "s"}`];
  if (charging && (charging.tokens.input || charging.tokens.output)) {
    const t = charging.tokens;
    bits.push(`${kfmt(t.input + t.cache_write)} in / ${kfmt(t.output)} out · ${kfmt(t.cache_read)} cached`);
  }
  if (charging?.credits != null) bits.push(`${charging.credits} credits`);
  bits.push(`${seconds}s`);
  out(`\n— ${bits.join(" · ")}`);
  log({ type: "end", reason: failure ? "model_failed" : reason, error: failure, seconds, tool_calls: state.toolCalls,
    files_changed: [...ctx.changed], credits: charging?.credits ?? null, tokens: charging?.tokens || null, model: usedModel });
  return failure || reason === "error" || reason === "timeout" ? 1 : 0;
}

export async function showUsage(argv) {
  const i = argv.indexOf("--days");
  const days = i >= 0 ? parseInt(argv[i + 1], 10) || 7 : 7;
  const since = Date.now() - days * 86_400_000;
  let rows = [];
  try { rows = fs.readFileSync(USAGE_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  const key = apiKey();
  let filled = false;
  for (const r of rows) {
    if (!r.charging && r.conversation_id && key && Date.parse(r.at) >= since) { r.charging = await fetchCharging(key, r.conversation_id, 1); filled ||= !!r.charging; }
  }
  if (filled) fs.writeFileSync(USAGE_LOG, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const recent = rows.filter((r) => Date.parse(r.at) >= since);
  if (!recent.length) { out(`No HyperFrames runs through ElevenAgents in the last ${days} days.`); return 0; }
  const byDay = new Map();
  for (const r of recent) {
    const d = r.at.slice(0, 10);
    const t = byDay.get(d) || { runs: 0, tools: 0, credits: 0, usd: 0, tin: 0, tout: 0, cache: 0 };
    t.runs++; t.tools += r.tool_calls || 0;
    if (r.charging) {
      t.credits += r.charging.credits || 0; t.usd += r.charging.llm_usd || 0;
      t.tin += (r.charging.tokens?.input || 0) + (r.charging.tokens?.cache_write || 0);
      t.tout += r.charging.tokens?.output || 0; t.cache += r.charging.tokens?.cache_read || 0;
    }
    byDay.set(d, t);
  }
  out(`ElevenAgents usage from HyperFrames, last ${days} days`);
  const tot = { runs: 0, credits: 0, usd: 0 };
  for (const [d, t] of [...byDay].sort()) {
    out(`  ${d}  ${String(t.runs).padStart(3)} runs  ${String(t.tools).padStart(4)} tools  ${kfmt(t.tin).padStart(7)} in  ${kfmt(t.tout).padStart(7)} out  ${kfmt(t.cache).padStart(7)} cached  ${String(t.credits).padStart(6)} credits  ($${t.usd.toFixed(2)} LLM)`);
    tot.runs += t.runs; tot.credits += t.credits; tot.usd += t.usd;
  }
  out(`  total ${tot.runs} runs · ${tot.credits} credits · $${tot.usd.toFixed(2)} LLM cost`);
  return 0;
}
