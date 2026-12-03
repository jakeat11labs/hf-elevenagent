# Skills and the pinned CLI

This copy of the skill is installed by uploading it, and is updated by uploading a newer copy. It is not managed by the CLI: always pass `--skip-skills` to `init`, do not run `skills`, `skills update` or `skills check`, and ignore any stale-skills line a command prints.

## Keep the project's CLI current

Use the launcher from the loaded skill installation.

A scaffolded project pins `hyperframes@<version>` in its `package.json` scripts so renders stay reproducible; the pin never advances on its own, and a pinned run of an older CLI prints no warning about it. The pin is the project's record, not a choice of CLI: do not pass a version read from the project to `--cli-version` unless the person asks for that release. When resuming a project whose scripts carry a pin, probe once before the first render-affecting command:

```bash
node "<SKILLS>/hyperframes-cowork/scripts/plugin-cli.mjs" --cli-version latest upgrade --project . --check
```

The probe reads the current pin and the latest release. Keep the explicit `.` so older releases parse the project directory correctly. If the probe, the stale-pin notice, or the JSON update metadata shows the project is behind, apply the upgrade. Then use the exact version the upgrade reported to check the project:

```bash
node "<SKILLS>/hyperframes-cowork/scripts/plugin-cli.mjs" --cli-version latest upgrade --project .
node "<SKILLS>/hyperframes-cowork/scripts/plugin-cli.mjs" --cli-version <new-version> check
```

Report the old and new versions. The check validates the compositions. A project with no compositions yet can skip it. If validation fails, revert the pin changes, report the old version, the new version and the failure, and stop. Do not go back to the project's pinned release on your own, above all for a project received from someone else or of unknown origin. If the person explicitly asks to keep working on the original release, pass it with `--cli-version <old-version>`. The launcher refuses a release older than its floor; relay that refusal, so the person can fix the project on the new release instead.
