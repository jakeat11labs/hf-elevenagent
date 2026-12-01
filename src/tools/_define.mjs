// Turns a compact tool definition into the full ElevenLabs client tool_config,
// in exactly the shape the API stores and returns (checked against a live
// read-back), so a definition and a live tool compare cleanly.
//
// Compact format:
//   { name, description, params: { key: { type, description, required?: true, enum?, items?, properties? } }, config? }
//   type: "string" | "integer" | "number" | "boolean" | "array" | "object"
//   enum:       allowed strings (string params only)
//   items:      the element schema of an array, itself a compact param (may be an object)
//   properties: the fields of an object, compact params keyed by name (required?: true marks required fields)
//   config:     optional overrides for tool-level settings (e.g. { execution_mode: "async" })

const LITERAL = new Set(["string", "integer", "number", "boolean"]);
const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

// Tool-level settings every client tool here shares. The agent waits 120s per
// call; tools must finish within TOOL_BUDGET_MS (110s) to leave headroom.
export const TOOL_DEFAULTS = Object.freeze({
  type: "client",
  response_timeout_secs: 120,
  disable_interruptions: false,
  interruption_mode: "allow",
  force_pre_tool_speech: false,
  pre_tool_speech: "off",
  assignments: [],
  tool_call_sound: null,
  tool_call_sound_behavior: "auto",
  tool_error_handling_mode: "passthrough",
  expects_response: true,
  dynamic_variables: { dynamic_variable_placeholders: {} },
  execution_mode: "immediate",
});

function param(p, where) {
  if (!p || typeof p !== "object") throw new Error(`${where}: expected a parameter definition object.`);
  if (typeof p.description !== "string" || !p.description.trim()) throw new Error(`${where}: description is required.`);
  if (p.type === "array") {
    if (!p.items) throw new Error(`${where}: an array parameter needs items.`);
    return { description: p.description, dynamic_variable: "", constant_value: null, is_omitted: false, type: "array", items: param(p.items, `${where}.items`) };
  }
  if (p.type === "object") return object(p.properties, p.description, where);
  if (!LITERAL.has(p.type)) throw new Error(`${where}: unknown type "${p.type}" (use string, integer, number, boolean, array or object).`);
  if (p.enum != null && (p.type !== "string" || !Array.isArray(p.enum) || !p.enum.every((v) => typeof v === "string"))) {
    throw new Error(`${where}: enum must be a list of strings on a string parameter.`);
  }
  return {
    type: p.type, description: p.description, enum: p.enum ? [...p.enum] : null, is_system_provided: false, dynamic_variable: "",
    allowed_values: null, allowed_values_dynamic_variable: "", constant_value: "", is_omitted: false,
  };
}

function object(props = {}, description, where) {
  if (!props || typeof props !== "object" || Array.isArray(props)) throw new Error(`${where}: properties must be an object keyed by parameter name.`);
  const properties = {};
  const required = [];
  for (const [k, v] of Object.entries(props)) {
    properties[k] = param(v, `${where}.${k}`);
    if (v.required === true) required.push(k);
  }
  return { description, dynamic_variable: "", is_omitted: false, type: "object", required, properties };
}

export function expand(def) {
  if (!def || typeof def !== "object") throw new Error("A tool definition must be an object.");
  const { name, description, params = {}, config = {} } = def;
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`Tool name "${name}" must be lower_snake_case.`);
  if (typeof description !== "string" || !description.trim()) throw new Error(`${name}: description is required.`);
  return {
    ...structuredClone(TOOL_DEFAULTS),
    ...structuredClone(config),
    name,
    description,
    parameters: object(params, description, name),
  };
}
