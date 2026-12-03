# Media: generating it and bringing it in

Generated media comes from the ElevenLabs connector. Real things come from their source first: the product's screens, the brand's logo, the person's own footage and tracks. Generate only what has no source.

## Which tool

| Need | Connector tool |
| --- | --- |
| A still: backdrop, texture, illustration | `creative_generate_image` |
| A change to an image you already have | `creative_edit_image` |
| A video clip: b-roll, a moving backdrop | `creative_generate_video` |
| Voiceover, narration, a character's line | `creative_generate_speech`, with a `voice_id` from `creative_list_voices` or the person |
| Music | `creative_generate_in_flow` with `node_type: "music"` |
| Sound effects | `creative_generate_in_flow` with `node_type: "sfx"` |
| Word timings from speech, for captions | `creative_transcribe_audio`, with `connect_from` set to the audio's node on the same flow |

The connector's own instructions say how to call these: which model, how many takes, how to poll and when to price a run first. Follow them, and read `creative_get_model_guide` before prompting a model you have not used.

Generation spends the person's ElevenLabs credits. Before the first call of a run, tell them in one line what you are about to generate. Price a video or anything long with `estimate_only` and say the figure before running it. Never call a tool a second time to retry: that starts and charges a second generation.

## What to ask for

- **Image and video:** the composition's aspect, the look from `SPEC.md`, and no words in the picture. Text is HTML, so it stays editable and sharp.
- **Voice:** the script as it is spoken: names instead of handles, numbers as words. Say which voice you picked.
- **Music:** the film's feel and tempo, not its subject, at the film's length, instrumental unless asked (`sound.md` §3).
- **Sound effects:** one sound per generation, named by what makes it and how long it lasts (`sound.md` §4).

## Bringing a result into the project

1. Poll `creative_get_flow_run_status` until the run is done. Read each result's file link from it, or from `creative_get_generations` (`full_res_url`).
2. Download the file into `assets/` under a name that says what it is: `curl -L --fail -o assets/vo-intro.mp3 "<link>"`. The links are signed and expire, so download as soon as the run completes.
3. The composition plays the file in `assets/`, never the link (contract rules 4 and 10).
4. If this machine cannot download it, give the person the flow link the tool returned, ask them to save the file into `assets/`, and build the rest meanwhile.
5. With several takes, choose by looking or measuring, say which you kept, and leave the others on the flow.

Then check what arrived before you time anything to it:

- Any file: `ffprobe` for its duration and streams.
- Voice: every word's start and end, for captions (`captions.md`). For a voice you just generated, pass its node to `creative_transcribe_audio` on the same `flow_id` and read `words` from the finished run: no upload and no local model. For a file that is only on disk, `npx hyperframes transcribe assets/<file> --json`.
- Music: `npx hyperframes beats` for its strong beats (`film.md`).
- Levels: `npx hyperframes normalize-audio` and `npx hyperframes audio <file> --json` (`sound.md` §5).

A generated clip is a muted `<video class="clip">`; voice, music and effects are each an `<audio>` with an `id` (contract rules 7 and 8).

## Local tools that need no connector

These run on this machine, free, with no account.

| Job | Command | Read |
| --- | --- | --- |
| Footage that looks dark, flat or dull; a grade, grain, blur, vignette or a stylized look | `media-treatment`, `grade-compare` | `media/local.md`, then `media/treatments.md` and one section of `media/treatment-recipes.md` |
| A cutout of a person or object | `remove-background` | `media/remove-background.md` |
| Word timings from speech; importing `.srt`, `.vtt` or Whisper JSON | `transcribe` | `media/transcribe.md` |
| Fades, gain, ducking, effects, automation and buses on placed audio | `data-volume`, `data-fx-chain`, `data-automation` | `media/mixing.md` |
| Matching loudness; the beat grid | `normalize-audio`, `audio`, `beats` | `media/local.md` |
| A local voice, as a fallback | `tts` | `media/tts-local.md` |

Feedback that footage is dark, flat or dull, should feel retro or printed, or needs a reveal is a media request: inspect the real `<img>` or `<video>`, pick one intent, and persist it with `npx hyperframes media-treatment`, never a CSS, SVG or `.cube` stand-in.

## In a sandbox

The VM's limits and what to do at a blocked host are in `sandbox.md`. The connector's generation runs on ElevenLabs, outside the VM, so only the finished file has to come in.

- Prefer the connector for a voice and for word timings. `tts`, `transcribe` and `remove-background` each download a model on first use (Whisper is 75 MB to 3 GB) from a host a sandbox blocks by default, and run on the CPU: say the size and that it will be slow before starting one.
- A file the sandbox will not download: the person can also save it into `assets/` themselves.
- Install steps written for macOS (Homebrew, Apple-silicon models) do not apply there.

## Without the connector

Use the person's own files. A voice can come from `npx hyperframes tts`. With no music source, deliver silent and say so in one line (`sound.md` §3). Do not run `media-use` or sign in to HeyGen to fill the gap.

## People and voices

Generate a real person's face or voice only when the person says it is their own or that they have the right to use it.
