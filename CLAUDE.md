# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`hf-elevenagent` is a zero-dependency Node CLI (ESM `.mjs`, Node ≥22, macOS only) that lets an **ElevenLabs Conversational AI agent** act as a custom coding agent inside **HyperFrames Studio**. HyperFrames runs the launcher with the user's request on stdin and the project folder as cwd; the bridge opens a text-only ElevenLabs conversation over WebSocket, executes the agent's **client tool calls** locally, and prints the agent's replies to stdout for HyperFrames to show.

The README is written for end users; the maintainer notes are at its bottom.

## Commands

There is no build step, no dependencies and no linter. Run everything straight from source:

```bash
node bin/hf-elevenagent.mjs help             # all subcommands
node bin/hf-elevenagent.mjs doctor           # check key, agent config, install, HyperFrames entry
node bin/hf-elevenagent.mjs watch            # tail the live activity log while a run happens

# Simulate HyperFrames running a request (cwd = a HyperFrames project folder; stdin must not be a TTY,
# or the bare command opens the model picker instead):
cd /path/to/hf-project && echo "make the title red" | node ~/Projects/hf-elevenagent/bin/hf-elevenagent.mjs --model <id> --effort low

npm test                                     # node:test suite in test/, offline, no dependencies
node scripts/diff-agent.mjs <agent_id>       # how a live agent differs from the repo definition (read-only)
node scripts/agent-tests.mjs <agent_id>      # live behaviour regression suite (ElevenLabs agent tests; spends credits, cleans up)
npm pack                                     # build the shareable .tgz after bumping package.json version
```

Debug / test env vars:
- `HF_ELEVENAGENT_DEBUG=1` (bridge): dump every WebSocket event to stderr.
- `HF_ELEVENAGENT_TEST_DROP_AFTER=N` (bridge): drop the connection after N tool results, to exercise the mid-run resume path.
- `HF_ELEVENAGENT_HF_DIR=<dir>` (setup, doctor, uninstall): use this folder instead of HyperFrames' settings folder, read only through `hfDataDir()` in `core.mjs`. Use it with a temp `HOME` to try setup without touching the real install.

Installing: `install.sh` (the `curl … | bash` line) checks macOS, HyperFrames, Node 22 and git, then runs `npx --yes --package github:<GITHUB_REPO> hf-elevenagent setup`. `hf-elevenagent update` runs the same with `setup --yes`, which keeps the configured key, agent and HyperFrames entry. `setup --agent <id>` connects to one agent without searching. The repo path is in two places that must change together: `REPO` in `install.sh` and `GITHUB_REPO` in `core.mjs`.

`setup` copies `bin/`, `src/`, `agent/` and `package.json` into `~/.local/share/hf-elevenagent/app` and writes a zsh launcher at `~/.local/bin/hf-elevenagent`. **Source edits don't reach HyperFrames until you re-run `node bin/hf-elevenagent.mjs setup`** (or `setup --yes`).

## Architecture

- `bin/hf-elevenagent.mjs` → `src/cli.mjs`: subcommand dispatch. No subcommand plus a TTY opens the picker; otherwise it's a HyperFrames run (`bridge.run`).
- `src/core.mjs`: paths (`~/.hf-elevenagent/` holds config, history, usage log, model cache, api_key), config defaults, the `api()` fetch wrapper, API-key lookup order (env `ELEVENLABS_API_KEY` → `~/.hf-elevenagent/api_key` → `~/.elevenlabs/api_key`), and the model/effort list.
- `src/bridge.mjs`: one HyperFrames request.
  - Builds a JSON **envelope** and sends it as the first user message: project, local_mode, available_checks, asset_tools_enabled, previous_completed_requests (per-folder history), authoring_reference (`required_guide` with the guide's text, picked from the paths app_rules names; `other_guides`), project_files, main_composition (index.html as read_file returns it), current_user_request. `envelopeFor(resume)` rebuilds it for every attempt.
  - Model and effort are applied per conversation via `conversation_config_override`. The agent must allow those overrides; `setup` turns that on.
  - Completion is detected heuristically (`settle()`): an `agent_response_complete` only counts after the agent has replied or used a tool, with different grace timers. Change this carefully. `converse()` takes injectable `deps` (WebSocket, signed URL, timings), so `test/bridge.test.mjs` drives it with a fake socket.
  - **Plan blocks:** a ` ```plan ` block in a reply is shown as one line, logged in full, and passed to a resumed conversation. A turn that ends on a plan alone gets a nudge (`PLAN_NUDGE`), at most twice.
  - **Frames echo:** each `look_at_frames` image message makes the platform answer once more after the turn ends. `isFramesEcho()` recognises that reply by its `in_response_to_ids`; the bridge hides it unless the agent did new work in it.
  - **Final line:** HyperFrames reads a custom agent's output line by line and keeps only the last line as the chat message; earlier lines show only while the run is live. So after the stats footer the bridge prints one last line (`finalLine()`): the answer flattened to one line (`oneLine()`), or the problem if the run failed, then short stats. The answer is `state.closing`: replies since the last tool call, plus anything said in work the agent added after it had already answered. Skipped when stdout is a terminal. The prompt's answer section asks for one short paragraph for the same reason.
  - Retries once if the model never answered. Resumes up to twice in a new conversation when it fails partway, passing `resume_after_failure` (steps already run, files changed, `plan_so_far`).
  - Writes usage rows to `usage.jsonl` and events to `activity.jsonl` (`src/activity.mjs`), which `watch.mjs` tails. In `watch`, `m` opens the picker on its own screen (stdin is in raw mode there, so ctrl-c arrives as a key) and `q` quits.
- `src/tools/`: the client tools, one file per group (`files`, `hyperframes`, `frames`, `speech`, `sfx`, `music`, `transcribe`, `images`; helpers in `_*.mjs`). Each exports compact `definitions` and `tools(project, ctx)`. `index.mjs` discovers them, so adding a tool means adding a file. `_define.mjs` `expand()` turns a compact definition into the full ElevenLabs `tool_config`. **Read `docs/tool-authoring.md` before adding or changing a tool.**
- `src/project.mjs`: what tools share.
  - `Project` sandbox: paths must be project-relative, resolve inside the root after following symlinks, and avoid secrets files. Writes into `node_modules`, `.git`, `.hyperframes` and similar are refused. `read_file` also accepts `@reference/…` and installed `.md` guides.
  - `runHyperframes()` / `spawnHyperframes()` (`npx --yes hyperframes@<version> …`), the only way to start HyperFrames. The version is always named (`hyperframesSpec()`): the one the project's `package.json` scripts pin when it is `HF_CLI_VERSION` or newer, otherwise `HF_CLI_VERSION`, because a bare `npx hyperframes` can run an old global or cached copy. With `--json`, `commandOutput()` puts log lines first and the JSON last. Also: `checkHyperframesArgs()` refuses anything outside `HF_COMMANDS` (no sign-in, cloud, publish, share, billing, `tts`, `transcribe`, `remove-background`, `snapshot --describe`, `audio --quality best`), and commands run with `HYPERFRAMES_NO_TELEMETRY=1`. `test/boundary.test.mjs` enforces this. The render job map, `assetTarget()` / `saveAudio()` for new files under `assets/`, `recordAsset()` (the `assets/assets.json` ledger), `Drafts`, `CHECKS`.
  - Each tool must finish within `TOOL_BUDGET_MS` (110s), because the agent waits 120s for a client tool.
  - All generated media (speech, music, sound effects, transcripts, images, video) goes through ElevenLabs APIs only, to new files under `assets/`. HyperFrames' HeyGen-based `media-use` guide is neither offered to the agent nor readable.
- **Draft protocol** (`Drafts` in project.mjs): ElevenLabs cuts off a tool call after about 15s of model output, so large files can't travel as tool arguments. The agent writes the file in its reply as a fenced block whose info string contains `file=<path>`, then calls `write_file` with `content: "@draft"`. The bridge strips those blocks from the displayed text and auto-saves any drafted file the agent never saved.
- **The agent definition lives in the repo:** `agent/prompt/NN-name.md` (one `# ` section per file, joined in order with a blank line), `agent/settings.json` (name, tags, prompt settings, conversation, overrides) and the tool definitions. `src/template.mjs` `loadTemplate()` assembles them, with a content `hash`.
- `src/setup.mjs`: guided or `--yes` setup, `doctor`, `uninstall`, `update`. Setup adds an "ElevenAgents" entry to HyperFrames' `custom-harnesses.json` (only its own entry, with a backup, written atomically; HyperFrames re-reads the file on each run) and, interactively and only after a yes, makes it the chosen agent. `uninstall` removes only entries whose command is our launcher.
  - `evaluate()` compares a live agent with `loadTemplate()`: tools missing, changed (description, parameters, settings) or retired, prompt text, and settings (max duration, model overrides, text-only, every key in `settings.json` `conversation`, cascade timeout, backup models, other overrides). An agent is a candidate if it has the `elevenagents-harness` tag or the five file tools.
  - `syncAgent()` brings an existing agent in line. It creates missing tools, updates changed ones in place, attaches and detaches in one PATCH (retired tools are detached, not deleted), and pushes prompt, settings, conversation and overrides. It never touches `llm`, `reasoning_effort`, `max_tokens` or `temperature`. On failure it deletes the tools it created and restores the ones it updated.
  - Agents carry a `hf-elevenagent-v<version>` tag (`stampTags()`), written by `createAgent()` and `syncAgent()`. `syncAgent()` refuses an agent whose tag is newer than this copy, and `evaluate()` reports it as `newer`, so an old install can't roll back a shared agent. Agents with no tag (made before 0.5.6) are updated as before.
  - `createAgent()` creates the tools and the agent, deleting the tools again if agent creation fails.
- `src/tui.mjs` and `src/picker.mjs`: a hand-rolled raw-mode terminal UI (no dependencies) for setup and the model/effort picker.
- `ctx.conversation` (`{ id, send }`, set in `bridge.mjs` while a conversation is connected) lets tools upload to or message the current conversation. `api()` takes `form` (a FormData) for multipart uploads.

## Things that must stay in sync

- **A tool's definition and implementation** live in the same file in `src/tools/`. Parameter names in `definitions` are the argument names `run()` receives. `index.mjs` throws if a name is defined but not implemented, or the other way round. `npm test` checks this.
- **The agent prompt** (`agent/prompt/`) describes the envelope fields, the `@draft` / `file=` protocol, the ` ```plan ` block, the `[look_at_frames]` message and the bridge's nudge. Change the bridge and the prompt together. Tool parameter details belong in the tool definitions, not the prompt.
- **The repo is the source of truth for the agent.** Change the prompt, settings or tools here, never in the ElevenLabs UI. `node scripts/diff-agent.mjs <agent_id>` shows drift. `setup` → **Update it** (or `setup --yes`) pushes the repo definition to an existing agent. Then bump `package.json` version and `npm pack`.

## Conventions

- Zero runtime dependencies. Use Node built-ins and global `fetch` / `WebSocket` (Node 22).
- User-facing output is plain-English and short. Errors tell the user the exact command to run next (e.g. "In a terminal, run: hf-elevenagent setup"). Keep that voice in new messages.
- `*.tgz` is gitignored. The packed tarballs in the repo root are local build outputs.
