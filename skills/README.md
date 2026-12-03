# HyperFrames skills for Claude Desktop (Cowork)

Two agent skills for making videos with [HyperFrames](https://github.com/heygen-com/hyperframes) inside Claude Desktop's Cowork mode, with no HyperFrames or HeyGen account. Generated media (voice, music, sound effects, images) comes from the ElevenLabs connector.

| Skill | What it does |
| --- | --- |
| `hyperframes` | Make, edit and render any HyperFrames video. Includes the CLI, registry and local-media guides, and `references/sandbox.md`, which explains what works inside Cowork's Linux VM. |
| `reverse-video-lite` | Rebuild an existing video as an editable HyperFrames project. Needs `hyperframes` installed too. |

**These are unofficial.** They are adapted from HeyGen's HyperFrames skills and are not made or supported by HeyGen.

## Install

1. Download `hyperframes.skill` and `reverse-video-lite.skill` from the [latest skills release](https://github.com/jakeat11labs/hf-elevenagent/releases?q=skills).
2. In Claude Desktop, open **Settings → Capabilities → Skills**, choose **Upload skill**, and upload each file.
3. Under **Settings → Capabilities**, allow these network hosts. Without them, some steps can't run, as listed in `hyperframes/references/sandbox.md`:
   - `registry.npmjs.org` (required: the CLI comes from npm)
   - `storage.googleapis.com` (the headless Chrome used to render)
   - `raw.githubusercontent.com` (the ready-made block and component registry)
   - `fonts.googleapis.com` and `fonts.gstatic.com` (font weights beyond the bundled ones)
4. Connect the ElevenLabs connector for generated media.

On a Team or Enterprise plan, an admin may need to allow skills or hosts.

It keeps the name `hyperframes`, so uploading it replaces an installed `hyperframes` skill, and uploading a newer one updates it.

## Building the packages from this folder

A `.skill` file is a zip of the skill's folder:

```bash
cd skills
zip -rqXD hyperframes.skill hyperframes -x '*.DS_Store'
zip -rqXD reverse-video-lite.skill reverse-video-lite -x '*.DS_Store'
```

## Where this comes from, and what changed

Adapted from the HyperFrames skills in [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) (commit `afdc85d`), which are licensed under the Apache License 2.0. A copy of that license is in [`LICENSE`](LICENSE). It covers everything in this folder, not the MIT license at the repository root.

Changes from the originals:

- `hyperframes` folds the `hyperframes-cli`, `hyperframes-registry` and `media-use` skills into the `hyperframes` skill. Those three became `references/cli.md`, `references/registry.md` and `references/media.md`, with their own reference files in `references/cli/`, `references/registry/` and `references/media/`.
- Added `references/sandbox.md`, about running in Cowork's VM: no admin rights, the hosts it can reach, a headless Chrome for Linux arm64, fonts, and handing over without the Studio preview.
- Removed everything that needs a HyperFrames or HeyGen account, and the HeyGen-backed media: cloud rendering, publishing and sharing, sign-in, `media-use`'s HeyGen tools, and the plugin-install instructions. Generated media points to the ElevenLabs connector instead.
- Edited `SKILL.md` and most files under `references/` to match. The bundled scripts are unchanged apart from their tests, which were removed because they need the full upstream repository.
- `reverse-video-lite` is a shortened version of `reverse-any-video` that keeps only the local, no-account path.

HyperFrames and HeyGen are names of their owners and are used here only to describe what these skills work with.
