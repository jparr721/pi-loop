# pi-loop design

**Status:** Approved for implementation planning
**Date:** 2026-08-03
**Owner:** Jarred Parr
**Target repository:** `https://github.com/jparr721/pi-loop` (public, MIT)

## Summary

`pi-loop` will be a maintained Pi package that provides Claude Code-style scheduled prompts. It replaces the current unmanaged single-loop extension with a tested scheduler, model-callable cron tools, fixed and self-paced `/loop` modes, resumable project-local tasks, concurrency protection, and clear operational diagnostics.

This is a clean-room behavioral implementation based on the interfaces visible in the local Claude Code snapshot, Anthropic's public scheduled-task documentation, and Pi's documented extension APIs. Anthropic source will not be copied into or relicensed by this MIT repository.

## Evidence and precedence

The design is informed by:

- Local Claude Code files under `tools/ScheduleCronTool/`, especially `CronCreateTool.ts`, `CronListTool.ts`, `CronDeleteTool.ts`, and `prompt.ts`.
- Anthropic's current public documentation: <https://code.claude.com/docs/en/scheduled-tasks>.
- Pi extension, SDK, session, package, keybinding, and environment-variable documentation from `@earendil-works/pi-coding-agent`.

The local Claude Code snapshot is incomplete: core cron parsing, scheduling, locking, persistence, tests, and the bundled `/loop` skill are absent. Where the snapshot and current public documentation differ, current documented user-facing behavior takes precedence unless this specification explicitly says otherwise.

## Goals

1. Provide model-callable `CronCreate`, `CronList`, `CronDelete`, and `ScheduleWakeup` tools.
2. Support fixed, self-paced, and maintenance `/loop` modes.
3. Support standard five-field cron expressions in local time.
4. Never overlap two `pi-loop`-originated scheduled dispatches within one extension runtime, or across processes that open the same persisted Pi session and share the same Pi agent directory.
5. Coalesce missed recurring occurrences rather than building a backlog.
6. Support process-local jobs and explicitly durable project-local jobs.
7. Coordinate both session-only and durable dispatch when multiple Pi processes open the same persisted session.
8. Restore durable jobs across reload/resume without retaining stale Pi contexts or timer handles; session-only jobs intentionally end on reload.
9. Be testable without wall-clock sleeps or live model calls.
10. Ship as a public, tagged GitHub package installable through Pi.

## Non-goals

- Running jobs while no Pi process has the originating session open.
- A system daemon, launch agent, cloud service, or SDK host.
- General workflow orchestration unrelated to scheduled prompts.
- Sub-minute schedules.
- Extended cron syntax (`L`, `W`, `?`, month/day names, or seconds fields).
- Exactly-once execution across arbitrary process crashes. The design minimizes duplicates and prefers at-most-once dispatch after a successful claim.
- Coordinating multiple embedded SDK runtimes inside one OS process that intentionally open the same session file; the supported runtime shape is one active Pi CLI/session runtime per process.
- Preventing users from manually running the same session concurrently in two Pi processes. Cross-process coordination covers `pi-loop` dispatches; Pi itself does not expose a global user-run lock.
- Copying proprietary Claude Code implementation code.

## User-facing behavior

### Tool surface

The package registers the exact tool names below for prompt and skill compatibility.

#### `CronCreate`

Input:

```ts
{
  cron: string;
  prompt: string;
  recurring?: boolean; // default true
  durable?: boolean;   // default false
}
```

Output:

```ts
{
  id: string;
  cron: string;
  humanSchedule: string;
  recurring: boolean;
  durable: boolean;
  nextScheduledAt: string;
  nextRunAt: string;
  jitterMs: number;
  expiresAt: string;
}
```

Rules:

- The schema is strict.
- The memory repository has a hard limit of 50 active jobs per extension runtime. The durable-file transaction has a separate hard limit of 50 active jobs per originating session. Because process-local jobs are intentionally invisible to other processes, version 1 does not claim a hard combined 50-job limit across both repositories; `CronList` shows the combined view and `CronCreate` reports which repository limit was reached.
- The expression must be valid, must have a match in the next year, and must not imply an interval below one minute.
- Recurring cron tasks expire seven days after creation. At the expiry boundary, the engine enqueues one final, non-jittered fire as soon as the session is idle, then deletes the task.
- One-shot cron tasks expire seven days after their base scheduled time. A missed durable one-shot catches up only within that window; after it, the task is deleted without firing.
- Self-paced wakeup loops expire seven days after creation and stop without an additional final fire.
- IDs are eight lowercase hexadecimal characters generated from cryptographically random bytes; collisions are retried.
- Cron expressions are capped at 256 UTF-8 bytes and prompts at 25,000 UTF-8 bytes.
- `durable: false` stores the job only in the active extension instance. It dies on process exit or session replacement.
- `durable: true` stores the job in `.pi/scheduled_tasks.json`, bound to the originating Pi session, and restores it only when that session resumes in the same project.
- `durable: true` is rejected when `ctx.sessionManager.getSessionFile()` is undefined, because an ephemeral session has no resumable identity.

#### `CronList`

Input: strict empty object.

Output jobs include ID, normalized cron, human schedule, truncated prompt, recurrence, durability, lifecycle state (`scheduled`, persisted `awaiting_decision`/`paused_error`, or runtime-derived `queued`/`running`), next scheduled time, jittered run time, expiry, run count, and last error. The model-facing compact result truncates prompts; expanded TUI output may show full prompts only on explicit request.

#### `CronDelete`

Input: strict `{ id: string }`.

Deletion removes the task from storage and any internal pending queue. If its prompt has already been injected into Pi, deletion prevents future occurrences but does not abort the current agent run.

#### `ScheduleWakeup`

Input:

```ts
{
  delaySeconds?: number;
  reason?: string;
  prompt?: string;
  stop?: boolean;
}
```

Rules:

- It is valid only during an active self-paced loop iteration.
- `stop: true` cancels that loop's pending wakeup and future iterations.
- Otherwise `delaySeconds` is required and must be an integer from 60 through 3600.
- `prompt`, when supplied, replaces the next iteration's prompt.
- `reason` is retained for status and transcript rendering but is not trusted as executable input and is capped at 2,000 UTF-8 bytes.
- Only the first valid stop/reschedule decision in one iteration succeeds. Concurrent or repeated calls return the already-recorded decision without changing it.

### `/loop` command

Supported forms:

```text
/loop 5m check the deploy
/loop check the deploy
/loop 15m
/loop
/loop status
/loop list
/loop cancel [id]
/loop repair
```

Behavior:

- Jobs created through `/loop` are durable and session-bound by default, so they resume only when the same Pi session is reopened in the project. In an ephemeral Pi session, `/loop` creates a session-only job and emits a warning instead of creating an unrestorable durable record. Direct `CronCreate` calls retain their explicit `durable` setting and default to session-only.
- Interval plus prompt creates a fixed recurring loop and runs the first iteration immediately.
- Prompt without interval creates a self-paced loop, runs immediately, and instructs the model to call `ScheduleWakeup` with a delay from one minute to one hour or to stop.
- Interval without prompt creates a fixed maintenance loop.
- Bare `/loop` creates a self-paced maintenance loop.
- If a self-paced iteration neither reschedules nor stops, the controller schedules one fallback wakeup exactly 1,200 seconds later. If the fallback iteration also omits a decision, the loop ends.
- `status` gives a compact summary. `list` gives all current-session jobs. `cancel` cancels the sole loop, cancels by ID, or opens a selector when multiple loops exist and UI is available. In non-UI modes, an ID is required when ambiguous.
- `repair` is available only when durable storage is invalid and a validated backup exists. It displays the selected source and requires confirmation in UI mode; non-UI repair uses `/loop repair --yes`.

### Interval normalization

`/loop` accepts a positive duration no greater than seven days using seconds, minutes, hours, or days. It converts that duration to one of these wall-clock cron cadences:

- minute steps that divide 60: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, or 30 minutes;
- hour steps that divide 24: 1, 2, 3, 4, 6, 8, or 12 hours, always at minute 0;
- day-of-month steps from 1 through 7 days, always at local midnight.

Seconds first round up to a whole minute. The nominal duration is then mapped to the candidate with the smallest absolute millisecond difference; ties choose the slower candidate. The confirmation always reports the chosen cadence. Day steps follow cron's calendar behavior and restart at month boundaries; the confirmation calls them calendar-day steps rather than exact elapsed durations.

Cadences are wall-clock anchored, not creation anchored. For example, a five-minute loop created at 12:03 runs immediately and then at 12:05, 12:10, and so on. A two-hour loop created at 12:03 runs immediately and then at 14:00, 16:00, and so on.

`CronCreate` itself never rounds or rewrites a supplied expression.

### Maintenance prompt and `loop.md`

Maintenance iterations work through, in order:

1. unfinished work already authorized by the conversation;
2. the current branch or pull request, including CI, reviews, and conflicts;
3. bounded cleanup such as bug-finding or simplification when no higher-priority work remains.

They do not begin unrelated initiatives or authorize irreversible actions.

A plain Markdown file can replace this prompt:

1. `.pi/loop.md` in the trusted project;
2. `~/.pi/agent/loop.md` globally.

The project file wins. It is re-read before every maintenance iteration so edits take effect without reload. Content is capped at 25,000 bytes; both project and global files must be regular, non-symlinked files.

### Scheduled slash input

Pi's extension `sendUserMessage()` path disables prompt/skill expansion, and `pi.getCommands()` exposes provenance but no supported expansion operation. `pi-loop` therefore sends scheduled prompts as user-message text. A leading slash does not execute a built-in command, prompt template, extension command, MCP prompt, or skill. Users can schedule natural-language instructions such as `Use the review-pr skill on PR 1234`; the model may then invoke any skill that Pi normally exposes to it.

For reliable dispatch correlation, the extension prepends a transparent generated line: `[pi-loop task <8-hex-id> occurrence <16-hex-token>]`. The original prompt follows unchanged after one newline. The occurrence token is random per dispatch, is not an authorization secret, and lets the extension-sourced `input` and `before_agent_start` handlers match only that scheduled run. The stored prompt never includes this envelope.

### Escape-key difference

Pi reserves the `app.interrupt`/Escape key and rejects extension overrides. `pi-loop` will not replace Pi's interrupt behavior or wrap the user's editor. Therefore an idle Escape cannot cancel a waiting loop as it can in Claude Code. Users cancel with `/loop cancel`; `ScheduleWakeup({ stop: true })` supports model-initiated cancellation. Escape still aborts an active Pi run normally.

## Cron semantics

`CronCreate` accepts exactly five fields: minute, hour, day of month, month, and day of week.

Supported field syntax:

- wildcard: `*`
- integer values
- steps such as `*/15` and `1-20/3`
- inclusive ranges
- comma-separated lists

Constraints:

- minute: 0–59
- hour: 0–23
- day of month: 1–31
- month: 1–12
- day of week: 0–7, where 0 and 7 are Sunday
- names and extended operators are rejected
- when day of month and day of week are both constrained, either matching field satisfies the date, following Vixie cron
- times use the process's local timezone

The implementation may use a pinned, MIT-licensed cron library for occurrence calculation, but a package-owned validator must enforce this narrower grammar before the library runs. Time and timezone dependencies are injected behind interfaces so DST behavior is deterministic in tests.

## Jitter

Jitter follows current documented Claude behavior:

- Recurring tasks receive a deterministic non-negative offset capped at 30 minutes, or half the interval for schedules more frequent than hourly.
- One-shot tasks scheduled at minute `0` or `30` receive a deterministic early offset of at most 90 seconds.
- Other one-shot tasks receive no jitter.
- The offset derives from SHA-256 of the ASCII job ID. The first unsigned 64-bit big-endian word is reduced modulo `capMs + 1` using `bigint`. This version-1 mapping is part of the persisted compatibility contract.
- Recurring `jitterMs` is non-negative. One-shot early `jitterMs` is non-positive. `nextRunAt = nextScheduledAt + jitterMs`.
- If a newly created one-shot's early-jittered `nextRunAt` is already past while its base occurrence is still future, it becomes due immediately.
- The job stores both the base scheduled occurrence and jittered run time.

For irregular schedules, the interval used for the recurring cap is the duration between the current base occurrence and the next base occurrence.

## Architecture

### 1. Cron domain

Pure modules own parsing, validation, occurrence calculation, interval conversion, humanization, jitter, expiry, and IDs. They do not import Pi APIs or filesystem functions.

### 2. Repositories

A common repository interface supports list, get, create, update, delete, and atomic due-occurrence claim/advance operations. There is no post-dispatch acknowledgement because Pi's extension message API has none.

- `MemoryTaskRepository` holds session-only jobs.
- `FileTaskRepository` owns `.pi/scheduled_tasks.json` and filters by current session identity.
- `CompositeTaskRepository` presents the active session's combined view.

### 3. Scheduler engine

The engine depends on repository, clock, timer, dispatch, and diagnostics interfaces. It does not import Pi directly.

Responsibilities:

- maintain one cancellable wake timer for the nearest relevant deadline, capped to wake at least once per second so clock changes, external durable mutations, and leader renewal are observed;
- revalidate wall-clock time when the timer fires;
- verify the current session-scoped leader and create the dispatch barrier under the per-session state lock, then claim/advance a durable occurrence under the separate project task-file lock;
- coalesce missed recurring occurrences to one pending occurrence;
- sort simultaneous jobs by jittered due time, creation time, then ID;
- dispatch exactly one prompt at a time;
- advance recurring schedules from base cron occurrences, never completion time;
- remove one-shots and final expired recurring jobs in the claim transaction before fire-and-forget dispatch;
- generate a random 16-hex occurrence token and build the documented transparent dispatch envelope;
- while holding the per-session state lock, verify the session lease and absence of another dispatch barrier, then persist a `pending` barrier containing the token **before** advancing the occurrence or calling Pi;
- claim/advance the occurrence; if claim fails, clear only the matching owned barrier. If claim succeeds, call Pi's `sendUserMessage()`;
- require an extension-sourced `input` event and `before_agent_start` prompt that exactly match the enveloped text, transition the barrier to `running`, then wait for its `agent_settled` event before clearing the barrier and dispatching another job;
- if no matching run starts within five seconds, classify the existing `pending` barrier as an unconfirmed-dispatch quarantine and pause all further dispatch for that persisted session. There is no safe timeout-based continuation because Pi may still be in preflight. Reload does not clear the barrier. A later matching start/settle clears it; otherwise a different process may clear it only after the recorded owner PID is demonstrably absent.

### 4. Pi adapter

The adapter starts resources in `session_start`, never in the extension factory. It captures the current session context only for that runtime generation.

- `ctx.isIdle()` gates the start of a scheduled dispatch, but is not treated as a lock against user input: Pi can still accept an interactive/RPC prompt during scheduled-message preflight.
- `agent_settled` is the synchronization barrier for subsequent queued tasks.
- An `input` handler records extension-sourced scheduled input for dispatch correlation and otherwise leaves it unchanged.
- `before_agent_start` consumes the pending generation, marks the scheduled run as started, and injects one-turn self-paced controller instructions for dynamic iterations.
- `session_shutdown` clears timers, queues, leases, status, and retained contexts idempotently.
- `session_start` after reload/resume reconstructs durable declarative state and creates new runtime objects. Session-only jobs are not reconstructed and intentionally end on reload or any session replacement. Before dispatching, the new runtime also restores the session lease/quarantine state; an active quarantine from the same live process keeps reload paused.
- `session_tree` refreshes UI/runtime references but does not silently add or delete externally stored jobs.

### 5. Extension surface

One extension entry registers all tools, commands, lifecycle handlers, renderers, and status UI. A bundled `skills/loop/SKILL.md` teaches the model when and how to use the tools.

### 6. Package layout

```text
pi-loop/
  package.json
  package-lock.json
  README.md
  LICENSE
  CHANGELOG.md
  src/
    index.ts
    cron/
    domain/
    repositories/
    scheduler/
    pi/
  skills/loop/SKILL.md
  tests/
    unit/
    integration/
    fixtures/
  docs/superpowers/specs/
  .github/workflows/ci.yml
```

## Durable storage

### File location and trust

Durable tasks use `<project>/.pi/scheduled_tasks.json`. Durable operations require a trusted project. The extension rejects the operation if `.pi`, the task file, lock paths, or backup path are symlinks. It does not follow a project-controlled redirect to another location.

### Versioned format

Version 1 uses this strict logical schema; all timestamps are integer Unix milliseconds and every listed key is required unless its type includes `null`:

```ts
type TaskFileV1 = {
  version: 1;
  revision: number;
  jobs: DurableJobV1[];
};

type DurableJobV1 = {
  id: string;                    // /^[0-9a-f]{8}$/
  sessionId: string;
  sessionFile: string;           // absolute canonical path
  kind: "cron" | "wakeup";
  promptMode: "inline" | "maintenance";
  prompt: string;                 // empty only in maintenance mode
  createdAt: number;
  expiresAt: number;
  nextScheduledAt: number;
  nextRunAt: number;
  lastRunAt: number | null;
  runCount: number;
  jitterMs: number;
  state: "scheduled" | "awaiting_decision" | "paused_error";
  iterationStartedAt: number | null;
  lastError: string | null;      // at most 2,000 UTF-8 bytes
  cron: string | null;
  recurring: boolean;
  wakeupReason: string | null;
  fallbackCount: 0 | 1;
};
```

Invariants are validated in addition to shape: cron jobs require `cron`, `iterationStartedAt: null`, and may only be `scheduled` or `paused_error`; wakeups require `cron: null`, `recurring: true`, and `jitterMs: 0`; a wakeup in `awaiting_decision` requires a non-null `iterationStartedAt`, while other states require it to be null; inline jobs require a nonempty prompt; maintenance jobs require an empty stored prompt and resolve `loop.md` or the built-in maintenance prompt at each dispatch; all durable records have a canonical nonempty `sessionFile`; `nextRunAt` equals `nextScheduledAt + jitterMs`; counters are non-negative safe integers; and strings obey their documented byte limits. A `ScheduleWakeup` prompt replacement changes `promptMode` to `inline`. Queue/running state and leader ownership are runtime-only and are merged into `CronList` output rather than persisted as job lifecycle values.

Unknown future versions and unknown fields in version 1 fail closed. `revision` starts at zero and increments exactly once for every successful file mutation. The durable file is capped at 2 MiB.

`paused_error` is entered only when deterministic per-job schedule calculation/advancement fails after a previously valid record is loaded. It stores a bounded error, is never retried automatically in version 1, and can only be removed with `CronDelete`; storage-wide failures are runtime diagnostics and do not rewrite job state.

### Atomicity and backup

Mutations use an atomic lock directory with a strict owner record `{ version: 1, token: <32 lowercase hex>, pid: <positive integer>, processStartedAt: <Unix ms>, acquiredAt: <Unix ms> }`. The owner record is capped at 4 KiB. Acquisition times out after five seconds. A lock may be recovered only when it is at least 30 seconds old and the recorded PID is demonstrably absent (`ESRCH`); `EPERM`, an unreadable owner record, PID reuse uncertainty, or a live/paused process is treated as still owned. Age alone never makes a write lock stale.

When the primary does not yet exist, the repository treats it as the logical document `{ version: 1, revision: 0, jobs: [] }`; this bootstrap is allowed only while holding the lock. The first successful mutation writes a primary and does not create a backup. A backup begins with the second mutation, once a validated primary exists.

Mutations then use:

1. lock acquisition and owner-token verification;
2. read and fully validate the primary when it exists, otherwise use the logical empty document;
3. write the new primary to a same-directory temporary file;
4. flush the temporary file;
5. when a current validated primary exists, copy it to a backup temporary file, flush it, and atomically replace the backup;
6. atomically replace the primary with the new primary temporary file, so a valid primary remains present until the final rename;
7. best-effort directory flush where supported;
8. re-read the lock owner and confirm the same token before each rename;
9. lock release in `finally` only when the owner token still matches.

The primary and backup use user-only permissions where the platform supports them. Invalid primary data is never overwritten automatically. `/loop repair` can restore a validated backup.

### Cross-process leadership

Dispatch leadership is scoped by canonical persisted session identity and applies to **both memory and durable jobs**. Each persisted session gets a lease under `<agentDir>/state/pi-loop/leases/<sha256(sessionFile)>.json`, where `agentDir` is Pi's resolved agent directory rather than a hard-coded home path. The state directory and files receive the same regular-file, size, and symlink protections as project task storage. Two different sessions have independent leases; two processes opening the same session compete for one lease. Ephemeral sessions have no shareable session file and use runtime-only leadership, but they still persist a process-owned dispatch barrier keyed by session ID so reload cannot bypass an unresolved preflight. Non-leaders may create/list/delete their own memory jobs and may mutate durable jobs, but they cannot dispatch either kind until they hold the session lease.

A lease uses the strict schema `{ version: 1, token: <32 lowercase hex>, processInstanceId: <UUID>, pid: <positive integer>, sessionId: <nonempty string>, sessionFile: <canonical absolute path>, acquiredAt: <Unix ms>, expiresAt: <Unix ms> }`, is capped at 8 KiB, and rejects unknown fields. The token is a random 128-bit value. The duration is 15 seconds and the owner renews every five seconds. A contender may replace a lease under the per-session state lock only when it is expired **and** the recorded PID is demonstrably absent. A live, paused, `EPERM`, unreadable, or PID-reuse-uncertain owner remains leader even after heartbeat expiry; this intentionally favors safety over liveness. Immediately before creating a dispatch barrier, the writer verifies under that same state lock that its session lease token is current. A process that loses leadership discards all not-yet-dispatched envelopes and stops acquiring work.

Leadership is acquired on demand only when a runtime has due local work. A runtime with no due/queued/running scheduled work does not acquire or renew the lease. The owner holds it through its dispatch queue and active scheduled run, then releases it after the barrier clears and no local work remains. This prevents a process with no memory jobs from starving another process whose runtime-local job is due.

A claimed durable occurrence is advanced or removed in durable storage before the resulting prompt enters the runtime queue; a memory occurrence is advanced in its owning runtime before queueing. Because takeover requires the former PID to be absent, a paused process cannot lose its lease to another live dispatcher. Clean shutdown clears its runtime queue before releasing the lease. A crash after claim but before message injection can lose one occurrence; this is the documented at-most-once tradeoff.

Exactly-once execution cannot be guaranteed across a crash boundary.

### Session state, dispatch barrier, and quarantine

The extension keeps a process-wide UUID on `globalThis` under a package-specific `Symbol.for(...)` key so the same OS process retains its `processInstanceId` across extension reloads. A reloaded extension may adopt a lease whose PID and process instance match; independent processes cannot.

Session coordination state lives under `<agentDir>/state/pi-loop/` and uses the same atomic-directory lock protocol as durable task mutations, with one lock per session hash. Lease and quarantine filenames use the full lowercase SHA-256 of `file:<canonical-session-file>` for persisted sessions. Ephemeral sessions use SHA-256 of `ephemeral:<sessionId>` so a quarantine survives reload in that process even though the session cannot be resumed after process exit.

Every scheduled dispatch uses a strict barrier record:

```ts
type DispatchBarrierV1 = {
  version: 1;
  sessionKey: string;
  sessionId: string;
  sessionFile: string | null;
  taskId: string;
  occurrenceToken: string;       // 16 lowercase hex
  envelopedPromptSha256: string; // 64 lowercase hex
  processInstanceId: string;     // UUID
  pid: number;
  state: "pending" | "running";
  createdAt: number;
  startedAt: number | null;
};
```

The barrier is written before occurrence claim/advance. `pending` requires `startedAt: null`; `running` requires a start timestamp. The file is capped at 8 KiB and rejects unknown fields. Creating, transitioning, or clearing it occurs under the per-session state lock. A `pending` barrier older than five seconds is displayed as an unconfirmed-dispatch quarantine but keeps the same schema and safety behavior.

Reload and ordinary extension shutdown do not clear a barrier. It is cleared only after the exact enveloped run is observed to start and settle, or by a later process after the owner PID is demonstrably absent. A reloaded binding can recover correlation by matching the occurrence token and prompt hash in `before_agent_start`; if the run started before reload, it may clear on `agent_settled` only after the active session branch contains the matching enveloped user message. If the full matching user/terminal-assistant pair already exists and Pi is idle at `session_start`, the reloaded binding may clear the completed barrier. If PID liveness or transcript correlation is ambiguous, scheduling stays paused and `/loop status` reports the barrier path and restart/manual-inspection guidance.

## Busy, missed, and resumed jobs

- A due task waits while Pi is not idle.
- Multiple missed occurrences of one recurring job coalesce into one pending run.
- Each claim transaction captures one `claimTime`. Recurring advancement chooses the first base occurrence strictly after that `claimTime`; it never references the later fire-and-forget call time. If dispatch or the agent run crosses more cron boundaries, the next post-settle scan coalesces them into at most one additional pending run.
- Missed session-only jobs disappear with their process.
- On resume, an unexpired durable recurring job skips ordinary missed occurrences and resumes at the next future occurrence. If `expiresAt <= now`, the engine claims one final non-jittered fire immediately and removes the task before dispatch; this final fire occurs even when Pi was closed at the expiry boundary.
- Claiming a self-paced wakeup sets it to `awaiting_decision`, records `iterationStartedAt`, and increments its run count before dispatch. A valid `ScheduleWakeup` returns it to `scheduled`; stop deletes it.
- An unconfirmed self-paced dispatch remains in `awaiting_decision` while its persisted session is quarantined; it does not silently schedule a fallback while Pi might still begin the original run.
- On resume, expiry is evaluated first. An expired wakeup loop is deleted without a final fire. Otherwise a durable wakeup left in `awaiting_decision` counts as an omitted decision: fallback count zero schedules the exact 1,200-second fallback from `iterationStartedAt` (immediately if already overdue), while fallback count one deletes the loop.
- An overdue durable self-paced wakeup fires once on resume if the loop has not expired; multiple missed wakeups coalesce.
- A missed durable one-shot catches up once on resume when resumed no later than seven days after its base scheduled time, matching the catch-up behavior documented by the inspected repository prompt while bounding stale reminders. After that window it is deleted without firing. This intentional choice differs from newer public wording that only restores future one-shots.
- Simultaneous jobs run sequentially between settled agent runs.

## Errors and observability

### Validation errors

Errors identify the failing field, token, range, unsupported syntax, frequency, job limit, or lack of a next-year occurrence. Tool errors are thrown so Pi marks them as failed.

### Runtime errors

- Timer callbacks and asynchronous event work catch all errors.
- Pi's extension `sendUserMessage()` returns `void` and internally owns asynchronous failures, so `pi-loop` cannot observe an authoritative acceptance result or authentication/model/input-handler failures. It advances/removes the occurrence before calling this fire-and-forget API and does not automatically retry.
- The persisted `pending` dispatch barrier prevents reload or a second process from sending another job while Pi preflight remains unresolved. Extension-sourced `input` plus an exact `before_agent_start` envelope match transitions it to `running` and provides positive evidence that a run began.
- A `pending` barrier older than five seconds is reported as an unconfirmed dispatch; the occurrence remains consumed and all later dispatch stays paused.
- Reload never clears an active barrier merely because bindings changed. It follows the token/transcript recovery rules above. Otherwise the barrier remains while the owner PID is live; after process exit, a future process may clear it under the state lock and resume scheduling.
- A synchronous throw from a stale extension runtime is caught and reported, but the already-advanced occurrence remains consumed to preserve at-most-once behavior.
- All sessions require a writable, validated `<agentDir>/state/pi-loop` coordination directory before any new job is created because even ephemeral sessions need a barrier that survives reload in the same process. If it is unavailable, creation fails and existing jobs remain paused; the scheduler never silently falls back to an in-memory-only dispatch barrier.
- Storage, lease, barrier, and scheduler errors are summarized in footer status and available in `/loop status` without exposing full prompts.
- Repeated storage errors pause durable dispatch rather than spinning.

### UI

The footer shows active-job count, current scheduler state, and nearest run. Tool renderers show compact IDs and human schedules. Expanded results may show normalized expressions, next base time, jitter, durability, expiry, and errors.

## Security and privacy

- Extensions execute with full user permissions; installation instructions emphasize reviewing source and pinning a tag.
- Durable files can contain sensitive prompts. The README warns users not to commit `.pi/scheduled_tasks.json` and recommends excluding it from version control. The extension does not silently edit project `.gitignore`.
- No telemetry, network calls, or prompt uploads are added by `pi-loop`.
- Diagnostic output redacts prompts by default.
- Project `loop.md` is read only after Pi has established project trust.
- User-agent-dir coordination files contain IDs and prompt hashes but never prompt text.
- File size and job-count limits bound memory and parsing work.

## Testing strategy

Implementation is test-driven.

### Unit tests

- all accepted and rejected cron grammar;
- Sunday 0/7 and DOM/DOW OR semantics;
- leap dates and year boundaries;
- local timezone and DST gaps/repeated times;
- interval normalization and tie-breaking;
- deterministic jitter and bounds;
- seven-day final-fire expiry;
- humanization and ID collision retries.

### Repository tests

Using temporary directories and isolated processes:

- create/update/delete and session filtering;
- atomic replacement and backup rotation;
- malformed JSON and schema mismatch;
- symlink rejection;
- permissions where supported;
- concurrent writers, owner-token checks, and five-second lock timeout;
- stale lock recovery only for a demonstrably absent PID;
- per-session leader acquisition, five-second renewal, 15-second expiry, live-PID takeover restrictions, token fencing, and failover;
- dispatch barrier creation-before-claim, pending/running transitions, prompt-hash correlation, reload persistence, transcript recovery, and dead-owner cleanup.

### Engine tests

Using fake clocks/timers and fake dispatch:

- immediate and future scheduling;
- busy-to-settled transitions;
- no overlapping dispatch within a runtime or between same-session processes for both memory and durable jobs;
- reload during unresolved preflight remains barrier-paused;
- simultaneous ordering;
- coalesced missed recurring occurrences;
- fixed-schedule no-drift behavior;
- cancellation and replacement races;
- one-shot deletion;
- expiry final fire;
- fire-and-forget dispatch, positive start correlation, five-second unconfirmed-dispatch detection, scheduler-wide safety pause, and unobservable downstream failure behavior;
- process restart/resume behavior.

### Dynamic-loop tests

- model-selected wakeup;
- prompt replacement;
- explicit stop;
- first omission fallback at exactly 1,200 seconds;
- second omission termination;
- project/global/default maintenance prompt precedence;
- live `loop.md` reload and size limit.

### Pi contract tests

- extension and skill discovery;
- exact tool names and strict schemas;
- command parsing and literal delivery of slash-leading scheduled text;
- lifecycle startup/cleanup;
- stale-context prevention;
- custom rendering/status behavior in UI and non-UI modes.

### Installation smoke test

An isolated `PI_CODING_AGENT_DIR` installs the tagged Git source and verifies extension, command, skill, and tool discovery without relying on the developer's global Pi state.

## CI and release

GitHub Actions runs formatting, linting, strict typecheck, unit tests, integration tests, and package validation on Node 22.19.0 and 24. The package declares Node 22.19.0 as its minimum to match Pi 0.83. Tests must not require credentials, live model calls, or wall-clock sleeps.

Release sequence:

1. Implement and review locally.
2. Pass all tests and local package smoke tests.
3. Create public `jparr721/pi-loop` with MIT license.
4. Push the reviewed history.
5. Tag and release `v0.1.0`.
6. Verify remote installation in an isolated Pi agent directory.
7. Install globally with `pi install git:github.com/jparr721/pi-loop@v0.1.0`.
8. Move the legacy `~/.pi/agent/extensions/loop` and `~/.pi/agent/skills/loop` into a timestamped backup outside all Pi discovery paths.
9. Verify a clean Pi session discovers one `/loop` command, one loop skill, and all four tools.
10. Ask the user to run `/reload` in any already-open Pi session.

## Acceptance criteria

- All four tools are model-callable and validated.
- Fixed, dynamic, maintenance, status, list, cancel, and repair flows work.
- No two `pi-loop` scheduled prompts overlap within one runtime or across processes that open the same persisted session under one Pi agent directory.
- Both memory and durable jobs participate in the same persisted-session dispatch lease.
- Cron, jitter, expiry, resume, and missed-run behavior match this specification.
- Corrupt or symlinked storage fails safely without data loss.
- Test suites and CI pass without live services.
- `jparr721/pi-loop` is public, MIT licensed, and tagged `v0.1.0`.
- A remote-tag install works in an isolated Pi environment and then in the user's global Pi configuration.
- The old unmanaged loop implementation is backed up only after the replacement is verified.

## Residual risks

- A narrow crash window prevents a strict exactly-once guarantee.
- Local-time cron behavior depends on host timezone data; tests pin representative zones but cannot cover every platform database revision.
- Pi does not permit extensions to override its reserved Escape binding, so waiting-loop cancellation uses `/loop cancel` rather than idle Escape.
- Pi exposes no extension lock for interactive/RPC input during `sendUserMessage()` preflight. The barrier serializes `pi-loop` dispatches, but a user can submit work during that preflight and Pi owns how those inputs are ordered.
- Jobs cannot execute while no Pi process has the originating session open.
- Durable prompt text is stored locally in plaintext, as disclosed in the README and status output.
