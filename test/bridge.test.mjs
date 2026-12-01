// Offline tests for the bridge: a fake WebSocket stands in for ElevenLabs, so
// the settle logic, retry, resume and plan handling run without the network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Drafts, Project } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";
import { converse, runConversations, takePlans, planNote, PLAN_NUDGE, TIMING, projectContext, guideContext, requestCtx } from "../src/bridge.mjs";
import { FRAME_ID_PREFIX } from "../src/tools/_frames.mjs";

const FAST = { quiet: 20, toolGrace: 300, idle: 150, planNudge: 30, hardStop: 5000 };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

// A fake ElevenLabs conversation. script(server, msg) is called for every
// message the bridge sends; server.emit(event) sends one back.
function fakeSocket(script, { conversationId = "conv_test" } = {}) {
  const sockets = [];
  class FakeWS {
    static OPEN = 1;
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = []; this.listeners = {};
      sockets.push(this);
      setImmediate(() => { this.readyState = 1; this.fire("open", {}); });
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev); }
    emit(obj) { if (this.readyState === 1) this.fire("message", { data: JSON.stringify(obj) }); }
    send(data) {
      const msg = JSON.parse(data);
      this.sent.push(msg);
      if (msg.type === "conversation_initiation_client_data") {
        setImmediate(() => this.emit({ type: "conversation_initiation_metadata", conversation_initiation_metadata_event: { conversation_id: conversationId } }));
      }
      setImmediate(() => script(this, msg));
    }
    drop(reason = "All LLMs have failed") { if (this.readyState !== 1) return; this.readyState = 3; this.fire("close", { code: 1000, reason }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close", { code: 1000, reason: "" }); }
  }
  return { FakeWS, sockets };
}

const say = (text) => ({ type: "agent_response", agent_response_event: { agent_response: text } });
const complete = { type: "agent_response_complete" };
const toolCall = (id, name, parameters) => ({ type: "client_tool_call", client_tool_call: { tool_call_id: id, tool_name: name, parameters } });

function harness(script, opts) {
  const { FakeWS, sockets } = fakeSocket(script, opts);
  const said = [], logged = [];
  const conversation = { id: null, send: null };
  const echo = { echo: { step: (a) => `Echo ${a.text}`, run: async (a) => `echoed ${a.text}` } };
  const go = (envelope = { hello: 1 }, tools = echo) => converse({
    key: "k", agentId: "a", envelope, promptOverride: {}, tools, drafts: new Drafts(), log: (e) => logged.push(e), conversation,
    say: (s) => said.push(s), deps: { WebSocket: FakeWS, signedUrl: async () => "wss://fake", timing: FAST },
  });
  return { go, said, logged, sockets, conversation };
}

test("default timings are unchanged", () => {
  assert.deepEqual({ quiet: TIMING.quiet, toolGrace: TIMING.toolGrace, idle: TIMING.idle }, { quiet: 2500, toolGrace: 45_000, idle: 12_000 });
});

test("sends the envelope, prints the reply, finishes shortly after complete", async () => {
  const h = harness((ws, msg) => { if (msg.type === "user_message") { ws.emit(say("All done.")); ws.emit(complete); } });
  const { state, reason } = await h.go({ project: "x" });
  assert.equal(reason, "complete");
  assert.deepEqual(state.replies, ["All done."]);
  assert.equal(state.conversationId, "conv_test");
  const ws = h.sockets[0];
  assert.equal(ws.sent[0].type, "conversation_initiation_client_data");
  assert.deepEqual(JSON.parse(ws.sent.find((m) => m.type === "user_message").text), { project: "x" });
  assert.deepEqual(h.said, ["All done."]);
  assert.deepEqual(h.conversation, { id: null, send: null }); // cleared once the conversation ends
});

test("an empty complete before the agent did anything doesn't end the conversation", async () => {
  let seenConversation = null;
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit(complete); setTimeout(() => ws.emit(toolCall("t1", "echo", { text: "a" })), 60); }
    if (msg.type === "client_tool_result") { ws.emit(say("Finished.")); ws.emit(complete); }
  });
  const echo = { echo: { step: null, run: async () => { seenConversation = { ...h.conversation }; return "ok"; } } };
  const { state, reason } = await h.go({}, echo);
  assert.equal(reason, "complete");
  assert.equal(state.toolCalls, 1);
  assert.equal(seenConversation.id, "conv_test"); // tools see the live conversation
  assert.equal(typeof seenConversation.send, "function");
});

test("tool calls run locally, results go back, failures are marked as errors", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit(toolCall("t1", "echo", { text: "hi" })); ws.emit(toolCall("t2", "missing_tool", {})); }
    if (msg.type === "client_tool_result" && ws.sent.filter((m) => m.type === "client_tool_result").length === 2) { ws.emit(say("Done.")); ws.emit(complete); }
  });
  const { state } = await h.go();
  const results = h.sockets[0].sent.filter((m) => m.type === "client_tool_result").sort((a, b) => a.tool_call_id.localeCompare(b.tool_call_id));
  assert.deepEqual(results.map((r) => [r.tool_call_id, r.is_error]), [["t1", false], ["t2", true]]);
  assert.equal(results[0].result, "echoed hi");
  assert.match(results[1].result, /does not provide a "missing_tool" tool/);
  assert.equal(state.steps.length, 2);
  assert.ok(h.said.includes("› Echo hi"));
});

test("a complete after tool work with no text waits the long grace, not the short one", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") ws.emit(toolCall("t1", "echo", { text: "a" }));
    if (msg.type === "client_tool_result") { ws.emit(complete); setTimeout(() => ws.emit(say("Late answer.")), 100); setTimeout(() => ws.emit(complete), 110); }
  });
  const { state, reason } = await h.go();
  assert.equal(reason, "complete");
  assert.deepEqual(state.replies, ["Late answer."]); // still listening 100 ms later (quiet is 20 ms)
});

test("text with no complete at all ends as idle", async () => {
  const h = harness((ws, msg) => { if (msg.type === "user_message") ws.emit(say("Hello")); });
  const { reason } = await h.go();
  assert.equal(reason, "idle");
});

test("plan blocks: shown as one line, logged in full, kept on the state, not a reply", async () => {
  const plan = "Goal: 20 s promo\nScenes: 4\nAudio: narration and music";
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit(say("```plan\n" + plan + "\n```")); ws.emit(toolCall("t1", "echo", { text: "go" })); }
    if (msg.type === "client_tool_result") { ws.emit(say("Built it.")); ws.emit(complete); }
  });
  const { state } = await h.go();
  assert.equal(state.plan, plan);
  assert.deepEqual(state.replies, ["Built it."]);
  assert.equal(h.said[0], "› Plan: Goal: 20 s promo (+2 more lines; hf-elevenagent watch shows it all)");
  assert.deepEqual(h.logged.filter((e) => e.type === "plan").map((e) => e.text), [plan]);
  assert.ok(!h.sockets[0].sent.some((m) => m.type === "user_message" && m.text === PLAN_NUDGE));
});

test("a turn that ends on a plan alone gets one nudge, then carries on", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message" && msg.text !== PLAN_NUDGE) { ws.emit(say("```plan\nStep 1\nStep 2\n```")); ws.emit(complete); }
    if (msg.type === "user_message" && msg.text === PLAN_NUDGE) ws.emit(toolCall("t1", "echo", { text: "x" }));
    if (msg.type === "client_tool_result") { ws.emit(say("Done.")); ws.emit(complete); }
  });
  const { state, reason } = await h.go();
  assert.equal(reason, "complete");
  assert.equal(state.nudges, 1);
  assert.equal(h.sockets[0].sent.filter((m) => m.text === PLAN_NUDGE).length, 1);
  assert.ok(h.logged.some((e) => e.type === "nudge"));
});

test("plans are nudged at most twice", async () => {
  const h = harness((ws, msg) => { if (msg.type === "user_message") { ws.emit(say("```plan\nonly a plan\n```")); ws.emit(complete); } });
  const run = h.go();
  await tick(400);
  h.sockets[0].drop("test over");
  const { state } = await run;
  assert.equal(state.nudges, 2);
});

test("takePlans and planNote", () => {
  const { shown, plans } = takePlans("Here goes.\n```plan\n1. Audio\n2. Draft\n```\nStarting.");
  assert.deepEqual(plans, ["1. Audio\n2. Draft"]);
  assert.equal(shown, "Here goes.\n\nStarting.");
  assert.equal(takePlans("```plan\nunclosed plan").plans[0], "unclosed plan");
  assert.equal(takePlans("```html file=index.html\n<p>\n```").plans.length, 0);
  assert.equal(planNote("Just one line"), "› Plan: Just one line");
});

test("drafted files and plans in one reply both come out of the shown text", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit(say("```plan\nWrite it\n```\n```html file=index.html\n<p>x</p>\n```")); ws.emit(complete); }
  });
  const { state, reason } = await h.go();
  assert.equal(reason, "complete"); // a draft counts as text, so this is a finished turn
  assert.equal(state.plan, "Write it");
  assert.deepEqual(h.said, ["› Plan: Write it", "› Drafted index.html (1 lines)"]);
});

test("runConversations retries once when the model never answered", async () => {
  const calls = [];
  const fake = [
    { state: { conversationId: "c1", toolCalls: 0, replies: [], steps: [] }, reason: "closed" },
    { state: { conversationId: "c2", toolCalls: 0, replies: ["Hi"], steps: [], completeSinceTool: true, textSinceTool: true }, reason: "complete" },
  ];
  const said = [];
  const r = await runConversations({
    envelopeFor: async (resume) => ({ resume }), ctx: { changed: new Set() }, log: () => {}, say: (s) => said.push(s),
    converseOnce: async (env) => { calls.push(env); return fake[calls.length - 1]; },
    charging: async () => ({ termination: "All LLMs have failed" }),
  });
  assert.equal(r.attempts.length, 2);
  assert.equal(calls[1].resume, null);
  assert.match(said[0], /didn't answer \(All LLMs have failed\)\. Trying once more/);
});

test("runConversations resumes with the steps, files and plan so far, at most twice", async () => {
  const envs = [];
  const partway = (n) => ({ state: { conversationId: "c" + n, toolCalls: 2, replies: ["working"], steps: [`step ${n}`], plan: n === 1 ? "Scenes: 3" : null }, reason: "closed" });
  const r = await runConversations({
    envelopeFor: async (resume) => { envs.push(resume); return { resume }; },
    ctx: { changed: new Set(["index.html"]) }, log: () => {}, say: () => {},
    converseOnce: async () => partway(envs.length),
    charging: async () => ({ termination: "All LLMs have failed" }),
  });
  assert.equal(r.resumes, 2);
  assert.equal(r.attempts.length, 3);
  assert.equal(envs[0], null);
  assert.deepEqual(envs[1].steps_already_done, ["step 1"]);
  assert.deepEqual(envs[1].files_already_changed, ["index.html"]);
  assert.equal(envs[1].plan_so_far, "Scenes: 3");
  assert.match(envs[1].note, /don't read those again/);
  assert.match(envs[1].note, /plan_so_far/);
  assert.equal(envs[2].plan_so_far, "Scenes: 3"); // the latest plan carries through a second resume
  assert.deepEqual(envs[2].steps_already_done, ["step 1", "step 2"]);
});

test("end to end: a dropped conversation resumes in a new one with the plan and fresh file context", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-bridge-")));
  fs.writeFileSync(path.join(root, "index.html"), "<h1>Old</h1>\n");
  const ctx = { changed: new Set(), drafts: new Drafts(), conversation: { id: null, send: null }, assets: false, cfg: {} };
  const project = new Project(root);
  const tools = makeTools(project, ctx);
  let n = 0;
  const { FakeWS, sockets } = fakeSocket((ws, msg) => {
    const first = sockets.indexOf(ws) === 0;
    if (msg.type === "user_message" && first) {
      ws.emit(say("```plan\n1 retitle\n2 check\n```"));
      ws.emit(toolCall("e1", "edit_file", { path: "index.html", old_text: "Old", new_text: "New" }));
    }
    if (msg.type === "client_tool_result" && first) ws.drop("All LLMs have failed");
    if (msg.type === "user_message" && !first) { ws.emit(say("Retitled it.")); ws.emit(complete); }
  }, { conversationId: "conv_e2e" });
  const r = await runConversations({
    envelopeFor: async (resume) => ({ ...(await projectContext(project, tools)), ...(resume ? { resume_after_failure: resume } : {}) }),
    ctx, log: () => {}, say: () => {},
    converseOnce: (envelope) => converse({ key: "k", agentId: "a", envelope, promptOverride: {}, tools, drafts: ctx.drafts, log: () => {}, conversation: ctx.conversation, say: () => {}, deps: { WebSocket: FakeWS, signedUrl: async () => `wss://fake/${++n}`, timing: FAST } }),
    charging: async () => ({ termination: "All LLMs have failed" }),
  });
  assert.equal(r.resumes, 1);
  const second = JSON.parse(sockets[1].sent.find((m) => m.type === "user_message").text);
  assert.equal(second.resume_after_failure.plan_so_far, "1 retitle\n2 check");
  assert.deepEqual(second.resume_after_failure.files_already_changed, ["index.html"]);
  assert.match(second.main_composition.content, /1\t<h1>New<\/h1>/); // re-read after the edit
  assert.equal(fs.readFileSync(path.join(root, "index.html"), "utf8"), "<h1>New</h1>\n");
});

test("projectContext: file list with sizes, hidden folders counted, main composition numbered", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-ctx-")));
  fs.writeFileSync(path.join(root, "index.html"), "<html>\n</html>\n");
  fs.mkdirSync(path.join(root, ".thumbnails")); fs.writeFileSync(path.join(root, ".thumbnails", "a.jpg"), "x");
  fs.mkdirSync(path.join(root, "assets")); fs.writeFileSync(path.join(root, "assets", "vo.mp3"), Buffer.alloc(2048));
  const tools = makeTools(new Project(root), { changed: new Set(), drafts: new Drafts(), conversation: {} });
  const c = await projectContext(new Project(root), tools);
  assert.deepEqual(c.project_files.files.sort(), ["assets/vo.mp3  2.0 KB", "index.html  15 B"]);
  assert.deepEqual(c.project_files.hidden_folders, { ".thumbnails/": "1 file" });
  assert.equal(c.main_composition.content, "index.html — lines 1-3 of 3\n1\t<html>\n2\t</html>\n3\t");
  fs.rmSync(path.join(root, "index.html"));
  assert.equal((await projectContext(new Project(root), tools)).main_composition, null);
});

test("guideContext: full text with a note, truncated past the cap, null when there is no guide", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-guide-")));
  const g = path.join(root, "hyperframes", "SKILL.md");
  fs.mkdirSync(path.join(root, "hyperframes", "references"), { recursive: true });
  fs.writeFileSync(g, "# Guide\nRules.\n");
  fs.writeFileSync(path.join(root, "hyperframes", "references", "format.md"), "x");
  const project = new Project(root);
  project.skillRoots = [];
  const c = guideContext(project, { abs: g, ref: g });
  assert.equal(c.required_guide.text, "# Guide\nRules.\n");
  assert.match(c.required_guide.note, /don't read it again/);
  assert.deepEqual(c.other_guides, [path.join(root, "hyperframes", "references", "format.md")]);
  fs.writeFileSync(g, "y".repeat(50_000));
  assert.match(guideContext(project, { abs: g, ref: g }).required_guide.text, /\[guide truncated here\]$/);
  assert.equal(guideContext(project, null).required_guide, null);
});

// look_at_frames sends its image as a user message; once the agent's turn ends the
// platform answers that message again. The echo carries our message id.
const echoOf = (text, id = FRAME_ID_PREFIX + "x-1") => ({ type: "agent_response", agent_response_event: { agent_response: text, in_response_to_ids: [id] } });

test("a frames echo after the final answer is hidden, logged, and ends the run quickly", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") ws.emit(toolCall("t1", "echo", { text: "look" }));
    if (msg.type === "client_tool_result") { ws.emit(say("The title is fixed.")); ws.emit(complete); setTimeout(() => { ws.emit(echoOf("The previous answer was complete.")); ws.emit(complete); }, 5); }
  });
  const t0 = Date.now();
  const { state, reason } = await h.go();
  assert.equal(reason, "complete");
  assert.deepEqual(state.replies, ["The title is fixed."], "the echo is not a reply, so it never becomes the remembered result");
  assert.ok(!h.said.some((s) => /previous answer/.test(s)), "the echo is not shown");
  assert.equal(h.logged.filter((e) => e.type === "frames_echo").length, 1);
  assert.ok(Date.now() - t0 < FAST.toolGrace, "ended on the short quiet timer, not the long tool grace");
});

test("an echo after tool work with no reply yet is shown: it is the agent's only answer", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") ws.emit(toolCall("t1", "echo", { text: "look" }));
    if (msg.type === "client_tool_result") { ws.emit(complete); setTimeout(() => { ws.emit(echoOf("Nothing more to add.")); ws.emit(complete); }, 5); }
  });
  const t0 = Date.now();
  const { state, reason } = await h.go();
  assert.equal(reason, "complete");
  assert.deepEqual(state.replies, ["Nothing more to add."]);
  assert.ok(Date.now() - t0 < FAST.toolGrace);
});

test("an echo turn in which the agent does new work is shown", async () => {
  let results = 0;
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") ws.emit(toolCall("t1", "echo", { text: "first look" }));
    if (msg.type === "client_tool_result") {
      results++;
      if (results === 1) { ws.emit(say("Fixed the overlap.")); ws.emit(complete); setTimeout(() => ws.emit(toolCall("t2", "echo", { text: "second look" })), 5); }
      if (results === 2) { ws.emit(echoOf("Checked again: no overlap remains.")); ws.emit(complete); }
    }
  });
  const { state } = await h.go();
  assert.deepEqual(state.replies, ["Fixed the overlap.", "Checked again: no overlap remains."]);
  assert.ok(!h.logged.some((e) => e.type === "frames_echo"));
});

test("an ordinary reply is never mistaken for an echo", async () => {
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit({ type: "agent_response", agent_response_event: { agent_response: "Hello.", in_response_to_ids: ["user-1"] } }); ws.emit(complete); }
  });
  const { state } = await h.go();
  assert.deepEqual(state.replies, ["Hello."]);
});

test("requestCtx tells tools which model and agent the request runs on", () => {
  const ctx = requestCtx({ key: "k", cfg: {}, assets: true, model: "claude-opus-5-5", agentId: "agent_x" });
  assert.equal(ctx.model, "claude-opus-5-5");
  assert.equal(ctx.agentId, "agent_x");
  assert.deepEqual(ctx.conversation, { id: null, send: null });
  assert.equal(requestCtx({ key: "k", cfg: {}, assets: false }).model, null);
});

// ---------- the answer HyperFrames shows ----------
test("closing: narration before tool work is dropped, the answer after it is kept", async () => {
  let results = 0;
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") { ws.emit(say("Using Belle, a friendly voice.")); ws.emit(toolCall("t1", "echo", { text: "a" })); }
    if (msg.type === "client_tool_result") {
      results++;
      if (results === 1) { ws.emit(say("Now the music.")); ws.emit(toolCall("t2", "echo", { text: "b" })); }
      if (results === 2) { ws.emit(say("I built the promo.")); ws.emit(complete); }
    }
  });
  const { state } = await h.go();
  assert.deepEqual(state.closing, ["I built the promo."]);
  assert.equal(state.replies.length, 3, "replies still holds everything that was said");
});

test("closing: work the agent adds after it has answered keeps the answer and adds the follow-up", async () => {
  let results = 0;
  const h = harness((ws, msg) => {
    if (msg.type === "user_message") ws.emit(toolCall("t1", "echo", { text: "first look" }));
    if (msg.type === "client_tool_result") {
      results++;
      if (results === 1) {
        ws.emit(say("I built the promo.")); ws.emit(complete);
        setTimeout(() => { ws.emit(echoOf("My last answer did finish; one loose end.")); ws.emit(complete); ws.emit(toolCall("t2", "echo", { text: "recheck" })); }, 5);
      }
      if (results === 2) { ws.emit(echoOf("The check passed.")); ws.emit(complete); }
    }
  });
  const { state } = await h.go();
  assert.deepEqual(state.closing, ["I built the promo.", "The check passed."]);
  assert.ok(!h.said.some((s) => /loose end/.test(s)), "the hidden echo is not part of the answer");
});

test("oneLine and finalLine: the chat message is one line, answer first, short stats last", async () => {
  const { oneLine, finalLine } = await import("../src/bridge.mjs");
  assert.equal(oneLine("I built it.\n\nChecks:\n- lint passed\n* frames look right\n\n## Next\nRender when happy."), "I built it. Checks: • lint passed • frames look right Next Render when happy.");
  assert.equal(oneLine("  a \n\n\n b  "), "a b");
  assert.equal(oneLine(""), "");
  const long = oneLine("word ".repeat(2000), 100);
  assert.ok(long.length <= 100 && long.endsWith("…"));
  const line = finalLine({ answer: "I built the promo.\n\nThe check passed.", stats: "claude-opus-5-5 low · 52 credits · 104.2s" });
  assert.equal(line, "I built the promo. The check passed.  — claude-opus-5-5 low · 52 credits · 104.2s");
  assert.ok(!line.includes("\n"));
  assert.equal(finalLine({ answer: "ignored", failure: "✗ The model stopped partway.\n  Send \"continue\" to carry on.", stats: "9s" }), "✗ The model stopped partway. Send \"continue\" to carry on.  — 9s");
  assert.equal(finalLine({ answer: "", stats: "9s" }), "— 9s");
});
