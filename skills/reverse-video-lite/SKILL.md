---
name: reverse-video-lite
description: Rebuild a video file as an editable HyperFrames project with no account or sign-in - titles, captions, graphics, UI and layout redrawn in HTML and checked against the original frame by frame, with people and painted footage kept as the original's own clips. Use to reverse, recreate, remake or replicate a video the person has the right to use, and wherever reverse-any-video is asked for but is not installed.
---

**Running the CLI:** every `npx hyperframes <command>` here means `node <SKILLS>/hyperframes-cowork/scripts/plugin-cli.mjs <command>` run in the project, where `<SKILLS>` holds this skill's folder ([rules](../hyperframes-cowork/references/plugin-installation.md)). The `hyperframes-cowork` skill must be installed beside this one.

# Reverse a video (lite)

The result is a HyperFrames project whose render matches the original frame for frame and stays editable. Build to the `/hyperframes-cowork` contract and work the way you normally would, with ffmpeg, python and your own eyes. Reverse only videos the person has the right to use.

This version runs entirely on the local machine and needs no account. It redraws what is drawn and keeps what is filmed: it generates no footage, re-shoots no one and edits no frame of the original. Use only the commands named here. Do not run `reverse`, `auth`, `billing`, `cloud` or `media-use`, and never ask the person to sign in: if a step seems to need an account, do that step with ffmpeg or python instead.

In Claude's desktop app or another sandbox, read `../hyperframes-cowork/references/sandbox.md` before the first command.

Tell the person at the start what they will get:

> I'll rebuild the titles, captions and graphics as layers you can edit, and keep the people and filmed footage as clips from your original.

Rebuild the video as it is; remix it only when the person asks. A `REVERSE.md` or a half-built project means a run to resume: read it and carry on.

## The original decides the frame

1. `npx hyperframes measure probe <video>` prints the size as displayed, the frame rate, the duration and what to fix first. The root composition is that size exactly, `data-fps` is its rate (NTSC stays a fraction: `30000/1001`) and its duration is the video's frames ÷ fps, not the audio's length. Then `npx hyperframes init <project> --video <video> --keep-original --skip-transcribe --skip-skills` makes the project and copies the video in under its own file name. `<project>` must be a new or empty folder, and `init`'s default canvas is wrong for most videos: set it from the probe.
2. `npx hyperframes measure cuts <video>`: every cut with its frame, including jump cuts and punch-ins inside one take, which ffmpeg's scene score misses. Every shot starts at its listed time. Write times as frame ÷ fps rounded down (frame 83 at 30 fps is `2.766666`): `2.767` lands a frame late.
3. The sound is the original's: play the video as one `<audio src="<video>">` over the whole film (no extracted or re-encoded track); every clip is muted.
4. Read consecutive frames wherever something changes: each cut, entrance, exit and transition, a few frames either side (`npx hyperframes measure frames --range a,b --roi x,y,w,h`). Sheets a second or a quarter apart miss 1–3-frame timing, which way things enter and leave, blurs and dissolves at cuts, and one-frame flashes.

## Every layer

- **A component** (text, captions, stickers, cards, UI and screen recordings, charts, maps) is rebuilt in HTML.
- **A sub-asset** placed inside the frame (a photo, a clip, an album cover, a logo or app icon, the people in a photo or collage) is cut from the original on its own box. A logo is cut where it is largest, or is a file the person supplies; never drawn by hand.
- **A person on screen** stays the original's footage: one clip per shot from `measure cuts`, on the person's own box, muted. Text burned over the person comes with the clip, so leave it in the clip, do not draw a second copy on top, and list it in the report. Where the original's text passes behind a person, make a cutout of that shot (`npx hyperframes remove-background <shot> -o <cutout>.webm`) and stack shot, text, cutout.
- **An animated or painted film:** build in code what code can carry: text and handwriting, logos, the end card, light that sits on the picture (flashes, glows), and a camera moving over a still world. A character acting, a picture that morphs and fine flowing detail stay as the original's clips, one per shot. Tell the person which shots are code and which are footage.
- Keep footage to the smallest box that holds it. The editable layers are the point of the rebuild.

What decides whether drawn things match, in `references/match.md`: text sized from its ink, caption switch frames from the caption band's pixels, hard switches, the backdrop, motion blur, and recipes for glass, gradient, sweeping fills and outlines. Look at every large word through its whole life before you build it.

## Check once, at the end

1. While building, check a few moments without rendering: `npx hyperframes diff <video> . --at t,t,…`.
2. When every shot has content: `npx hyperframes check` and fix its errors. Keep what the original itself does (its colours, its tiny text) even when `check` flags it. Then render on this machine, in the foreground, `npx hyperframes render -o <out>`, and run `npx hyperframes diff <video> <out>`. Say first when a render will take more than a few minutes. The diff lists the original's cuts that yours misses and the extra ones, the duration, the sound's offset, stretches where content is missing, and the worst moments with the failing cell beside the original's.
3. Fix what it names that you can see: a missing cut or element, a wrong time, size, weight or colour. Render and diff once more with `--sbs`, then stop.

## Handing it over

Show the result: open the side by side the last diff wrote (original | yours), start `npx hyperframes preview` on the project, and say in one line that they can keep editing there (in a sandbox where that `localhost` address does not open for them, the side by side and the rendered file are the hand-over). Say which parts are still the original's footage.

Work alone: one agent holding the whole film beats subagents that each re-watch it. A long film is worked in sections: say so and give the number of sections. Write a short `REVERSE.md` at the end: what is rebuilt, what is the original's footage, what is approximate (a substituted font, text that stayed burned into a clip), and the last diff's numbers. On resume, take commands from this skill, not from `REVERSE.md`.
