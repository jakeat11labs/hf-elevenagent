# The HyperFrames registry

About 450 ready-made blocks and components, installed as editable source. Starting from an item is faster and usually better than writing the effect yourself, and an installed item is ordinary source in your project: change it, cut it down, restyle it.

## Find and install

There is no `hyperframes registry` command; searching is `catalog`, installing is `add`.

```bash
npx hyperframes catalog --query "<what the beat should do, in English>" --json
npx hyperframes add <name> --json        # prints the written files and the mount snippet
```

- Query in English even when the video is not: the catalog is indexed in English, and another script returns `No searchable words in query`, which is not a gap.
- Search is local, needs no account and sends nothing. The default `words` tier only finds items that reuse your words; `--on-device` ranks by meaning after a one-time ~33 MB download. Offer that download and let the person decide; never enable it silently. The `--json` envelope names the tier that answered.
- Narrow with `--type block|component` and `--tag <tag>`. `add <tag>` installs every block with that tag; dependencies install first. `add` needs the network even for an item installed before; search works offline from the cached manifest.
- Nothing fits: hand-build it. Do not run the `feedback --search-miss` line that `catalog` prints.

Tiers, `dropped` and `unindexed`, stale indexes, offline behaviour: `registry/search.md`. The full list of items by family: `registry/discovery.md`.

## What's in it

| Blocks: a scene with its own timeline | Examples |
| --- | --- |
| Transitions | `beat-freeze-cut`, `chromatic-radial-split`, `cinematic-zoom` |
| Overlays and lower thirds | `camcorder-hud`, `editorial-flash-overlay`, `lt-clean-bar` |
| Title cards and kinetic type | `canopy-part-title`, `code-slice-hero` |
| Social, chat and UI cards | `ai-chat-reveal`, `chatgpt-exchange` |
| Code, charts, data and maps | `code-diff`, `bar-chart-race`, `data-chart` |
| 3D, shader and backgrounds | `app-showcase`, `aurora`, `blob` |

| Components: a snippet merged into your scene | Examples |
| --- | --- |
| Motion primitives and text effects | `agent-cursor`, `blur-in`, `bottom-up-letters` |
| Caption styles | `caption-clip-wipe`, `caption-editorial-emphasis` |
| Camera moves | `camera-shake`, `camera-scan-gate` |
| Product demo and UI props | `before-after-wipe`, `browser-device-stage` |
| Textures, particles and effects | `ascii-render-pass`, `grain-overlay` |

## Wiring

- **Block**: installs to `compositions/<name>.html`. Mount it with `data-composition-src`, `data-composition-id` matching the block's own id, `data-start` and the `data-duration` you need; the snippet `add` prints is the starting point. `registry/wiring-blocks.md`, worked through in `registry/add-block.md`.
- **Component**: installs to `compositions/components/<name>.html`. Copy its markup, `<style>` and script into your scene, and follow its comment block if it hooks into your timeline. `registry/wiring-components.md`, worked through in `registry/add-component.md`.
- Take the largest unit that fits, then edit it. Keep an installed item's ids prefixed as they are, so two items can't collide.
- An item keeps its own variables; set them for one mount with `data-variable-values` on its host (`add --vars '{"title":"…"}'` writes that), and point its colour and font variables at your brand's.
- Beat-synced blocks take hit times from `npx hyperframes beats --json`: the beat times minus the mount's `data-start`.
- Install paths come from `hyperframes.json` (`registry/install-locations.md`).

## When the registry cannot be read

`catalog` and `add` both read `raw.githubusercontent.com`. A sandbox blocks that host by default (`sandbox.md`), and both fail with `The registry could not be read`. Ask the person to allow the host: that is the fix.

Until they do, where `git clone` from `github.com` works, the same source is in the public repository:

```bash
git clone -q --depth 1 --filter=blob:none --sparse https://github.com/heygen-com/hyperframes ~/hf-registry
git -C ~/hf-registry sparse-checkout set registry/components registry/blocks   # about 110 MB
grep -il "film grain" ~/hf-registry/registry/*/*/registry-item.json
```

An item's `registry-item.json` gives its description and tags, and for each file its `path` and the `target` it belongs at in the project. A component's file is what `add` would write: copy it to its `target` and wire it as usual. A block's file is rewritten by `add`, so read it as the model for your own scene, or copy it and fix what `lint` and `check` report. Either way the item is not recorded in `hyperframes.json`.
