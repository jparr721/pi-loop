---
name: loop
description: Schedule fixed-cadence, self-paced, or authorized maintenance work in the current Pi session with pi-loop.
---

# Loop

Use pi-loop when the user asks to repeat, monitor, retry, or continue work over time.

## Choose the loop mode

- Use a **fixed loop** when cadence is predictable: `/loop 5m Check the deployment` or `CronCreate` with a five-field cron expression.
- Use a **self-paced loop** when each iteration should decide when it needs to run again: `/loop Check the deployment and choose the next useful check time`.
- Use **maintenance mode** only for ongoing work already authorized by the conversation: `/loop 15m` for fixed maintenance or bare `/loop` for self-paced maintenance. Maintenance does not authorize unrelated initiatives or irreversible actions.

Direct `CronCreate` defaults to `recurring: true` and `durable: false`. The `/loop` command creates a durable, session-bound job when the project is trusted, warns when an ephemeral session requires a session-only fallback, and rejects persisted untrusted-project creation.

## Self-paced decisions

During every self-paced iteration, make exactly one `ScheduleWakeup` call before ending the turn:

```json
{ "delaySeconds": 300, "reason": "waiting for CI" }
```

Optionally replace the next iteration's literal prompt:

```json
{ "delaySeconds": 900, "prompt": "Recheck CI and summarize only new failures" }
```

Stop when the objective is complete or continued polling is no longer useful:

```json
{ "stop": true, "reason": "objective complete" }
```

The delay must be an integer from 60 through 3600 seconds. Optional `reason` text is status-only, capped at 2,000 UTF-8 bytes, and never becomes executable prompt input. Do not provide `prompt` when stopping. Use `CronDelete` or `/loop cancel [id]` to cancel other jobs.

## Prompt delivery

Scheduled prompts are delivered as literal user-message text. A leading slash is **not** expanded into a Pi command, prompt template, MCP prompt, or skill. Write the actual natural-language instruction instead—for example, `Use the review-pr skill on PR 1234`, not `/review-pr 1234`.

Jobs execute only while their originating Pi session is open. Durable jobs are restored when that same persisted session is reopened in the same project; pi-loop does not run a background daemon while Pi is closed.
