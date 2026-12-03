# hf-elevenagent

Use an **ElevenLabs agent** as your coding agent inside **HyperFrames Studio**.

You type a request in HyperFrames, and the agent makes or edits the video in your project. For a new video it works like a director: it plans, writes the script, records narration one scene at a time, builds the scenes to the words, scores music that changes where the scenes change, adds sound effects on the hits, balances the levels, runs HyperFrames' checks, and looks at stills of the result to fix what's wrong before it answers. Small edits stay quick.

Everything it generates comes from ElevenLabs with your own key: narration, dialogue, music, sound effects, transcripts, images, and video clips if you switch them on. It never uses HeyGen or HyperFrames' own AI media tools. Every reply ends with a usage line showing tokens, credits and time. You can pick the model and effort from a menu in the terminal.

## What you need

- A Mac with the HyperFrames desktop app, opened at least once
- Node 22 or newer. The installer offers `brew install node` if it's missing.
- An ElevenLabs API key ([create one](https://elevenlabs.io/app/settings/api-keys)) with these permissions:
  - **Agents**: required
  - **Text to Speech**, **Sound Effects**, **Music**, **Speech to Text** and **Image & Video**: for narration, sound effects, music, captions from audio, and images and video clips

## Set up

Paste this into Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/jakeat11labs/hf-elevenagent/main/install.sh | bash
```

It checks your Mac (HyperFrames, and Node 22, offering to install it with Homebrew), then runs setup. You can read [`install.sh`](install.sh) first: it's short.

Other ways to start setup:

- **Without curl, with Node 22 already installed:** `npx --yes --package github:jakeat11labs/hf-elevenagent hf-elevenagent setup`
- **From a shared `.tgz` file:** run `npx --yes --package ./hf-elevenagent-0.4.0.tgz hf-elevenagent setup` in the folder that holds it.
- **From a copy of this folder:** run `./install.sh`, or `node bin/hf-elevenagent.mjs setup`.

Setup walks you through five steps:

1. **Computer.** Checks Node and the HyperFrames app.
2. **API key.** Uses a key it finds, or asks you to paste one (it can open the API keys page for you). It checks the key with ElevenLabs and shows which permissions it has. A pasted key is saved to `~/.hf-elevenagent/api_key`, readable only by you.
   - It checks Agents, Text to Speech, Sound Effects and Speech to Text with requests that ElevenLabs refuses before generating anything, so they cost nothing.
   - Music and Image & Video show "not checked": the only way to check them is to generate something. Images also need a model your workspace admin has approved for API use.
3. **Agent.** Looks in your ElevenLabs workspace for the HyperFrames agent.
   - **Found it:** you can use it. If it's out of date, setup offers to update its instructions, tools and settings. It keeps the agent's model.
   - **Not found:** setup creates it, with its instructions and tools.
4. **Install.** Puts the bridge in `~/.local/share/hf-elevenagent` and a launcher at `~/.local/bin/hf-elevenagent`.
5. **HyperFrames.** Offers to add the agent to HyperFrames' agent list as **ElevenAgents**, then to make it the agent HyperFrames uses. It only adds its own entry: your other agents stay as they are, and the list is backed up first (`custom-harnesses.json.hf-elevenagent-backup` in HyperFrames' settings folder). HyperFrames can stay open; if the agent menu doesn't show it yet, click another app and back, or restart HyperFrames.

If you'd rather add it yourself, choose **I'll add it myself**. Setup copies the command to your clipboard, can open HyperFrames, and shows what to enter:

- In the agent picker, choose **Add your own agent…**
- **Name:** `ElevenAgents`
- **Command:** `/Users/<you>/.local/bin/hf-elevenagent` (setup shows the exact path)
- **Arguments:** leave empty
- Click **Add Agent** on the warning, then pick it in the chat.

Setup options:

- `--yes`: no questions. Uses the key it finds and the agent this Mac already uses (or the best match in the workspace, or a new one), and adds it to HyperFrames' list. It never changes which agent HyperFrames uses.
- `--agent <agent_id>`: connect to that agent instead of searching. The ID is on the agent's page in ElevenLabs.

With the installer, pass options after `bash -s --`, for example `curl -fsSL …/install.sh | bash -s -- --agent agent_123`. To install a particular version, set `HF_ELEVENAGENT_REF` to a tag, branch or commit: `curl -fsSL …/install.sh | HF_ELEVENAGENT_REF=v0.5.6 bash`.

### Updating

Run the same command again, or `hf-elevenagent update`. Either one reinstalls the bridge from GitHub and brings your agent up to date, keeping your key, your agent and your HyperFrames entry. `hf-elevenagent update` downloads from GitHub, like the install line.

## Everyday use

| Command | What it does |
|---|---|
| `hf-elevenagent` | Opens the model picker: arrows to move, type to filter, Enter to choose, then pick the effort |
| `hf-elevenagent watch` | Follows the agent live while HyperFrames works: each step, its replies, and a timer while the model thinks. Press `m` to change the model and effort without leaving, `q` to quit |
| `hf-elevenagent usage` | Credits, tokens and LLM cost per day |
| `hf-elevenagent doctor` | Checks the key and its permissions, the agent, the install and the HyperFrames entry |
| `hf-elevenagent update` | Gets the latest version and updates the agent |
| `hf-elevenagent assets off` | Stops narration, music, sound effect and image generation, which uses credits (`on` turns it back) |
| `hf-elevenagent video on` | Lets the agent generate video clips. Off by default, because each clip can cost thousands of credits (`off` turns it back off) |
| `hf-elevenagent forget` | Clears what the agent remembers about the current project folder |
| `hf-elevenagent uninstall` | Removes the bridge and its entry in HyperFrames' agent list (add `--all` to remove settings and logs too) |

**Want one HyperFrames agent per model?** Add more custom agents with Arguments such as `--model gemini-4-neon --effort high`. Arguments always override the picker.

## Good to know

- **Each request is one ElevenLabs conversation, capped at 2 hours.** The bridge remembers your last few requests per project folder, so follow-ups have context.
- **Use low effort for building videos.** ElevenLabs gives a model 15 seconds to start each reply, and that includes its thinking time. Before writing a whole composition, Claude Opus 5.5 at medium effort went over that in two of three test builds, so a backup model took the turn; at low effort its slowest start was about 10 seconds, and builds finished in about half the time for fewer credits. New agents use low. High effort stalls on big builds.
- **Big files are written through the agent's reply.** A single tool call can only carry what a model writes in about 15 seconds. So the agent writes a whole composition in its reply text, which streams with no limit, and the bridge saves it. HyperFrames shows "Drafted index.html" in place of the code.
- **If a model is slow to answer, a backup takes that one turn.** ElevenLabs waits up to 15 seconds for a model's first word. After that, Claude Sonnet 5.5 (then Gemini 3.8 Flash) answers instead, and the usage line says so.
- **If the conversation still fails partway, the bridge picks up where it left off.** It starts a new conversation, tells the agent what already ran, and carries on, up to twice.
- **The agent runs without asking permission.** It can change files in your project folder, run HyperFrames checks and renders, and generate media. It can't run other commands or touch files outside the project. Secret files such as `.env` are off limits. Of HyperFrames' own commands it can run only a fixed list (checks, registry, local audio analysis, website capture, history, snapshots and renders); sign-in, cloud, publish, share and HyperFrames' AI media are refused before they start, and those commands run with HyperFrames' usage telemetry turned off.
- **It looks at its own work.** After a build or a visible change it renders a few stills and checks them for overlapping text, empty scenes or unreadable contrast. This needs a model that can take images, as most Claude and Gemini models can; with one that can't, the agent says the frames weren't checked.
- **One agent can serve a whole team.** Share it in ElevenLabs as view-only. Each person makes their own API key in that workspace and runs the install line with `bash -s -- --agent <agent_id>`, and their usage goes on their key. Setup tags the agent with the hf-elevenagent version that last updated it and never replaces it with an older one, so a teammate who hasn't updated can't roll it back. To update the shared agent, its owner runs `hf-elevenagent setup --agent <agent_id>` with a key for that workspace.
- **Credits come from the key's account.** That covers the agent's thinking and any media it generates.
- **Settings, history, the usage log and the live activity log** live in `~/.hf-elevenagent/`.

## If nothing seems to happen

1. **Watch it.** Run `hf-elevenagent watch` in a terminal and send the request again. Each step appears as it happens.
2. **"The model didn't answer" or "stopped partway".** The bridge has already retried, and resumed where it could.
   - Send "continue" in HyperFrames. Files changed so far are saved, and the agent knows what it did.
   - Pick low effort with `hf-elevenagent`. Medium or high effort is the usual cause.
   - Run `hf-elevenagent doctor`. It flags agents missing the 15-second wait, the backup models or the current instructions, and `hf-elevenagent setup` fixes them.

## Using HyperFrames in Claude Desktop instead

The bridge above is for HyperFrames Studio on a Mac. To make HyperFrames videos inside Claude Desktop's Cowork mode, with ElevenLabs for the media, there are two separate skills in [`skills/`](skills/). Download them from the [skills release](https://github.com/jakeat11labs/hf-elevenagent/releases?q=skills) and upload them in Claude Desktop. [`skills/README.md`](skills/README.md) has the steps and the network hosts to allow.

## For maintainers

- The agent definition lives in this repo: the instructions in `agent/prompt/`, the settings in `agent/settings.json`, and the tools in `src/tools/` (see `docs/tool-authoring.md`). Setup creates agents from it, and offers to update an existing agent that differs. To see how a live agent differs, run `node scripts/diff-agent.mjs <agent_id>`.
- Run `npm test` before packing. It's offline and includes `test/boundary.test.mjs`, which proves in code that no tool can start a HyperFrames command outside the allowed list.
- `node scripts/agent-tests.mjs <agent_id>` checks the agent's behaviour live with ElevenLabs agent tests (about 45 credits on Claude Opus 5.5): it uses ElevenLabs instead of HeyGen when asked for `hyperframes tts`, drafts big files in its reply, plans before a build, keeps small edits light, doesn't call a running render finished, and looks at frames after a visible change. It deletes the tests it creates.
- After changing anything, bump the version in `package.json`, then run `npm pack` to make the shareable `.tgz`.
- The GitHub repository path appears in `install.sh` (`REPO`) and `src/core.mjs` (`GITHUB_REPO`), and in the "Set up" lines above. If the repository moves, change them together.

## Licence

MIT. See [LICENSE](LICENSE). The skills in `skills/` are adapted from HeyGen's HyperFrames skills and stay under the Apache License 2.0 ([skills/LICENSE](skills/LICENSE)).
