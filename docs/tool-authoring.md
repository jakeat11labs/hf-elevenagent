# Writing a tool

This is for anyone adding or changing one of the agent's client tools. A tool is one file in `src/tools/`. You should not need to edit any shared file to add one.

## How the pieces fit

- **`src/tools/<group>.mjs`** holds a group of tools: their definitions (what the agent sees) and their implementations (what runs on this computer).
- **`src/tools/index.mjs`** finds every `*.mjs` in `src/tools/` (except `index.mjs` and files starting with `_`) and merges them. It throws a clear error on a duplicate tool name, a definition with no implementation, or an implementation with no definition.
- **`src/tools/_define.mjs`** expands a compact definition into the full ElevenLabs client `tool_config`.
- **`src/template.mjs`** builds the agent definition from `agent/prompt/*.md`, `agent/settings.json` and the tool definitions. `setup` creates agents from it, and syncs existing agents to it.
- **`src/project.mjs`** holds what tools share: the project sandbox, the HyperFrames runner, render jobs, asset helpers and drafted files.

The repo is the source of truth for the agent. Nobody edits the live agent by hand any more.

## A tool module

```js
// src/tools/example.mjs
import { needWrite, assetTarget } from "../project.mjs";

export const order = 60; // optional: where these tools sit in the agent's list (default 100)

export const definitions = [ /* compact definitions, see below */ ];

export function tools(project, ctx) {
  return {
    my_tool: {
      step: (args) => `Doing the thing → ${args.output}`, // or null to stay quiet
      run: async (args) => {
        needWrite(project);
        // ...
        return "Short plain-text result for the agent.";
      },
    },
  };
}
```

- `definitions`: an array of compact definitions. Every name here needs an implementation in `tools()`, and the other way round.
- `tools(project, ctx)`: called once per HyperFrames request. Returns `{ [name]: { step, run } }`.
  - `step(args)` returns the one-line note shown to the user (`› …` in HyperFrames and in `hf-elevenagent watch`), or set `step: null` for tools the agent polls often.
  - `run(args)` returns a string, which is sent to the agent as the tool result. To report a failure, `throw new Error("…")`: the agent gets `Error: …` with `is_error: true`. Write error messages the agent can act on, such as "output must be a new file like assets/NAME.mp3."
- `order`: optional number. Tools are listed by module `order`, then file name. The existing groups use 10 (files), 20 (hyperframes), 25 (frames), 30 (speech), 40 (sfx), 50 (music), 55 (transcribe) and 60 (images).

Tool names are `lower_snake_case`. Parameter names are what `run()` receives, so keep them identical.

## The compact definition format

```js
{
  name: "multi_edit",
  description: "Apply several exact replacements to one UTF-8 file in order. Fails without writing if any edit does not match.",
  params: {
    path: { type: "string", description: "Relative file path", required: true },
    edits: {
      type: "array",
      description: "Edits to apply in order",
      required: true,
      items: {
        type: "object",
        description: "One replacement",
        properties: {
          old_text: { type: "string", description: "Exact nonempty existing text", required: true },
          new_text: { type: "string", description: "Replacement text", required: true },
          replace_all: { type: "boolean", description: "Replace every occurrence" },
        },
      },
    },
  },
  config: { response_timeout_secs: 120 }, // optional tool-level overrides; rarely needed
}
```

- `type`: `string`, `integer`, `number`, `boolean`, `array` or `object`.
- `description`: required on every parameter, including array `items` and object fields. The model reads these.
- `required: true`: marks the parameter (or object field) as required.
- `enum`: a list of strings, on string parameters only.
- `items`: the element schema of an array. It can itself be an object, as above.
- `properties`: the fields of an object parameter, in the same compact form.
- `config`: overrides for tool-level settings in `TOOL_DEFAULTS` (`src/tools/_define.mjs`), such as `execution_mode`. Every tool already gets `type: "client"`, `response_timeout_secs: 120`, `expects_response: true`, `pre_tool_speech: "off"` and `tool_error_handling_mode: "passthrough"`.

`expand()` writes exactly the shape ElevenLabs stores. We checked this by creating a tool with an array-of-objects parameter through `POST /v1/convai/tools` and reading it back:

- scalar: `{ type, description, enum, is_system_provided: false, dynamic_variable: "", allowed_values: null, allowed_values_dynamic_variable: "", constant_value: "", is_omitted: false }`
- array: `{ description, dynamic_variable: "", constant_value: null, is_omitted: false, type: "array", items: <schema> }`
- object: `{ description, dynamic_variable: "", is_omitted: false, type: "object", required: [...], properties: { ... } }`

`test/define.test.mjs` pins that read-back shape.

## What `ctx` holds

| Field | What it is |
|---|---|
| `ctx.key` | The ElevenLabs API key. Pass it to `api()`. Never print it or return it. |
| `ctx.cfg` | Settings from `~/.hf-elevenagent/config.json` merged with `DEFAULTS` in `src/core.mjs`: `agent_id`, `model`, `effort`, `asset_tools`, `video_tools` (video generation is off unless exactly `true`), `history_turns`, `tts_model`, `music_model`, `sfx_model`, `stt_model`, `image_model`, `video_model`, `video_resolution`, `speech_concurrency`. Add a default there if your tool needs a new setting; `test/setup.test.mjs` pins `DEFAULTS` to the tools' own fallbacks. Keys without a default, read as `ctx.cfg.x ?? …`: `image_resolution`, `image_quality`, `dialogue_model` (follows `tts_model`), `music_wait_seconds` (tests). |
| `ctx.model`, `ctx.agentId` | The model (from `--model` or the config, else `null` for the agent's own) and the agent this request runs on. `look_at_frames` uses them to refuse at once on a model that can't take images. |
| `ctx.assets` | `true` when generating media is allowed. It is `false` in read-only mode, after `hf-elevenagent assets off`, and with `--no-assets`. Call `needAssets(ctx)` before anything that spends credits. |
| `ctx.changed` | A `Set` of project-relative paths this request changed. Add every file you write. It goes into the per-folder history, the resume note after a failure, and the usage log. |
| `ctx.generated` | An array of generated asset paths, for the usage log. |
| `ctx.renderOutputs` | An array of render output paths, for the usage log. |
| `ctx.drafts` | The `Drafts` for this request: files the agent wrote in its reply as ` ```lang file=path ` blocks. `await ctx.drafts.wait(rel, ms)` returns the drafted text or `null`. Mark a saved draft with `ctx.drafts.saved.add(rel)`. |
| `ctx.conversation` | `{ id, send }` for the ElevenLabs conversation that is connected right now. `id` is its conversation ID. `send(obj)` writes a JSON message to the socket. Both are `null` between conversations. A request can span several conversations (the bridge retries and resumes), so read them when your tool runs, never earlier. |

`ctx` is shared by every tool in one request. Don't store per-call state on it.

## Helpers in `src/project.mjs`

**`project.resolve(p, { write })`** turns a project-relative path into `{ abs, rel }`. It throws for:
- absolute paths
- anything outside the project, including through a symlink
- secrets files (`.env`, `*.pem`, `credentials.json` and similar)
- with `write: true`, anything inside `node_modules`, `.git`, `.hyperframes`, `.cache`, `.next` or `dist`

Always resolve before touching a file, and use `rel` in messages. `project.resolveReadable(p)` also accepts `@reference/…` guides and installed Markdown guides, for reading only. `project.walk(dirAbs, (abs, rel) => …)` lists files and skips the same folders and secrets. `project.readOnly` is true in read-only mode, and `needWrite(project)` throws then.

**`readText(abs)`** reads a UTF-8 file up to 3 MB, and refuses binary files.

**`assetTarget(project, output, { exts })`** checks that `output` is a new file under `assets/` with an allowed extension, and returns `{ abs, rel }`. The default is `exts: ["mp3"]`. Pass `{ exts: ["png", "jpg", "webp"] }` for images. It throws if the name is wrong or the file already exists.

**`saveAudio(target, buf)`** writes the bytes, measures the length with `ffprobe`, and returns `{ text, seconds }`. `text` is the line to return to the agent. `seconds` is `null` when ffprobe is missing.

**`recordAsset(project, ctx, entry)`** appends `{ file, kind, created_at, ...entry }` to `assets/assets.json` in the project. Record the inputs that made the file, so a later request can reuse the same voice or regenerate one clip. The kinds in use, and what each records besides `file`:
- `speech`: `text` (or its length and opening for long scripts), `script_file`, `voice_id`, `voice_name`, `model`, `settings` {stability, similarity}, `seed`, `language`, `scene`, `narration`, `previous_text`, `next_text`, `pronunciation` {dictionary_id, version_id, rules}, `measured_seconds`, `words_file`
- `dialogue`: `lines`, `speakers`, `model`, `settings`, `seed`, `language`, `pronunciation`, `parts`, `measured_seconds`, `words_file`
- `sound_effect`: `text`, `model`, `duration_seconds`, `loop`, `prompt_influence`, `measured_seconds`
- `music`: `prompt`, `model`, `duration_seconds`, `instrumental`, `measured_seconds`, `mode` (prompt, sections or plan_file), `seed`, `song_id`, `sections_file`, `words_file`, `lyrics_file` or `plan_file`, `composition_plan`
- `transcript` and `alignment`: `source`, `model` and the options used; transcripts keep `transcription_id`
- `image` and `video`: the prompt, model, aspect ratio, reference or start frame, and the generation `id`

It never throws, and returns `false` if it couldn't write. Don't add `assets/assets.json` to `ctx.changed`: it's bookkeeping.

**`mp3Seconds(abs)`** and **`wordTimings(alignment)`** are also exported. `wordTimings` turns ElevenLabs character timings into `[{ text, start, end }]` per word. It does not strip `[audio tags]`; the speech tools use `wordsFromAlignment` in `src/tools/_speech_lib.mjs`, which does.

**`runHyperframes(args, cwd, { timeoutMs })`** runs `npx --yes hyperframes@<version> <args>` and resolves `{ code, text }` with ANSI stripped. The version is the one the project's `package.json` scripts pin, or `HF_CLI_VERSION` when that is missing or older; when you rely on a newer command or flag, raise `HF_CLI_VERSION`. With `--json` in the arguments, `text` holds the log lines first and the JSON last, so the JSON is never broken up. It never rejects: code 127 means npx couldn't start, 126 that the command was refused. On timeout it kills the process group and appends a note to `text`. Use `project.root` as `cwd`. **`spawnHyperframes(args, cwd)`** starts one in the background and returns the child (renders use it).

Both check the command first with **`checkHyperframesArgs(args)`**, against `HF_COMMANDS` and a few per-command rules. This product makes all media with ElevenLabs, so sign-in, cloud, publish, share, billing and HyperFrames' own AI media (`tts`, `transcribe`, `remove-background`, `snapshot --describe`, `audio --quality best`) are refused before a process starts. If your tool needs another HyperFrames command, add it to `HF_COMMANDS` deliberately and extend `test/boundary.test.mjs`; never start `npx` or `hyperframes` any other way (that test fails if you do). Commands run with `HYPERFRAMES_NO_TELEMETRY=1`, the CLI's documented per-process opt-out; the user's own HyperFrames settings are never changed.

**`renders`** and **`stopRenders()`** hold background renders; `startRenderJob(cwd, { format, quality, fps })` in `src/tools/_hyperframes.mjs` starts one. A job is `{ id, output, status, code, log, started }`. The bridge stops running renders when a request ends.

**`CHECKS`** lists the check names `run_check` accepts; `CHECK_ARGS` in `src/tools/_hyperframes.mjs` holds the command behind each. **`TOOL_BUDGET_MS`** is 110 000.

Other shared helpers:
- `withFileLock(abs, fn)` and `writeAtomic(abs, text)` in `src/tools/files.mjs`: use both for any tool that changes a project text file, so parallel edits to one file queue up and a reader never sees a half-written file.
- `src/tools/_media.mjs`: `explain(err, access)` turns ElevenLabs refusals (missing key permission, unapproved model, billing, rate limit) into a next step; `jobs`, `addJob` and `promiseJob` back `media_status`; `uploadable` and `extractAudio` prepare audio for upload (ffmpeg when needed).
- `src/tools/_speech_lib.mjs`: script parsing, `wordsFromAlignment`, MP3 joining.
- `src/tools/_music_plan.mjs`, `_music_beats.mjs`, `_music_multipart.mjs`: music plans, beat summaries, and the multipart response parser.
- `src/tools/_frames.mjs`: snapshot arguments, uploads, and `isFramesEcho()`, which the bridge uses to hide the platform's extra reply to each image message.

From `src/core.mjs`, use `api(method, url, { key, body, form, timeoutMs, raw })` for ElevenLabs:
- `body` is sent as JSON.
- `form` is a `FormData`, sent as multipart (for uploads).
- `raw: true` returns a `Buffer`.
- An error has `.status` and a short message.

## The 110-second budget

The agent waits 120 seconds for a client tool's result. Every `run()` must settle within `TOOL_BUDGET_MS` (110 s): pass `timeoutMs: TOOL_BUDGET_MS` to `api()`, or less if you make several calls. For work that takes longer, follow `start_render` and `render_status`:
- one tool starts a background job and returns an ID at once
- a second tool waits a few seconds and reports progress, and the agent polls it

Tool arguments also have a limit. ElevenLabs cancels a turn if the model spends more than about 15 seconds writing a tool call, so long text (whole files) can't travel as an argument. Use the draft protocol (`content: "@draft"` in `write_file`) or design the tool to take short arguments.

## Prompt text and agent settings

- The prompt is `agent/prompt/NN-name.md`. Each file is one `# Heading` section. They're joined in file-name order with one blank line between them, so a section must not contain a line starting with `# ` after a blank line.
- The prompt is one set of instructions, not one section per tool: role, what the agent receives, platform limits and the conventions the bridge depends on, the ElevenLabs-only rule, how to make a video, small edits, checking, tool notes, the final answer. Put what a model needs to call your tool correctly in the tool and parameter descriptions. Add to the prompt only workflow and judgement the descriptions can't carry, in the section where it belongs, with the reason for the rule. Keep it short: every sentence is read on every turn.
- These conventions are load-bearing; code depends on them, so change the bridge and the prompt together: the drafted-file protocol (a fenced block whose info string holds `file=<path>`, then `write_file` with content `"@draft"`), the ` ```plan ` block, short tool arguments, the `[look_at_frames]` message rule, job-ID polling, and never claiming a result no tool reported.
- `agent/settings.json` holds everything else:
  - name, tags, language
  - prompt settings: `llm`, `reasoning_effort`, `max_tokens`, caching, parallel tools, `cascade_timeout_seconds`, `backup_llm_config`
  - `conversation` settings
  - client `overrides`
- Any key you add under `conversation` (for example `file_input`) is checked by `doctor` and pushed by `setup` automatically.

## Getting changes onto an agent

- `node scripts/diff-agent.mjs <agent_id>` shows how a live agent differs from the repo: tools missing, changed or retired, prompt sections that differ, and settings. It only reads.
- `setup` offers **Update it** for an agent that differs. That runs `syncAgent()`, which:
  - creates missing tools and updates changed tools in place
  - attaches the new tools and detaches retired ones in a single PATCH
  - pushes the prompt, settings, conversation settings and overrides
- It never changes the agent's `llm`, `reasoning_effort`, `max_tokens` or `temperature`. If the agent PATCH fails, it deletes the tools it created and restores the ones it updated.
- `doctor` reports the same differences in one line.

Don't run `setup` against your real install while you work on this repo: it reinstalls the copy HyperFrames uses and can change your real agent. To try it safely, give it a temp home, a temp HyperFrames folder and a scratch agent:

```bash
tmp=$(mktemp -d); mkdir -p "$tmp/hf"
HOME="$tmp" HF_ELEVENAGENT_HF_DIR="$tmp/hf" ELEVENLABS_API_KEY="$(cat ~/.hf-elevenagent/api_key)" \
  node bin/hf-elevenagent.mjs setup --yes --agent <scratch agent id>
```

## Adding a test

Tests use `node:test` with no dependencies. `npm test` runs `test/**/*.test.mjs`. Keep tests fast and offline. Add `test/<group>.test.mjs` for your tool:

```js
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project, Drafts } from "../src/project.mjs";
import { makeTools } from "../src/tools/index.mjs";

test("multi_edit applies edits in order", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hfe-")));
  fs.writeFileSync(path.join(root, "index.html"), "<h1>A</h1>\n");
  const ctx = { key: null, cfg: {}, assets: false, changed: new Set(), generated: [], renderOutputs: [], drafts: new Drafts(), conversation: { id: null, send: null } };
  const tools = makeTools(new Project(root), ctx);
  const out = await tools.multi_edit.run({ path: "index.html", edits: [{ old_text: "A", new_text: "B" }] });
  assert.match(out, /index\.html/);
  assert.equal(fs.readFileSync(path.join(root, "index.html"), "utf8"), "<h1>B</h1>\n");
  assert.ok(ctx.changed.has("index.html"));
});
```

`test/template.test.mjs` already checks that every definition has an implementation, and that the template and drift comparison hold together. `test/boundary.test.mjs` runs every tool that starts HyperFrames against a fake `npx` and checks each command against the allow-list. Run `npm test` before you hand work back.

## Testing the agent's behaviour

`node scripts/agent-tests.mjs <agent_id>` runs a small regression suite against a live agent (a scratch agent built from the repo, or your own) with ElevenLabs agent tests, then deletes the tests it created. See the comment at the top of the script for what it covers, its cost, and the behaviours it can't express there.

## Trying a tool against the live API

Use scratch resources only, and clean them up. These rules keep the user's real setup safe:

- **The key:** use `apiKey()` from `src/core.mjs`. Never print it.
- **The user's agent:** its ID is in `~/.hf-elevenagent/config.json`. You may read it (`GET`) for comparison. Never PATCH or delete it or its tools.
- **Naming:** name everything you create `hf-elevenagent-scratch …`, and give scratch agents the tag `hf-elevenagent-scratch`, not `elevenagents-harness`, so `setup` never picks them up.
- **Bookkeeping:** keep a list of every ID you create, and delete them all when done. Check each one returns 404 afterwards. A detached tool still exists until you delete it.
- **Credits:** generation calls (speech, music, sound effects, images) and agent conversations spend the user's credits. Keep them to the minimum you need.

To call your tool directly, use `makeTools` as in the test above, with a temp project. Pass `key: apiKey()` and `cfg: config()` in `ctx` when it calls ElevenLabs.

To try it through a real agent:

1. Create a scratch agent from the repo definition:
   ```js
   const id = await createAgent(apiKey(), console.log, { name: "hf-elevenagent-scratch my tool", tags: ["hf-elevenagent-scratch"] });
   ```
2. Run the bridge against it from a temp HyperFrames project folder (stdin must not be a terminal):
   ```bash
   echo "your request" | node /path/to/repo/bin/hf-elevenagent.mjs --agent <id> --model <model> --effort low
   ```
   This spends LLM credits. It also appends to the usage and activity logs in `~/.hf-elevenagent/`. `--fresh` keeps it out of the per-folder request history.
3. Delete the agent and every tool ID it has (`conversation_config.agent.prompt.tool_ids`). Use `DELETE /v1/convai/agents/<id>` and `DELETE /v1/convai/tools/<id>`.
