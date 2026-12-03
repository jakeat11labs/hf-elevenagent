# A local voice

`npx hyperframes tts` speaks text with Kokoro on this machine: free, no account, no connector. Use it when the ElevenLabs connector is not available or the person asks for a local voice (`../media.md`). It writes a wav and returns no word timings, so run `npx hyperframes transcribe` on the result when captions need them.

```bash
npx hyperframes tts "Welcome to HyperFrames" -o assets/vo-intro.wav
```

## Voice selection

Default `af_heart`. Curated picks:

| Content type      | Voice                  |
| ----------------- | ---------------------- |
| Product demo      | `af_heart`, `af_nova`  |
| Tutorial / how-to | `am_adam`, `bf_emma`   |
| Marketing / promo | `af_sky`, `am_michael` |
| Documentation     | `bf_emma`, `bm_george` |
| Casual / social   | `af_heart`, `af_sky`   |

Run `npx hyperframes tts --list` for the bundled set.

## Other languages

The first letter of a voice id picks the phonemizer language; `--lang` overrides auto-detection.

| Prefix | Language             |
| ------ | -------------------- |
| `a`    | American English     |
| `b`    | British English      |
| `e`    | Spanish              |
| `f`    | French               |
| `h`    | Hindi                |
| `i`    | Italian              |
| `j`    | Japanese             |
| `p`    | Brazilian Portuguese |
| `z`    | Mandarin             |

```bash
npx hyperframes tts "La reunión empieza a las nueve" --voice ef_dora
```

Valid `--lang` codes: `en-us`, `en-gb`, `es`, `fr-fr`, `hi`, `it`, `pt-br`, `ja`, `zh`. Non-English phonemization requires `espeak-ng` system-wide (`brew install espeak-ng` / `apt-get install espeak-ng`).

## Speed

- `0.7-0.8`: tutorial, complex content, accessibility
- `1.0`: natural pace (default)
- `1.1-1.2`: intros, transitions, upbeat content
- `1.5+`: rarely appropriate, test carefully

## Long scripts

Past a few paragraphs, write the text to a `.txt` file and pass the path. Over ~5 minutes of speech, split into segments.
