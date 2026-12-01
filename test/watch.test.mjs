// The watch status line between requests.
import test from "node:test";
import assert from "node:assert/strict";
import { idleMessage } from "../src/watch.mjs";

test("idleMessage: shows the model and the keys when there is room, and always fits", () => {
  const on = { using: "claude-opus-5-5 low", keys: true };
  assert.equal(idleMessage(200, on), "○ waiting for the next HyperFrames request · claude-opus-5-5 low  (m change model · q quit)");
  assert.equal(idleMessage(70, on), "○ waiting · claude-opus-5-5 low  (m change model · q quit)");
  assert.equal(idleMessage(45, on), "○ waiting for a request…  (m model · q quit)");
  for (let room = 0; room <= 120; room++) assert.ok(idleMessage(room, on).length <= room, `fits in ${room} columns`);
});

test("idleMessage: without a keyboard it offers no keys", () => {
  assert.equal(idleMessage(200, { using: "claude-opus-5-5 low", keys: false }), "○ waiting for the next HyperFrames request…  (ctrl-c to quit)");
  assert.doesNotMatch(idleMessage(200, { keys: false }), /\bm\b/);
  assert.equal(idleMessage(12), "○ waiting…");
});
