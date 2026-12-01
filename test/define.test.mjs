import test from "node:test";
import assert from "node:assert/strict";
import { expand, TOOL_DEFAULTS } from "../src/tools/_define.mjs";

const LITERAL_FIELDS = { is_system_provided: false, dynamic_variable: "", allowed_values: null, allowed_values_dynamic_variable: "", constant_value: "", is_omitted: false };

test("expand: tool-level boilerplate and top-level parameters object", () => {
  const t = expand({ name: "ping", description: "Ping it.", params: {} });
  assert.deepEqual(t, { ...TOOL_DEFAULTS, name: "ping", description: "Ping it.",
    parameters: { description: "Ping it.", dynamic_variable: "", is_omitted: false, type: "object", required: [], properties: {} } });
});

test("expand: scalar params and required flags", () => {
  const t = expand({ name: "x", description: "d", params: {
    a: { type: "string", description: "A", required: true }, n: { type: "integer", description: "N" },
    f: { type: "number", description: "F" }, b: { type: "boolean", description: "B" },
  } });
  assert.deepEqual(t.parameters.required, ["a"]);
  assert.deepEqual(t.parameters.properties.a, { type: "string", description: "A", enum: null, ...LITERAL_FIELDS });
  for (const k of ["n", "f", "b"]) assert.equal(t.parameters.properties[k].enum, null);
  assert.equal(t.parameters.properties.n.type, "integer");
});

test("expand: enum on a string", () => {
  const t = expand({ name: "x", description: "d", params: { mode: { type: "string", description: "M", enum: ["a", "b"] } } });
  assert.deepEqual(t.parameters.properties.mode.enum, ["a", "b"]);
  assert.throws(() => expand({ name: "x", description: "d", params: { n: { type: "integer", description: "N", enum: ["1"] } } }), /enum/);
});

test("expand: array of strings", () => {
  const t = expand({ name: "x", description: "d", params: { tags: { type: "array", description: "Tags", items: { type: "string", description: "A tag" } } } });
  assert.deepEqual(t.parameters.properties.tags, {
    description: "Tags", dynamic_variable: "", constant_value: null, is_omitted: false, type: "array",
    items: { type: "string", description: "A tag", enum: null, ...LITERAL_FIELDS },
  });
});

// The shape below is what ElevenLabs returned when a tool with this parameter
// was created through POST /v1/convai/tools and read back with GET.
test("expand: array of objects matches the live API read-back", () => {
  const t = expand({ name: "x", description: "d", params: { edits: { type: "array", description: "List of edits", required: true, items: {
    type: "object", description: "One edit", properties: {
      old_text: { type: "string", description: "Old", required: true },
      new_text: { type: "string", description: "New", required: true },
      replace_all: { type: "boolean", description: "All?" },
    } } } } });
  assert.deepEqual(t.parameters.required, ["edits"]);
  assert.deepEqual(t.parameters.properties.edits, {
    description: "List of edits", dynamic_variable: "", constant_value: null, is_omitted: false, type: "array",
    items: {
      description: "One edit", dynamic_variable: "", is_omitted: false, type: "object", required: ["old_text", "new_text"],
      properties: {
        old_text: { type: "string", description: "Old", enum: null, ...LITERAL_FIELDS },
        new_text: { type: "string", description: "New", enum: null, ...LITERAL_FIELDS },
        replace_all: { type: "boolean", description: "All?", enum: null, ...LITERAL_FIELDS },
      },
    },
  });
});

test("expand: nested object param", () => {
  const t = expand({ name: "x", description: "d", params: { opts: { type: "object", description: "Options", properties: { loop: { type: "boolean", description: "Loop" } } } } });
  assert.deepEqual(t.parameters.properties.opts, { description: "Options", dynamic_variable: "", is_omitted: false, type: "object", required: [],
    properties: { loop: { type: "boolean", description: "Loop", enum: null, ...LITERAL_FIELDS } } });
});

test("expand: config overrides tool-level settings", () => {
  const t = expand({ name: "x", description: "d", params: {}, config: { execution_mode: "async" } });
  assert.equal(t.execution_mode, "async");
  assert.equal(t.response_timeout_secs, 120);
});

test("expand: clear errors for bad definitions", () => {
  assert.throws(() => expand({ name: "Bad-Name", description: "d" }), /lower_snake_case/);
  assert.throws(() => expand({ name: "x", description: "" }), /description is required/);
  assert.throws(() => expand({ name: "x", description: "d", params: { a: { type: "string" } } }), /x\.a: description is required/);
  assert.throws(() => expand({ name: "x", description: "d", params: { a: { type: "date", description: "D" } } }), /unknown type/);
  assert.throws(() => expand({ name: "x", description: "d", params: { a: { type: "array", description: "A" } } }), /needs items/);
});
