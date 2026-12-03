// Setup's changes to HyperFrames' own files, the key permission checks and the
// new defaults. Offline: a temp folder stands in for HyperFrames' settings
// folder (HF_ELEVENAGENT_HF_DIR), and fetch is stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS } from "../src/core.mjs";
import {
  HF_BACKUP, addToHyperFrames, chooseInHyperFrames, createAgent, evaluate, hfEntryId, hyperFramesChoice, hyperFramesEntry, isNewer, keyAccess, parseArgs,
  removeFromHyperFrames, stampTags, syncAgent, writtenBy,
} from "../src/setup.mjs";
import { SFX_MODEL } from "../src/tools/sfx.mjs";
import { STT_MODEL } from "../src/tools/transcribe.mjs";
import { IMAGE_MODEL, VIDEO_MODEL } from "../src/tools/images.mjs";

const LAUNCHER = "/Users/someone/.local/bin/hf-elevenagent";
const OTHER = { id: "custom:cursor-opus", label: "Cursor · Opus", command: "/Users/someone/.local/bin/hf-cursor", args: ["--model", "x"], extra_field: 1 };

function hfDir({ harnesses, choice, raw } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-hf-"));
  if (raw !== undefined) fs.writeFileSync(path.join(dir, "custom-harnesses.json"), raw);
  else if (harnesses !== undefined) fs.writeFileSync(path.join(dir, "custom-harnesses.json"), JSON.stringify(harnesses, null, 2));
  if (choice !== undefined) fs.writeFileSync(path.join(dir, "harness.json"), JSON.stringify(choice));
  process.env.HF_ELEVENAGENT_HF_DIR = dir;
  return dir;
}
const readList = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "custom-harnesses.json"), "utf8"));
test.afterEach(() => { delete process.env.HF_ELEVENAGENT_HF_DIR; });

test("hfEntryId matches HyperFrames' own ids", () => {
  assert.equal(hfEntryId("ElevenAgents"), "custom:elevenagents");
  assert.equal(hfEntryId("Cursor · Opus 5.5"), "custom:cursor-opus-5-5");
  assert.equal(hfEntryId("ElevenAgents", ["custom:elevenagents", "custom:elevenagents-2"]), "custom:elevenagents-3");
  assert.equal(hfEntryId("!!!"), "custom:agent");
});

test("adds our entry, keeps every other entry and field, and backs the list up", () => {
  const before = { harnesses: [OTHER], version_note: "keep me" };
  const dir = hfDir({ harnesses: before });
  const r = addToHyperFrames({ launcher: LAUNCHER });
  assert.ok(r.ok && !r.already);
  assert.deepEqual(r.entry, { id: "custom:elevenagents", label: "ElevenAgents", command: LAUNCHER, args: [] });
  const after = readList(dir);
  assert.equal(after.version_note, "keep me");
  assert.deepEqual(after.harnesses, [OTHER, r.entry]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP), "utf8")), before);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  // What HyperFrames requires of an entry when it reads the file.
  assert.ok(r.entry.id.startsWith("custom:") && typeof r.entry.label === "string" && typeof r.entry.command === "string" && Array.isArray(r.entry.args));
});

test("adding twice changes nothing the second time", () => {
  const dir = hfDir({ harnesses: { harnesses: [OTHER] } });
  addToHyperFrames({ launcher: LAUNCHER });
  const text = fs.readFileSync(path.join(dir, "custom-harnesses.json"), "utf8");
  fs.rmSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP));
  const r = addToHyperFrames({ launcher: LAUNCHER });
  assert.ok(r.ok && r.already);
  assert.equal(fs.readFileSync(path.join(dir, "custom-harnesses.json"), "utf8"), text);
  assert.ok(!fs.existsSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP)), "no write, so no new backup");
});

test("an existing entry for our launcher counts, whatever its name", () => {
  const mine = { id: "custom:my-voice-agent", label: "My voice agent", command: LAUNCHER, args: ["--effort", "low"] };
  hfDir({ harnesses: { harnesses: [mine] } });
  assert.deepEqual(hyperFramesEntry(LAUNCHER), mine);
  assert.deepEqual(addToHyperFrames({ launcher: LAUNCHER }).entry, mine);
});

test("a taken id gets a number, like HyperFrames does", () => {
  const taken = { id: "custom:elevenagents", label: "ElevenAgents", command: "/somewhere/else", args: [] };
  const dir = hfDir({ harnesses: { harnesses: [taken] } });
  assert.equal(addToHyperFrames({ launcher: LAUNCHER }).entry.id, "custom:elevenagents-2");
  assert.equal(readList(dir).harnesses.length, 2);
});

test("creates the list when HyperFrames has none yet, but never its folder", () => {
  const dir = hfDir();
  const r = addToHyperFrames({ launcher: LAUNCHER });
  assert.ok(r.ok && r.backup === null);
  assert.deepEqual(readList(dir), { harnesses: [r.entry] });

  process.env.HF_ELEVENAGENT_HF_DIR = path.join(dir, "not-there");
  const r2 = addToHyperFrames({ launcher: LAUNCHER });
  assert.equal(r2.ok, false);
  assert.match(r2.why, /hasn't been opened/);
  assert.ok(!fs.existsSync(path.join(dir, "not-there")));
});

test("leaves a damaged or unexpected list alone", () => {
  for (const raw of ["{ not json", "[1,2]", JSON.stringify({ harnesses: "nope" })]) {
    const dir = hfDir({ raw });
    const r = addToHyperFrames({ launcher: LAUNCHER });
    assert.equal(r.ok, false, raw);
    assert.equal(fs.readFileSync(path.join(dir, "custom-harnesses.json"), "utf8"), raw);
    assert.ok(!fs.existsSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP)));
  }
});

test("choosing the agent writes only the engine, after a backup", () => {
  const dir = hfDir({ harnesses: { harnesses: [] }, choice: { engine: "claude", other: true } });
  const r = chooseInHyperFrames("custom:elevenagents");
  assert.ok(r.ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "harness.json"), "utf8")), { engine: "custom:elevenagents", other: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "harness.json" + HF_BACKUP), "utf8")), { engine: "claude", other: true });
  assert.equal(hyperFramesChoice(), "custom:elevenagents");
});

test("removing takes out only our entries and marks a chosen one removed", () => {
  const ours = { id: "custom:elevenagents", label: "ElevenAgents", command: LAUNCHER, args: [] };
  const dir = hfDir({ harnesses: { harnesses: [OTHER, ours], keep: 1 }, choice: { engine: "custom:elevenagents" } });
  const r = removeFromHyperFrames({ launcher: LAUNCHER });
  assert.deepEqual(r.removed, [ours]);
  assert.ok(r.wasChosen);
  assert.deepEqual(readList(dir), { harnesses: [OTHER], keep: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "harness.json"), "utf8")), { engine: "removed:ElevenAgents" });
  assert.equal(readList(dir).harnesses.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP), "utf8")).harnesses.length, 2);
});

test("removing when there's nothing of ours writes nothing", () => {
  const dir = hfDir({ harnesses: { harnesses: [OTHER] }, choice: { engine: "custom:cursor-opus" } });
  const r = removeFromHyperFrames({ launcher: LAUNCHER });
  assert.deepEqual(r.removed, []);
  assert.ok(!fs.existsSync(path.join(dir, "custom-harnesses.json" + HF_BACKUP)));
  assert.equal(hyperFramesChoice(), "custom:cursor-opus");
  hfDir(); // no file at all
  assert.deepEqual(removeFromHyperFrames({ launcher: LAUNCHER }).removed, []);
});

test("parseArgs reads --yes and --agent", () => {
  assert.deepEqual(parseArgs([]), { yes: false, agent: null });
  assert.deepEqual(parseArgs(["--yes", "--agent", "agent_123abc"]), { yes: true, agent: "agent_123abc" });
  assert.deepEqual(parseArgs(["--agent=agent_9"]), { yes: false, agent: "agent_9" });
  assert.equal(parseArgs(["--agent"]).agent, "");
});

test("keyAccess reads each free check's refusal", async (t) => {
  const reply = (status, detail) => new Response(JSON.stringify({ detail }), { status });
  const run = async (routes) => {
    const seen = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const u = String(url);
      seen.push([init.method, u.replace("https://api.elevenlabs.io", "")]);
      for (const [part, res] of routes) if (u.includes(part)) return res();
      throw new Error("unexpected " + u);
    });
    const r = await keyAccess("sk_test");
    t.mock.restoreAll();
    return { states: Object.fromEntries(r.map((a) => [a.name, a.state])), seen };
  };
  const ok = await run([
    ["/v1/text-to-speech/", () => reply(404, { status: "voice_not_found", message: "A voice with voice_id 'zzzzzzzzzzzzzzzzzzzz' was not found." })],
    ["/v1/sound-generation", () => reply(422, [{ type: "missing", loc: ["body", "text"] }])],
    ["/v1/speech-to-text", () => reply(400, { status: "invalid_parameters", message: "Must provide either file or a URL parameter." })],
  ]);
  assert.deepEqual(ok.states, { Agents: "yes", "Text to Speech": "yes", "Sound Effects": "yes", "Speech to Text": "yes", Music: "unchecked", "Image & Video": "unchecked" });
  assert.ok(ok.seen.every(([m]) => m === "POST"));
  const denied = { status: "missing_permissions", message: "The API key you used is missing the permission text_to_speech to execute this operation." };
  const no = await run([
    ["/v1/text-to-speech/", () => reply(401, denied)],
    ["/v1/sound-generation", () => reply(401, { ...denied, message: denied.message.replace("text_to_speech", "sound_generation") })],
    ["/v1/speech-to-text", () => reply(500, { message: "boom" })],
  ]);
  assert.deepEqual([no.states["Text to Speech"], no.states["Sound Effects"], no.states["Speech to Text"]], ["no", "no", "unchecked"]);
});

test("DEFAULTS name the settings the tools use, with the same values", () => {
  assert.equal(DEFAULTS.sfx_model, SFX_MODEL);
  assert.equal(DEFAULTS.stt_model, STT_MODEL);
  assert.equal(DEFAULTS.image_model, IMAGE_MODEL);
  assert.equal(DEFAULTS.video_model, VIDEO_MODEL);
  assert.equal(DEFAULTS.video_tools, false);
  assert.equal(DEFAULTS.video_resolution, "720p");
});

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

test("the version tag is read, replaced and compared by number", () => {
  assert.equal(writtenBy(["hyperframes", "hf-elevenagent-v0.5.6"]), "0.5.6");
  assert.equal(writtenBy(["hyperframes"]), null);
  assert.deepEqual(stampTags(["a", "hf-elevenagent-v0.4.0", "b"], "0.5.6"), ["a", "b", "hf-elevenagent-v0.5.6"]);
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.5.6", "0.5.6"), false);
  assert.equal(isNewer("0.5.5", "0.5.6"), false);
  assert.equal(evaluate({ agent_id: "a", tags: ["hf-elevenagent-v99.0.0"] }).newer, "99.0.0");
  assert.equal(evaluate({ agent_id: "a", tags: ["hf-elevenagent-v0.0.1"] }).newer, null);
  assert.equal(evaluate({ agent_id: "a" }).newer, null);
});

// A stubbed ElevenLabs that records every call and answers POSTs with new ids.
function fakeApi(t, agent) {
  const seen = [];
  let n = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url).replace("https://api.elevenlabs.io", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method, url: u, body });
    const json = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (init.method === "GET" && u.startsWith("/v1/convai/agents/")) return json(agent);
    if (init.method === "POST" && u === "/v1/convai/tools") return json({ id: `tool_${++n}` });
    if (init.method === "POST" && u === "/v1/convai/agents/create") return json({ agent_id: "agent_new" });
    if (init.method === "PATCH") return json({});
    throw new Error(`unexpected ${init.method} ${u}`);
  });
  return seen;
}

test("an agent written by a newer version is never updated by an older one", async (t) => {
  const agent = { agent_id: "agent_x", name: "Shared", tags: ["elevenagents-harness", "hf-elevenagent-v99.0.0"], conversation_config: { agent: { prompt: { tool_ids: [] } } } };
  const seen = fakeApi(t, agent);
  await assert.rejects(syncAgent("sk_test", { id: "agent_x" }), /set up by hf-elevenagent 99\.0\.0, newer than this copy/);
  assert.deepEqual(seen.map((c) => c.method), ["GET"]); // read only: nothing created or changed
});

test("creating or updating an agent stamps this version on it", async (t) => {
  const agent = { agent_id: "agent_x", name: "Old", tags: ["elevenagents-harness", "hf-elevenagent-v0.0.1"], conversation_config: { agent: { prompt: { tool_ids: [] } } } };
  const seen = fakeApi(t, agent);
  await syncAgent("sk_test", { id: "agent_x" });
  const patch = seen.find((c) => c.method === "PATCH" && c.url === "/v1/convai/agents/agent_x");
  assert.deepEqual(patch.body.tags, ["elevenagents-harness", `hf-elevenagent-v${VERSION}`]);
  t.mock.restoreAll();
  const seen2 = fakeApi(t, agent);
  assert.equal(await createAgent("sk_test"), "agent_new");
  const create = seen2.find((c) => c.url === "/v1/convai/agents/create");
  assert.equal(writtenBy(create.body.tags), VERSION);
  assert.ok(create.body.tags.includes("elevenagents-harness"));
});
