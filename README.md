# hf-elevenagent

Use an **ElevenLabs agent** as your coding agent inside **HyperFrames Studio**.

You type a request in HyperFrames, and the agent edits your project. It can also run HyperFrames checks and renders, and create narration, music and sound effects with ElevenLabs. Voiceover is saved with each word's timing, so captions and visuals can line up with the words. All audio comes from ElevenLabs, never from HyperFrames' HeyGen media tools. Every reply ends with a usage line showing tokens, credits and time. You can pick the model and effort from a menu in the terminal.

## What you need

- A Mac with the HyperFrames desktop app
- Node 22 or newer (`brew install node`)
- An ElevenLabs API key with **Agents** access. Narration, music and sound effects also need **Text to Speech**, **Sound Effects** and **Music** access.

## Set up

If you have access to this GitHub repository:

```bash
npx --yes --package github:jakeat11labs/hf-elevenagent hf-elevenagent setup
```

The repository is private, so git on your Mac must be signed in to a GitHub account with access. Two other ways to start setup:

- **From a shared `.tgz` file:** run `npx --yes --package ./hf-elevenagent-0.4.0.tgz hf-elevenagent setup` in the folder that holds it.
- **From a copy of this folder:** run `node bin/hf-elevenagent.mjs setup`.

The setup walks you through four steps:

1. **Computer.** Checks Node and the HyperFrames app.
2. **API key.** Uses a key it finds or asks you to paste one, then checks it with ElevenLabs. A pasted key is saved to `~/.hf-elevenagent/api_key`, readable only by you.
3. **Agent.** Looks in your ElevenLabs workspace for the HyperFrames agent.
   - **Found it:** you can use it. If it has a 15-minute limit or can't switch models, setup offers to fix that.
   - **Not found:** setup can create it, with its prompt and 12 tools.
4. **Install.** Puts the bridge in `~/.local/share/hf-elevenagent` and a launcher at `~/.local/bin/hf-elevenagent`.

It finishes by showing what to enter in HyperFrames:

- In the agent picker, choose **Add your own agent…**
- **Name:** `ElevenAgents`
- **Command:** `/Users/<you>/.local/bin/hf-elevenagent` (setup prints the exact path)
- **Arguments:** leave empty
- Click **Add Agent** on the warning, then pick it in the chat.

## Everyday use

| Command | What it does |
|---|---|
| `hf-elevenagent` | Opens the model picker: arrows to move, type to filter, Enter to choose, then pick the effort |
| `hf-elevenagent watch` | Follows the agent live while HyperFrames works: each step, its replies, and a timer while the model thinks |
| `hf-elevenagent usage` | Credits, tokens and LLM cost per day |
| `hf-elevenagent doctor` | Checks the key, agent, install and HyperFrames entry |
| `hf-elevenagent assets off` | Stops narration, music and sound effect generation, which uses credits (`on` turns it back) |
| `hf-elevenagent forget` | Clears what the agent remembers about the current project folder |
| `hf-elevenagent uninstall` | Removes the bridge (add `--all` to remove settings and logs too) |

**Want one HyperFrames agent per model?** Add more custom agents with Arguments such as `--model gemini-4-neon --effort high`. Arguments always override the picker.

## Good to know

- **Each request is one ElevenLabs conversation, capped at 2 hours.** The bridge remembers your last few requests per project folder, so follow-ups have context.
- **Use medium effort.** ElevenLabs gives a model 15 seconds to start answering, and that includes its thinking time. At high effort, planning a whole video takes longer than that, so big builds stall. Medium is the default and the picker recommends it.
- **Big files are written through the agent's reply.** A single tool call can only carry what a model writes in about 15 seconds. So the agent writes a whole composition in its reply text, which streams with no limit, and the bridge saves it. HyperFrames shows "Drafted index.html" in place of the code.
- **If a model is slow to answer, a backup takes that one turn.** ElevenLabs waits up to 15 seconds for a model's first word. After that, Claude Sonnet 5.5 (then Gemini 3.8 Flash) answers instead, and the usage line says so.
- **If the conversation still fails partway, the bridge picks up where it left off.** It starts a new conversation, tells the agent what already ran, and carries on, up to twice.
- **The agent runs without asking permission.** It can change files in your project folder, run HyperFrames checks and renders, and generate audio. It can't run other commands or touch files outside the project. Secret files such as `.env` are off limits.
- **Credits come from the key's account.** That covers the agent's thinking and any audio it generates.
- **Settings, history, the usage log and the live activity log** live in `~/.hf-elevenagent/`.

## If nothing seems to happen

1. **Watch it.** Run `hf-elevenagent watch` in a terminal and send the request again. Each step appears as it happens.
2. **"The model didn't answer" or "stopped partway".** The bridge has already retried, and resumed where it could.
   - Send "continue" in HyperFrames. Files changed so far are saved, and the agent knows what it did.
   - Pick medium or low effort with `hf-elevenagent`. High effort is the usual cause.
   - Run `hf-elevenagent doctor`. It flags agents missing the 15-second wait, the backup models or the current instructions, and `hf-elevenagent setup` fixes them.

## For maintainers

- `agent/template.json` is the agent definition that setup creates. To refresh it from a working agent, run `node scripts/export-template.mjs <agent_id>`.
- After changing anything, bump the version in `package.json`, then run `npm pack` to make the shareable `.tgz`.
