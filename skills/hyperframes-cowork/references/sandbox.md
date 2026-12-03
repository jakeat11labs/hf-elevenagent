# In a sandbox

Claude's desktop app (Cowork) runs your commands in a Linux VM, not on the person's computer. Read this before the first command there, or on any machine where you cannot install software.

You are an unprivileged user: no `sudo`, no `apt-get`, no Homebrew, no Docker, no GPU, no screen, and only the network hosts the person's settings allow. Their connectors (ElevenLabs) run outside the VM and are not limited by it.

When a limit stops you, say which one and what the person can change, then carry on with what still works. Never try to get past a limit: no `sudo` line a command prints, no proxy, tunnel or other address for a blocked host. The routes this file names (npm, `git clone` from GitHub) are the ones Claude's "package managers" network setting is there to allow.

## First, once per session

Make the project inside the folder the person shared, so they can open what you make. Then find out what works before you build anything:

```bash
uname -m; node --version; df -h "$HOME" . | cat
npx hyperframes telemetry disable
npx hyperframes doctor --json
```

Read `checks` by `name`. The top-level `ok` also fails on optional tools (Docker, whisper-cpp, Kokoro, MusicGen) that you do not need.

| Check | When it fails |
| --- | --- |
| The first command waits a minute, then fails | npm is blocked (Network, below). Nothing can run: say so and stop. |
| `HyperFrames requires Node.js >= 22.19`, or `Node.js` fails | No command can run here, and Node cannot be upgraded without an administrator. Say so and stop: see "When nothing can render". |
| `FFmpeg` or `FFprobe` | Rendering, `measure`, `audio` and `beats` cannot run here. See "When nothing can render". |
| `Chrome` | Next section. |
| `Disk` shows under 1 GB free | Say so before any download. The CLI takes about 200 MB and a browser about 300 MB. |

If something the person asked for cannot run here, tell them in one or two lines now, not after the build.

## Chrome

`check` (its runtime, layout and contrast audits), `snapshot`, `preview`, `render`, `capture` and `diff` against a project all need a browser. `lint`, `timeline`, `history`, `measure`, `beats`, `audio` and `diff` between two video files do not.

- **x64:** the CLI downloads its own Chrome on first use (`npx hyperframes browser ensure`).
- **arm64** (the VM on an Apple-silicon Mac): the CLI does not fetch one. `browser ensure` tries `apt-get`, fails, and prints a `sudo apt-get install` line. Do not run it. Google publishes the same headless Chrome for arm64, so install that into your home folder, after saying it is a 130 MB download:

  ```bash
  find_chrome() { ls "$HOME"/.cache/hf-chrome/chrome-headless-shell/*/*/chrome-headless-shell 2>/dev/null | head -1; }
  [ -n "$(find_chrome)" ] || npx --yes @puppeteer/browsers@latest install chrome-headless-shell@158.0.8127.88 --path "$HOME/.cache/hf-chrome"
  HYPERFRAMES_BROWSER_PATH="$(find_chrome)" npx hyperframes doctor --json
  ```

  The `Chrome` check must now be ok. Put `HYPERFRAMES_BROWSER_PATH=<that path>` in front of every command that needs a browser: a shell here may not keep variables between commands. Any Chrome for Testing version with a `linux-arm64` build works in place of the one named.
- Both downloads come from `storage.googleapis.com`.
- **`Chrome … is missing shared libraries`** in the doctor result: those are system packages only an administrator can install. No browser can start in this VM.

A render here draws with software graphics (`screenshot capture · software gpu` in the summary). A 3 s title takes about 10 s; allow several times longer than on the person's computer, and say so before a film over about 30 s. If Chrome is killed mid-render, the VM ran out of memory: retry with `--workers 1`.

## When nothing can render

Without a browser or FFmpeg the session can still write and lint the composition, edit the timeline and bring in generated media. It cannot look at a frame or make a video file. Without a new enough Node.js it can only write the files.

Say so at once, with the reason, and what would change it: allowing a host, or rendering on their own computer by opening the project folder there and running `npm run render` (Node.js 22 and FFmpeg needed). Then deliver the linted project with that note. Do not build a substitute renderer (ffmpeg text, PIL, SVG frames), and do not call a film finished that you could not look at.

## Network

A refused request shows as `403`, `blocked-by-allowlist`, `host_not_allowed`, `EGRESS_BLOCKED`, `ECONNREFUSED` or `EAI_AGAIN` on one host, or as a command that waits a minute before it starts. Name the host and what it is for. The person adds it in Claude's settings under Capabilities, as an additional allowed domain; on a Team or Enterprise plan their admin does.

| Host | Needed for | Without it |
| --- | --- | --- |
| `registry.npmjs.org` | Every command: the launcher fetches the CLI with `npx` and asks npm before each run | Nothing runs |
| `raw.githubusercontent.com` | `catalog` and `add` | `The registry could not be read` (`registry.md`, "When the registry cannot be read") |
| `fonts.googleapis.com`, `fonts.gstatic.com` | Any weight of a bundled family beyond its bundled ones | No error: the nearest bundled weight is drawn and the text changes width (Fonts, below) |
| `storage.googleapis.com` | The Chrome download, on x64 and arm64 | No browser: no `check` audits, frames, preview or render |
| `cdn.jsdelivr.net` and other CDNs | Any `<script src>` to a CDN | The script never loads (Scripts, below) |
| `huggingface.co` | Models for `transcribe`, `tts` and `remove-background` | Use the connector (`media.md`) |
| The host in an ElevenLabs result link | Downloading a generated file | The person saves it into `assets/` from the flow link |
| The site itself | `capture <url>` | Ask for the host, or for screenshots |

## Fonts

Only these weights are inside the CLI. Anything else is fetched from Google Fonts, and a blocked fetch is silent.

| Weights | Families |
| --- | --- |
| 400, 700, 900 | Inter, Montserrat, Outfit, Nunito, Playfair Display, Roboto, Lato, Poppins |
| 400, 700 | Oswald, Space Mono, IBM Plex Mono, JetBrains Mono, EB Garamond, Source Code Pro, Noto Sans JP, Open Sans |
| 400 | League Gothic, Archivo Black |

Another weight or family comes from npm, as a file in the project. List every missing weight first; one package per family holds all its weights:

```bash
mkdir -p /tmp/font && cd /tmp/font && npm pack --silent @fontsource/inter && tar -xzf fontsource-inter-*.tgz
cp package/files/inter-latin-500-normal.woff2 <project>/assets/fonts/
```

Then declare it in the file that uses it, under the same family name: `@font-face { font-family: "Inter"; font-weight: 500; src: url("assets/fonts/inter-latin-500-normal.woff2") format("woff2"); }`. Most Google families have an `@fontsource/<name>` package. Use a font the person has the right to use.

## Scripts

The CLI serves GSAP itself for these three files at the URL `init` writes (`https://cdn.jsdelivr.net/npm/gsap@<version>/dist/…`): `gsap.min.js`, `CustomEase.min.js` and `MotionPathPlugin.min.js`. Keep that URL as it is.

Every other library must be a file in the project: `npm pack <package>` in a scratch folder, copy its browser build into the project (`assets/vendor/`), and load it by that path. After adding one, `snapshot` a frame that uses it: a script that did not load leaves a blank or frozen scene, and `lint` does not catch it.

## Preview and hand-over

The Studio URL from `preview` is an address inside the VM and does not open on the person's computer. Skip `preview` here. Render a `draft` into the project folder, show them that file, and take their changes in words. The delivery render also goes in the project folder.
