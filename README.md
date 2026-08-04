# pi-loop

`pi-loop` schedules literal prompts in the current [Pi](https://github.com/badlogic/pi-mono) coding-agent session. It supports fixed wall-clock schedules, self-paced work whose next delay is chosen by the active turn, and maintenance work already authorized by the conversation.

## Requirements and installation

- Node.js 22.19.0 or newer.
- A Pi release with package, extension, skill, tool, project-trust, and session lifecycle APIs. This release is validated against `@earendil-works/pi-coding-agent` 0.83.0.

Pi packages execute code with the same system access as Pi. Review this repository, especially `src/index.ts`, `src/pi/`, `src/scheduler/`, and `skills/loop/SKILL.md`, before installing it.

Install the pinned v0.1.0 tag:

```bash
pi install git:github.com/jparr721/pi-loop@v0.1.0
```

Pinned Git packages are not advanced by `pi update --extensions`. To update, inspect the new tag or commit and install that explicit ref:

```bash
pi install git:github.com/jparr721/pi-loop@NEW_TAG_OR_COMMIT
```

Remove the configured package with:

```bash
pi remove git:github.com/jparr721/pi-loop@v0.1.0
```

`pi uninstall` is an alias for `pi remove`.

## Quick start

```text
/loop 5m Check the deployment and report only changes
/loop Check the deployment, then choose when another check is useful
/loop 15m
/loop status
/loop list
/loop cancel 1a2b3c4d
```

The first form is fixed cadence, the second is self-paced, and the promptless third form is maintenance mode. A new `/loop` job runs immediately; its cadence controls later iterations.

## `/loop` command

| Form | Behavior |
| --- | --- |
| `/loop <duration> <prompt>` | Start an immediate fixed recurring loop. |
| `/loop <prompt>` | Start an immediate self-paced loop. |
| `/loop <duration>` | Start immediate fixed maintenance work. |
| `/loop` | Start immediate self-paced maintenance work. |
| `/loop status` | Show scheduler state, active count, next run, quarantine, or error status. |
| `/loop list` | List jobs with prompt text redacted. |
| `/loop cancel [id]` | Delete future occurrences. UI mode asks when multiple jobs exist; non-UI mode requires an ID. |
| `/loop repair [--yes]` | Restore a validated backup over an invalid durable task file. UI mode asks for confirmation; non-UI mode requires `--yes`. |
| `/loop help` | Show command usage. |

Job IDs are eight lowercase hexadecimal characters. Cancelling a job does not terminate an agent turn that is already running; that turn is allowed to finish.

A duration is a positive whole number followed by `s`, `m`, `h`, or `d`, with a maximum of seven days. It is normalized to the nearest supported wall-clock cadence:

- minutes: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, or 30;
- hours: 1, 2, 3, 4, 6, 8, or 12;
- calendar days: 1 through 7.

Seconds are first rounded up to a whole minute. Equal-distance ties choose the longer cadence. For example, `61s` becomes every 2 minutes and `7h` becomes every 8 hours. These are local-time, five-field cron schedules aligned to wall-clock boundaries, not elapsed timers measured from the command. Calendar and daylight-saving transitions therefore follow the host's local clock and cron semantics.

Pressing **Escape** in Pi is different from `/loop cancel`: Escape interrupts the current model run, but it does not delete the loop. A fixed loop remains scheduled. A self-paced turn that ends without a valid decision receives the omission fallback described below.

## Tools

### `CronCreate`

Creates a fixed scheduled literal prompt.

```json
{
  "cron": "*/15 * * * *",
  "prompt": "Check the deployment",
  "recurring": true,
  "durable": false
}
```

- `cron` must have exactly five numeric local-time fields: minute, hour, day of month, month, and day of week. Six-field/seconds syntax and month or weekday names are rejected.
- `prompt` must be nonempty and at most 25,000 UTF-8 bytes.
- `recurring` defaults to `true`.
- `durable` defaults to `false`. Set it explicitly only after reading [Durability, trust, and storage](#durability-trust-and-storage).

Unlike `/loop`, `CronCreate` waits for the next cron occurrence instead of running immediately.

### `CronList`

Lists active jobs for this Pi session, ordered by next run. The default TUI rendering redacts prompts. The structured model-facing result contains at most a 96-byte prompt preview, so redaction must not be treated as a secrecy boundary. Maintenance prompt content is resolved only at dispatch and is not stored on the job.

A self-paced job may also show `wakeupReason`. This is the most recently recorded `ScheduleWakeup.reason`: status-only text that is persisted with a durable job and displayed by list output. It is never appended to or executed as the next prompt.

### `CronDelete`

Deletes one job by its eight-character ID:

```json
{ "id": "1a2b3c4d" }
```

As with `/loop cancel`, an already-running turn finishes.

### `ScheduleWakeup`

This tool is valid only during the matching active self-paced iteration. That turn must make exactly one decision before it ends.

Schedule the next iteration 60–3,600 seconds after the decision:

```json
{ "delaySeconds": 300, "reason": "waiting for CI" }
```

Optionally replace the stored literal prompt for later iterations:

```json
{
  "delaySeconds": 900,
  "prompt": "Recheck CI and summarize only new failures"
}
```

Or stop and delete the self-paced job:

```json
{ "stop": true, "reason": "objective complete" }
```

Exactly one of `delaySeconds` or `stop: true` is required. `prompt` cannot be supplied when stopping. A replacement prompt is capped at 25,000 UTF-8 bytes. `reason` is capped at 2,000 UTF-8 bytes and is non-executable status text. The first valid decision for an iteration wins; repeated calls return that recorded result.

If a self-paced turn settles without a decision—including an interrupted turn—pi-loop schedules one fallback 20 minutes after that iteration began. If the fallback iteration also omits a decision, the job is deleted.

## Maintenance mode and `loop.md`

Promptless `/loop` forms do not repeat the previous user message. They create maintenance jobs whose stored prompt is empty. Immediately before each dispatch, pi-loop safely reads the first available source in this order:

1. `<trusted-project>/.pi/loop.md`;
2. `<Pi agent directory>/loop.md` (normally `~/.pi/agent/loop.md`);
3. the package's built-in bounded maintenance instructions.

The project file is ignored when the project is untrusted. Files are re-read for every dispatch, must be regular non-symlink UTF-8 files, and are capped at 25,000 bytes. The built-in prompt continues authorized work, branch/PR maintenance, and bounded cleanup; maintenance mode does not grant authority for unrelated initiatives or irreversible actions.

## Scheduling, jitter, and expiry

Cron expressions use the machine's local wall clock. Each recurring `CronCreate` occurrence gets a deterministic nonnegative jitter derived from the job ID: at most half the interval for intervals under an hour, otherwise at most 30 minutes. A one-shot scheduled exactly on minute 0 or 30 may be moved up to 90 seconds earlier; other one-shots have no jitter. The immediate first run created by `/loop` has no jitter, while later fixed-loop occurrences use recurring jitter. `CronList` and creation results expose both the nominal `nextScheduledAt` and actual `nextRunAt`.

Jobs have bounded lifetimes:

- recurring cron, fixed `/loop`, and self-paced `/loop` jobs expire seven days after creation;
- a one-shot `CronCreate` expires seven days after its scheduled occurrence.

Recurring cron jobs receive their final expiry claim when the session is open and idle, then are removed. Expired wakeups and stale missed one-shots are removed without starting new work. Create a new job if work is still authorized after expiry.

Only one prompt is dispatched at a time per session, and due work waits until Pi is idle.

## Durability, trust, and storage

Durability is scoped to the originating Pi session, its canonical session file, and the same project:

- `/loop` defaults to durable storage when the session is persisted and the project is trusted.
- In an ephemeral session, `/loop` warns and creates a session-only in-memory job.
- In a persisted but untrusted project, `/loop` rejects creation; it does not silently downgrade.
- `CronCreate` defaults to session-only. `durable: true` requires both a persisted session and a trusted project.
- Session-only jobs disappear on reload, session replacement, or exit.
- Durable jobs are restored only when that same persisted session is reopened in the same project.

Durable jobs are stored in the project at `.pi/scheduled_tasks.json` using a strict version-1 JSON schema. The file can contain session IDs, canonical session paths, schedules, status reasons, errors, and **plaintext prompts**. Transactions may also create `.bak`, `.lock`, temporary, or `.corrupt-*` siblings. Directory permissions are tightened where the platform supports it, but this is not encryption.

Do not schedule passwords, API keys, private tokens, or other sensitive prompt text. Prompt text also enters the Pi conversation when dispatched. Compact rendering and previews reduce accidental display; they do not make the data secret.

pi-loop never edits a consuming project's `.gitignore`. Add this rule yourself so task files, backups, locks, and diagnostics are not committed:

```gitignore
.pi/scheduled_tasks.json*
.pi/.scheduled_tasks.json.*
```

Review already-tracked files separately; adding an ignore rule does not remove them from Git history.

## Dispatch barriers, reload, and recovery

Before delivery, pi-loop writes a per-session dispatch barrier under `<Pi agent directory>/state/pi-loop/`, then atomically claims/advances the job before sending literal user text. Process leases and exact task/occurrence/prompt correlation prevent two Pi processes from knowingly delivering the same occurrence.

Pi's delivery API is fire-and-forget, so a crash can leave acceptance ambiguous. On reload, pi-loop does **not** blindly resend. It clears a barrier only with evidence: an exact terminal transcript while Pi is idle, an exact matching lifecycle settlement, a safely abandoned pre-dispatch claim, or proof that the distinct previous owner process is dead. Otherwise the barrier remains. An unconfirmed pending dispatch becomes `quarantined` after five seconds, pauses later delivery, and appears in `/loop status` and the footer rather than being guessed away. Reload reconstructs durable jobs and barrier status; session-only jobs are intentionally lost.

If `.pi/scheduled_tasks.json` is invalid and its `.bak` is valid, `/loop repair` can preserve the invalid primary as a diagnostic and restore the backup after explicit confirmation. It does not bypass an ambiguous dispatch barrier.

## Literal delivery and operating limits

Scheduled prompts are passed to Pi as literal user-message text. A leading slash is **not** expanded into a slash command, prompt template, MCP prompt, or skill. Schedule the natural-language instruction—for example, `Use the review-pr skill on PR 1234`, not `/review-pr 1234`.

Jobs run only while their originating Pi session is open. pi-loop is an in-process extension, **not a daemon**: it does not wake a closed Pi process, run while the computer is asleep, provide delivery guarantees across downtime, or continue jobs in another session.

## Development

```bash
npm ci
npm run check
npm run pack:check
npm test -- tests/integration/package-smoke.test.ts
```

The package smoke test packs the release, checks its allowlist, installs it with Pi 0.83.0 and its peers in a temporary npm project, then uses Pi's extension discovery and loader to verify the registered command and tools without a model call.

## License

MIT
