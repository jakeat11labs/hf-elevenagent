import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadTemplate, promptSections, joinPrompt, splitPrompt } from "../src/template.mjs";
import { makeTools, toolDefinitions } from "../src/tools/index.mjs";
import { Project, Drafts } from "../src/project.mjs";
import { evaluate } from "../src/setup.mjs";

const T = loadTemplate();

test("the template loads with every part", () => {
  for (const k of ["name", "tags", "first_message", "language", "prompt", "tools", "conversation", "overrides", "hash"]) assert.ok(k in T, k);
  assert.match(T.hash, /^[0-9a-f]{12}$/);
  assert.equal(loadTemplate().hash, T.hash, "hash is stable");
  assert.ok(T.prompt.prompt.startsWith("# Role\n"));
  assert.equal(T.prompt.llm && typeof T.prompt.llm, "string");
});

test("prompt sections join and split back losslessly", () => {
  const sections = promptSections();
  assert.ok(sections.length >= 2);
  assert.equal(joinPrompt(sections), T.prompt.prompt);
  assert.deepEqual([...splitPrompt(T.prompt.prompt).keys()], sections.map((s) => s.heading));
});

test("every definition has an implementation and the other way round", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hfe-"));
  const tools = makeTools(new Project(fs.realpathSync(root)), { assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } });
  const names = toolDefinitions().map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "tool names are unique");
  assert.deepEqual(Object.keys(tools).sort(), [...names].sort());
  for (const t of Object.values(tools)) assert.equal(typeof t.run, "function");
});

test("a live agent built from the template compares clean, and drift is reported", () => {
  const agent = {
    agent_id: "a", name: "n", tags: ["elevenagents-harness"],
    conversation_config: {
      conversation: structuredClone(T.conversation),
      agent: { prompt: { ...structuredClone(T.prompt), tools: structuredClone(T.tools) } },
    },
    platform_settings: { overrides: structuredClone(T.overrides) },
  };
  assert.deepEqual(evaluate(agent).issues, []);
  const p = agent.conversation_config.agent.prompt;
  p.tools = p.tools.filter((t) => t.name !== "render_status");
  p.tools.find((t) => t.name === "read_file").description += "!";
  p.tools.push({ ...structuredClone(p.tools[0]), name: "old_tool" });
  p.prompt += "\nmore";
  p.llm = "some-other-model"; // the owner's choice: not drift
  agent.conversation_config.conversation.file_input = { enabled: false };
  const f = evaluate(agent);
  assert.deepEqual(f.missing, ["render_status"]);
  assert.deepEqual(f.changed, [{ name: "read_file", what: ["description"] }]);
  assert.deepEqual(f.extra, ["old_tool"]);
  assert.equal(f.promptDiffers, true);
  assert.deepEqual(f.settings, ["file input setting differs"]);
  assert.equal(f.candidate, true);
});
