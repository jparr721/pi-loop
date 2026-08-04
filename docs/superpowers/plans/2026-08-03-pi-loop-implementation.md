# Pi Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build, test, release, and safely install a production-quality Pi scheduler exposing `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`, `/loop`, and the loop skill.

**Architecture:** Pure cron/domain modules feed memory and transactional file repositories. A scheduler engine coordinates due-occurrence claims through per-session leases and persisted dispatch barriers, while a thin Pi adapter owns lifecycle events, tools, commands, status UI, and message correlation. Filesystem, clock, timer, PID-liveness, random, and Pi APIs stay behind interfaces so tests need neither sleeps nor model calls.

**Tech Stack:** TypeScript 5, Node.js 22.19.0+, Pi extension APIs, `cron-parser`, Zod, Vitest, and Biome; npm lockfile; GitHub Actions on Node 22.19.0/24.

## Global Constraints

- Runtime minimum is Node.js 22.19.0 to match Pi 0.83; CI covers Node 22.19.0 and 24.
- The package is ESM, MIT licensed, public, GitHub-distributed, and initially not published to npm.
- Pi core packages are `peerDependencies` with `"*"` ranges and are never bundled.
- Durable tasks live only at `<project>/.pi/scheduled_tasks.json`; coordination state lives under Pi's resolved `<agentDir>/state/pi-loop/`.
- Durable schema is strict version 1; unknown fields and future versions fail closed.
- Prompts are capped at 25,000 UTF-8 bytes, cron expressions at 256 bytes, errors at 2,000 bytes, the task file at 2 MiB, and owner/lease/barrier records at their specification limits.
- Scheduled prompts are fire-and-forget, occurrence state advances before dispatch, and downstream dispatch is never retried automatically.
- Every `pi-loop` dispatch uses the per-session lease and a persisted pre-dispatch barrier; reload does not clear uncertainty.
- Session-only jobs die on reload/session replacement; durable jobs restore only for the same canonical session file and project.
- Tests use fake clocks/timers/process probes and temporary directories; they must not require credentials, live model calls, or wall-clock sleeps.
- Do not remove or modify the legacy global loop until the tagged remote install passes isolated smoke tests.
- Do not copy proprietary Anthropic implementation source; implement from the approved behavioral specification.

---

## File Map

```text
.github/workflows/ci.yml                  Node matrix and package checks
CHANGELOG.md                              v0.1.0 release notes
LICENSE                                   MIT license
README.md                                 install, usage, security, durability
package.json                              Pi resources, scripts, deps, engines
package-lock.json                         pinned dependency graph
tsconfig.json                             strict NodeNext checking
biome.json                                formatting/lint policy
src/index.ts                              extension entrypoint only
src/domain/types.ts                       task, lease, barrier, result types
src/domain/schema.ts                      strict Zod schemas and invariants
src/domain/errors.ts                      typed public/internal errors
src/domain/ids.ts                         cryptographic IDs/tokens and hashes
src/cron/validate.ts                      package-owned five-field validator
src/cron/schedule.ts                      occurrence calculation/humanization
src/cron/jitter.ts                        compatibility jitter mapping
src/cron/duration.ts                      `/loop` duration normalization
src/repositories/contracts.ts             repository interfaces and mutations
src/repositories/memory.ts                process-local repository
src/repositories/file-lock.ts             fenced atomic directory lock
src/repositories/file.ts                  durable task file transactions/repair
src/repositories/composite.ts             combined current-session view
src/coordination/state-store.ts           lease/barrier atomic state records
src/coordination/leader.ts                on-demand lease lifecycle
src/scheduler/clock.ts                    real/fake-friendly clock/timer contracts
src/scheduler/engine.ts                   due scans, claim, queue, dispatch barrier
src/scheduler/advance.ts                  recurring/expiry/resume transitions
src/loop/controller.ts                    self-paced wakeup state machine
src/loop/maintenance.ts                   live prompt precedence and safety
src/pi/runtime.ts                         session runtime construction/teardown
src/pi/dispatch.ts                        Pi envelope/event correlation adapter
src/pi/tools.ts                           exact four tool registrations
src/pi/commands.ts                        `/loop` parser and handlers
src/pi/render.ts                          tool/UI/status render helpers
skills/loop/SKILL.md                      model guidance

tests/helpers/fakes.ts                    clocks, timers, repositories, Pi stubs
tests/helpers/fs.ts                       temporary filesystem fixtures
tests/unit/domain-schema.test.ts
tests/unit/cron.test.ts
tests/unit/memory-repository.test.ts
tests/unit/file-repository.test.ts
tests/unit/coordination.test.ts
tests/unit/scheduler.test.ts
tests/unit/dynamic-loop.test.ts
tests/unit/maintenance.test.ts
tests/integration/pi-contract.test.ts
tests/integration/multi-process.test.ts
tests/integration/package-smoke.test.ts
```

---

### Task 1: Package Foundation and Strict Domain Model

**Files:**
- Create: `package.json`, `package-lock.json`, `tsconfig.json`, `biome.json`, `LICENSE`
- Create: `src/domain/types.ts`, `src/domain/errors.ts`, `src/domain/schema.ts`, `src/domain/ids.ts`
- Create: `tests/unit/domain-schema.test.ts`

**Interfaces:**
- Produces: `DurableJobV1`, `TaskFileV1`, `LeaseV1`, `DispatchBarrierV1`, `SchedulerJob`, `parseTaskFile(value)`, `parseLease(value)`, `parseBarrier(value)`, `newJobId(existing)`, `newToken(bytes)`, `sha256Hex(text)`.
- Consumes: only Node standard library and Zod.

- [ ] **Step 1: Create package/tooling metadata and install dependencies**

Use `package.json` with this public contract:

```json
{
  "name": "pi-loop",
  "version": "0.1.0",
  "private": false,
  "type": "module",
  "license": "MIT",
  "engines": { "node": ">=22.19.0" },
  "files": ["src", "skills", "README.md", "LICENSE", "CHANGELOG.md"],
  "pi": { "extensions": ["./src/index.ts"], "skills": ["./skills"] },
  "scripts": {
    "format": "biome format --write .",
    "format:check": "biome format .",
    "lint": "biome lint .",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:unit": "vitest run tests/unit",
    "test:integration": "vitest run tests/integration",
    "check": "npm run format:check && npm run lint && npm run typecheck && npm test",
    "pack:check": "npm pack --dry-run"
  },
  "dependencies": {
    "cron-parser": "5.4.0",
    "zod": "3.25.76"
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-coding-agent": "*"
  },
  "devDependencies": {
    "@biomejs/biome": "2.2.0",
    "@earendil-works/pi-ai": "0.83.0",
    "@earendil-works/pi-coding-agent": "0.83.0",
    "@types/node": "24.2.1",
    "typescript": "5.9.2",
    "vitest": "3.2.4"
  }
}
```

Run: `npm install`
Expected: lockfile is created and install exits 0.

- [ ] **Step 2: Write failing strict-schema tests**

Create table-driven tests proving: the exact version-1 fixture parses; unknown keys/future versions/unsafe counters/invalid state combinations fail; maintenance prompt must be empty; wakeups require `cron: null`, `recurring: true`, `jitterMs: 0`; `nextRunAt === nextScheduledAt + jitterMs`; byte limits use UTF-8 bytes; lease/barrier tokens and UUIDs are strict; `pending`/`running` timestamps agree.

```ts
it.each([
  ["unknown field", { ...validFile, extra: true }],
  ["future version", { ...validFile, version: 2 }],
  ["unsafe run count", fileWith({ runCount: Number.MAX_SAFE_INTEGER + 1 })],
])("rejects %s", (_name, value) => {
  expect(() => parseTaskFile(value)).toThrow(LoopValidationError);
});
```

- [ ] **Step 3: Run the schema test and verify red**

Run: `npm test -- tests/unit/domain-schema.test.ts`
Expected: FAIL because domain modules do not exist.

- [ ] **Step 4: Implement domain types, errors, strict schemas, IDs, and hashes**

Define discriminated public types exactly from the spec and use `z.object(...).strict().superRefine(...)`. Convert all Zod failures into `LoopValidationError` containing a bounded field path/message. Generate eight-hex job IDs with collision retry, 32-hex owner tokens, 16-hex occurrence tokens, and lowercase SHA-256 hashes using `node:crypto`.

- [ ] **Step 5: Verify Task 1**

Run: `npm run format && npm run lint && npm run typecheck && npm test -- tests/unit/domain-schema.test.ts`
Expected: all commands exit 0 and the schema suite passes.

- [ ] **Step 6: Commit Task 1**

```bash
git add package.json package-lock.json tsconfig.json biome.json LICENSE src/domain tests/unit/domain-schema.test.ts
git commit -m "feat: establish strict scheduler domain model"
```

---

### Task 2: Cron Validation, Occurrences, Jitter, and Duration Mapping

**Files:**
- Create: `src/cron/validate.ts`, `src/cron/schedule.ts`, `src/cron/jitter.ts`, `src/cron/duration.ts`
- Create: `tests/unit/cron.test.ts`

**Interfaces:**
- Consumes: `sha256Hex`, job IDs, injected `Date`/timezone inputs.
- Produces:

```ts
validateCron(expression: string): ValidatedCron
nextOccurrence(cron: ValidatedCron, afterMs: number, timeZone?: string): number
nextTwoOccurrences(cron: ValidatedCron, afterMs: number, timeZone?: string): [number, number]
humanizeCron(cron: ValidatedCron): string
jitterFor(jobId: string, recurring: boolean, baseMs: number, followingMs: number): number
parseLoopDuration(input: string): { cron: string; nominalMs: number; label: string }
```

- [ ] **Step 1: Write failing cron behavior tests**

Cover exactly five fields; wildcard/integer/range/list/step grammar; bounds; Sunday 0/7; Vixie day OR semantics; rejection of names/seconds/`L W ?`; no next-year occurrence; representative DST spring/fall cases with pinned `TZ`; deterministic SHA-256 bigint jitter including one-shot early offsets; every allowed duration cadence; seconds ceiling; nearest/tie-slower mapping; calendar-day labels.

```ts
expect(parseLoopDuration("90s")).toMatchObject({ cron: "*/2 * * * *", label: "every 2 minutes" });
expect(parseLoopDuration("90m")).toMatchObject({ cron: "0 */2 * * *" });
expect(() => validateCron("0 0 1 JAN *")).toThrow(/month names/i);
```

- [ ] **Step 2: Run the cron test and verify red**

Run: `npm test -- tests/unit/cron.test.ts`
Expected: FAIL on missing cron modules.

- [ ] **Step 3: Implement narrow package-owned validation before `cron-parser`**

Tokenize on ASCII whitespace, require five fields, parse comma/range/step forms without accepting library extensions, normalize DOW 7 to Sunday for validation, and retain the original normalized expression. Invoke `cron-parser` only after validation; reject expressions with no occurrence in the following calendar year.

- [ ] **Step 4: Implement occurrence, humanization, duration mapping, and compatibility jitter**

Use injected timezone options and integer milliseconds. For jitter, decode the first eight SHA-256 bytes as unsigned big-endian bigint and reduce modulo `capMs + 1`; recurring cap is `min(30m, interval/2)` only for intervals under one hour, otherwise 30m; one-shots at base minute 0/30 use negative values through 90 seconds.

- [ ] **Step 5: Verify Task 2**

Run: `npm run format && npm run typecheck && npm test -- tests/unit/cron.test.ts`
Expected: cron suite passes without real sleeps.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/cron tests/unit/cron.test.ts
git commit -m "feat: implement cron semantics and jitter"
```

---

### Task 3: Repository Contracts, Memory Store, and Composite View

**Files:**
- Create: `src/repositories/contracts.ts`, `src/repositories/memory.ts`, `src/repositories/composite.ts`
- Create: `tests/unit/memory-repository.test.ts`

**Interfaces:**
- Consumes: domain job types.
- Produces:

```ts
interface TaskRepository {
  list(): Promise<SchedulerJob[]>;
  get(id: string): Promise<SchedulerJob | undefined>;
  create(job: SchedulerJob): Promise<void>;
  update(id: string, mutate: (job: SchedulerJob) => SchedulerJob | null): Promise<SchedulerJob | undefined>;
  delete(id: string): Promise<boolean>;
  claimDue(now: number, id: string): Promise<ClaimResult>;
}
class MemoryTaskRepository implements TaskRepository
class CompositeTaskRepository
```

- [ ] **Step 1: Write failing memory/composite tests**

Prove copy-on-read, 50-job runtime limit, ID conflict, update/delete, deterministic list ordering, claim-before-dispatch transitions, one-shot removal, recurring advancement from captured claim time, current-session filtering delegated by composite, and duplicate IDs reported as corruption rather than silently shadowed.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/unit/memory-repository.test.ts`
Expected: FAIL on missing repositories.

- [ ] **Step 3: Implement repository contracts and memory transactions**

Use an internal promise mutex so every memory mutation is serial. Clone values with `structuredClone`; do not expose map references. `claimDue` accepts a captured `claimTime` and delegates transition calculation to an injected advancement function so file and memory semantics remain identical.

- [ ] **Step 4: Implement composite list/get/delete routing**

Merge stores, sort by `nextRunAt`, `createdAt`, ID, and attach `durable` only in view models rather than persisted records. Reject ambiguous duplicate IDs.

- [ ] **Step 5: Verify and commit Task 3**

Run: `npm run typecheck && npm test -- tests/unit/memory-repository.test.ts`
Expected: exit 0.

```bash
git add src/repositories tests/unit/memory-repository.test.ts
git commit -m "feat: add scheduler repositories"
```

---

### Task 4: Fenced File Lock, Durable Repository, Backup, and Repair

**Files:**
- Create: `src/repositories/file-lock.ts`, `src/repositories/file.ts`
- Create: `tests/helpers/fs.ts`, `tests/unit/file-repository.test.ts`

**Interfaces:**
- Consumes: strict schema parsers, repository contract, injected clock/PID probe/random token.
- Produces:

```ts
acquireDirectoryLock(options: LockOptions): Promise<LockHandle>
class FileTaskRepository implements TaskRepository
FileTaskRepository.repairFromBackup(confirm: boolean): Promise<RepairResult>
```

`LockHandle` exposes `assertOwner()` and idempotent `release()`; every rename must call `assertOwner()` immediately first.

- [ ] **Step 1: Write failing filesystem safety tests**

Use real temporary directories and fake PID probes. Cover absent-file bootstrap at revision 0; first write without backup; second write rotates validated primary into backup; revision increments once; fsync/rename order via an injected filesystem spy; malformed/oversize/unknown-schema fail closed; invalid primary is never overwritten; backup repair; symlink rejection for `.pi`, primary, backup, lock, and temp targets; 0600/0700 modes where supported; session filtering; 50 durable jobs per session; concurrent writers; lock timeout; dead-PID stale recovery; `EPERM`, live, unreadable, and PID-reuse uncertainty refusing recovery; owner-token fencing before rename/release.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/unit/file-repository.test.ts`
Expected: FAIL on missing file repository.

- [ ] **Step 3: Implement fenced atomic directory locks**

Create lock directory atomically, write strict owner JSON, cap it at 4 KiB, and retry through an injected timer until five-second timeout. Recover only when age is at least 30 seconds and `process.kill(pid, 0)` yields `ESRCH`; treat all other outcomes as owned. Release only when token still matches.

- [ ] **Step 4: Implement durable read/mutate/backup algorithm**

Canonicalize and validate project/session paths. Under the lock: parse primary or logical empty document; compute one mutation; write+flush a same-directory temp; if primary exists, write+flush+rename backup temp; assert owner before every rename; rename primary temp; best-effort directory fsync. Clean owned temps in `finally`; never auto-repair invalid primary.

- [ ] **Step 5: Implement explicit repair**

Require invalid primary, valid backup, and caller confirmation. Preserve the corrupt primary at a timestamped diagnostic path before atomically restoring backup; return source/destination metadata without prompt text.

- [ ] **Step 6: Verify and commit Task 4**

Run: `npm run typecheck && npm test -- tests/unit/file-repository.test.ts`
Expected: all filesystem tests pass.

```bash
git add src/repositories/file-lock.ts src/repositories/file.ts tests/helpers/fs.ts tests/unit/file-repository.test.ts
git commit -m "feat: add durable transactional task storage"
```

---

### Task 5: Per-Session Lease and Persisted Dispatch Barrier

**Files:**
- Create: `src/coordination/state-store.ts`, `src/coordination/leader.ts`
- Create: `tests/unit/coordination.test.ts`, `tests/integration/multi-process.test.ts`

**Interfaces:**
- Consumes: canonical session identity, `sha256Hex`, directory lock, strict lease/barrier schemas, process-wide UUID.
- Produces:

```ts
class SessionStateStore {
  readLease(): Promise<LeaseV1 | undefined>;
  acquireOrRenewLease(owner: ProcessIdentity, now: number): Promise<LeaseV1 | undefined>;
  releaseLease(token: string): Promise<void>;
  readBarrier(): Promise<DispatchBarrierV1 | undefined>;
  createBarrier(input: BarrierInput): Promise<DispatchBarrierV1>;
  markRunning(token: string, startedAt: number): Promise<void>;
  clearBarrier(token: string, proof: BarrierClearProof): Promise<void>;
}
class OnDemandLeader
```

- [ ] **Step 1: Write failing lease/barrier tests**

Prove full SHA-256 filenames; persisted-session and ephemeral keys; one process-wide UUID survives module runtime recreation; lease duration 15s/renewal 5s; on-demand acquisition; release after queue drains; takeover only after expiry plus demonstrably dead PID; same-process reload adoption; token fencing; barrier written before claim callback executes; prompt hash/token matching; pending→running→clear; five-second quarantine classification; reload persistence; transcript recovery; dead-owner clear; ambiguous liveness pause; no prompt text in state files.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/unit/coordination.test.ts tests/integration/multi-process.test.ts`
Expected: FAIL on missing coordination modules.

- [ ] **Step 3: Implement session state store**

Resolve the agent dir supplied by Pi, trust its canonical root, reject symlinked descendants, and use one per-session state lock. Persist strict user-only lease/barrier files through same-directory write+flush+rename. Put process UUID on `globalThis[Symbol.for("pi-loop.process-instance")]`.

- [ ] **Step 4: Implement on-demand leadership and barrier proof rules**

Acquire only when local due work exists. Renew while queued/running/barrier-active. Release when idle. A barrier may clear from exact current event correlation, a verified matching terminal transcript while Pi is idle, or a later process with proven-dead owner PID; no age-only clear exists.

- [ ] **Step 5: Verify and commit Task 5**

Run: `npm run typecheck && npm test -- tests/unit/coordination.test.ts tests/integration/multi-process.test.ts`
Expected: tests pass without sleep by fake clock/PID probes.

```bash
git add src/coordination tests/unit/coordination.test.ts tests/integration/multi-process.test.ts
git commit -m "feat: coordinate session dispatch safely"
```

---

### Task 6: Scheduler Advancement and Engine

**Files:**
- Create: `src/scheduler/clock.ts`, `src/scheduler/advance.ts`, `src/scheduler/engine.ts`
- Create: `tests/helpers/fakes.ts`, `tests/unit/scheduler.test.ts`

**Interfaces:**
- Consumes: repositories, cron calculations, on-demand leader, session state store, dispatch adapter.
- Produces:

```ts
interface DispatchPort { send(envelopedPrompt: string): void }
interface SchedulerEvents { onState(change: SchedulerState): void }
class SchedulerEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  rescan(): Promise<void>;
  onInput(event: CorrelationInput): Promise<void>;
  onBeforeAgentStart(prompt: string): Promise<void>;
  onAgentSettled(branch: readonly unknown[]): Promise<void>;
  status(): SchedulerStatus;
}
advanceJob(job: SchedulerJob, claimTime: number): AdvanceResult
```

- [ ] **Step 1: Write failing fake-clock engine tests**

Cover one cancellable nearest timer capped at one second; wall-clock revalidation; idle gating; deterministic ordering by jittered due/creation/ID; simultaneous sequential runs; claim/advance before `send`; exact envelope; one barrier per dispatch; no overlap; memory and durable paths; missed recurrence coalescing; advancement strictly after captured claim time; no completion-time drift; one-shot removal/catch-up seven-day bound; recurring expiry final immediate non-jittered fire; wakeup expiry deletion; restart/resume; cancellation race; synchronous send throw consumed/no retry; unconfirmed pending after exactly five seconds; scheduler-wide pause; positive late correlation; stale runtime stop.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/unit/scheduler.test.ts`
Expected: FAIL on missing scheduler.

- [ ] **Step 3: Implement pure advancement decisions**

Return explicit `claimedJob`, `persistedJob | null`, and `dispatchPromptMode` values. Cron recurrence chooses the first base occurrence strictly after one captured `claimTime`. Resume evaluates expiry before wakeup fallback. Keep every transition deterministic and side-effect free.

- [ ] **Step 4: Implement engine scan/queue/dispatch lifecycle**

Serialize every public method through one async operation chain. Scan once per second maximum, but schedule earlier due deadlines. Create barrier, claim, then call fire-and-forget dispatch. Keep barrier through the active run; clear only on exact settled correlation. Discard undispatched envelopes on leadership loss or stop.

- [ ] **Step 5: Verify and commit Task 6**

Run: `npm run typecheck && npm test -- tests/unit/scheduler.test.ts`
Expected: all engine tests pass using only fake time.

```bash
git add src/scheduler tests/helpers/fakes.ts tests/unit/scheduler.test.ts
git commit -m "feat: implement scheduler engine"
```

---

### Task 7: Self-Paced Controller and Maintenance Prompts

**Files:**
- Create: `src/loop/controller.ts`, `src/loop/maintenance.ts`
- Create: `tests/unit/dynamic-loop.test.ts`, `tests/unit/maintenance.test.ts`

**Interfaces:**
- Consumes: repository mutation API, scheduler rescan, project trust/canonical paths.
- Produces:

```ts
scheduleWakeup(input: ScheduleWakeupInput, activeRun: ActiveScheduledRun): Promise<WakeupResult>
resolveMaintenancePrompt(context: MaintenanceContext): Promise<string>
buildSelfPacedPrompt(prompt: string, jobId: string): string
```

- [ ] **Step 1: Write failing self-paced tests**

Prove delay range 60–3600 seconds; exactly one of delay/stop; tool usable only during the matching self-paced scheduled run; stop deletes; replacement switches to inline; claiming sets `awaiting_decision` and `iterationStartedAt`; first omission schedules exactly `iterationStartedAt + 1_200_000`; second omission deletes; unconfirmed remains awaiting while barrier-paused; expired wakeup deletes before fallback; overdue wakeup coalesces once.

- [ ] **Step 2: Write failing maintenance tests**

Prove trusted `.pi/loop.md` > global `<agentDir>/loop.md` > built-in prompt; files are re-read every dispatch; symlinks/non-regular files rejected; 25,000-byte cap; built-in text includes authorized unfinished work, PR/CI/reviews/conflicts, bounded cleanup, and no unrelated/irreversible action authorization.

- [ ] **Step 3: Run and verify red**

Run: `npm test -- tests/unit/dynamic-loop.test.ts tests/unit/maintenance.test.ts`
Expected: FAIL on missing loop modules.

- [ ] **Step 4: Implement controller and maintenance resolver**

Inject controller instructions only for the current model turn and name the exact `ScheduleWakeup` schema. Store no built-in/project prompt in maintenance jobs; resolve it immediately before envelope construction.

- [ ] **Step 5: Verify and commit Task 7**

Run: `npm run typecheck && npm test -- tests/unit/dynamic-loop.test.ts tests/unit/maintenance.test.ts`
Expected: both suites pass.

```bash
git add src/loop tests/unit/dynamic-loop.test.ts tests/unit/maintenance.test.ts
git commit -m "feat: add self-paced and maintenance loops"
```

---

### Task 8: Pi Extension Runtime, Tools, Commands, Rendering, and Skill

**Files:**
- Create: `src/pi/runtime.ts`, `src/pi/dispatch.ts`, `src/pi/tools.ts`, `src/pi/commands.ts`, `src/pi/render.ts`, `src/index.ts`
- Create: `skills/loop/SKILL.md`, `tests/integration/pi-contract.test.ts`

**Interfaces:**
- Consumes: all domain/repository/scheduler/controller modules and Pi extension APIs.
- Produces: default extension export registering exactly four tools and `/loop`.

- [ ] **Step 1: Write failing Pi contract tests with a fake `ExtensionAPI`**

Assert exact tool names/case; strict TypeBox input objects; result details; `CronCreate` defaults; `CronList` sorted/redacted output; `CronDelete`; `ScheduleWakeup`; tool errors thrown; command forms (`5m prompt`, prompt-only, interval-only, bare, status, list, cancel, repair); durable default/fallback warning; previous prompt extraction; literal slash-leading delivery; `session_start` resource creation; reload reconstruction; session-only loss; `session_tree` reference refresh only; idempotent `session_shutdown`; stale-context prevention; input/before-start/settled correlation; UI and non-UI cancel/repair behavior; footer status cleanup.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/integration/pi-contract.test.ts`
Expected: FAIL because extension entrypoint is missing.

- [ ] **Step 3: Implement tool definitions and renderers**

Use `Type.Object(..., { additionalProperties: false })` from `@earendil-works/pi-ai` and register these exact inputs:

```ts
CronCreate: { cron: string; prompt: string; recurring?: boolean; durable?: boolean }
CronList: {}
CronDelete: { id: string }
ScheduleWakeup: { delaySeconds?: number; prompt?: string; stop?: boolean }
```

`ScheduleWakeup` validation requires `stop: true` without a delay, or one integer `delaySeconds` from 60 through 3,600; `prompt` is only valid with a delay. Return text content plus typed details; never expose full prompts in default list/status/render output.

- [ ] **Step 4: Implement `/loop` parser and command handlers**

Classify the first token as a duration only when the full token matches duration grammar. Fixed forms create cron jobs and trigger immediate first iteration; self-paced forms create wakeups and trigger immediate first iteration; maintenance forms store `promptMode: "maintenance"`. Require `--yes` for non-UI repair and an ID for ambiguous non-UI cancel.

- [ ] **Step 5: Implement lifecycle runtime and dispatch correlation**

Create runtime only in `session_start`; capture canonical session/project/agent dir; bind exact envelope events; inject self-paced instructions in `before_agent_start`; update status; clear timers/queues/status/context idempotently in `session_shutdown`; do not rely on `sendUserMessage()` return value.

- [ ] **Step 6: Write the loop skill**

The skill must direct the model to use fixed loops for predictable cadence, `ScheduleWakeup` for self-paced work, maintenance mode for authorized ongoing work, and literal natural-language prompts rather than slash expansion. Include stop/reschedule examples and warn that jobs run only while the originating session is open in Pi.

- [ ] **Step 7: Verify and commit Task 8**

Run: `npm run format && npm run lint && npm run typecheck && npm test -- tests/integration/pi-contract.test.ts`
Expected: contract suite passes.

```bash
git add src/pi src/index.ts skills/loop/SKILL.md tests/integration/pi-contract.test.ts
git commit -m "feat: expose pi loop tools and commands"
```

---

### Task 9: Documentation, CI, Package Validation, and Local Installation Smoke

**Files:**
- Create: `README.md`, `CHANGELOG.md`, `.github/workflows/ci.yml`, `tests/integration/package-smoke.test.ts`
- Modify: `.gitignore`, `package.json` if smoke scripts need an explicit path

**Interfaces:**
- Consumes: complete package.
- Produces: installable Git package and reproducible validation commands.

- [ ] **Step 1: Write the failing package smoke test**

The test must run `npm pack --json`, inspect the tarball list for extension/skill/docs/license and absence of tests/state/secrets, install the tarball with Pi 0.83 and its peers into a temporary npm project, validate `package.json.pi` resource paths, and use Pi's real extension discovery/loader without a model call.

- [ ] **Step 2: Run and verify red**

Run: `npm test -- tests/integration/package-smoke.test.ts`
Expected: FAIL until package documentation/resources are complete.

- [ ] **Step 3: Write README and changelog**

Document pinned install `pi install git:github.com/jparr721/pi-loop@v0.1.0`, all tools/commands, interval normalization, wall-clock cron, jitter, expiry, durable location/schema warnings, plaintext sensitive prompts, `.gitignore` recommendation, `loop.md`, reload quarantine/status recovery, no-daemon behavior, literal slash input, Escape difference, source review, update/uninstall, and Node/Pi requirements.

- [ ] **Step 4: Add CI and ignore rules**

GitHub Actions checks out with npm cache, runs `npm ci`, `npm run check`, and `npm run pack:check` on Node 22.19.0 and 24. Ignore `node_modules/`, coverage, tarballs, editor files, and `.pi-subagents/`, but do not silently alter consuming projects' ignore files.

- [ ] **Step 5: Verify the complete local package**

Run:

```bash
npm ci
npm run check
npm run pack:check
npm test -- tests/integration/package-smoke.test.ts
```

Expected: every command exits 0, no live credentials/model calls occur, and the pack list contains only intended resources.

- [ ] **Step 6: Commit Task 9**

```bash
git add README.md CHANGELOG.md .github .gitignore package.json package-lock.json tests/integration/package-smoke.test.ts
git commit -m "docs: prepare pi-loop release package"
```

---

### Task 10: Independent Reviews and Specification Acceptance

**Files:**
- Modify: only files required by concrete review findings

**Interfaces:**
- Consumes: approved design spec and complete implementation.
- Produces: reviewed diff with no unresolved blocker/high/medium findings.

- [ ] **Step 1: Run a specification-compliance reviewer**

Ask an independent read-only reviewer to map every acceptance criterion and testing-strategy bullet in `docs/superpowers/specs/2026-08-03-pi-loop-design.md` to implementation/test evidence, with exact file/line references and severity.

- [ ] **Step 2: Run a code-quality/security reviewer in parallel**

Ask a second independent read-only reviewer to inspect filesystem fencing, symlink/PID handling, cross-process races, reload barriers, Pi lifecycle assumptions, schema bounds, prompt privacy, dependency/package safety, and missing tests.

- [ ] **Step 3: Fix findings test-first**

For every blocker/high/medium finding: add or tighten a failing regression test, run it red, implement the smallest correction, run it green, then rerun the directly affected suite. Record low findings as fixed or explicit residual risks.

- [ ] **Step 4: Rerun reviewers on the final diff**

Expected: both return no blocker/high/medium findings.

- [ ] **Step 5: Run fresh complete verification and commit fixes**

Run:

```bash
npm ci
npm run check
npm run pack:check
git diff --check
git status --short
```

Expected: commands exit 0; status contains only intentional review fixes before commit.

```bash
git add -A
git commit -m "fix: address pi-loop implementation review"
```

If no files changed, do not create an empty commit.

---

### Task 11: GitHub Release, Remote Smoke Test, and Safe Global Migration

**Files:**
- Modify: `CHANGELOG.md` only if release verification finds a documentation correction
- External: public `github.com/jparr721/pi-loop`, Git tag/release, Pi global config, timestamped legacy backup

**Interfaces:**
- Consumes: clean reviewed `main` and authenticated `gh`/Pi CLIs.
- Produces: public `v0.1.0`, verified pinned installation, and one active global loop implementation.

- [ ] **Step 1: Verify release preconditions**

Run:

```bash
npm ci
npm run check
npm run pack:check
git status --porcelain
gh auth status
gh repo view jparr721/pi-loop
```

Expected: tests/checks pass, worktree is clean, authenticated account is `jparr721`, and the repo is absent or points to this project.

- [ ] **Step 2: Create/push the public repository without changing reviewed history**

If absent: `gh repo create jparr721/pi-loop --public --source=. --remote=origin --push`.
If present and empty: set/verify `origin`, then `git push -u origin main`.
Verify: `gh repo view jparr721/pi-loop --json visibility,defaultBranchRef,url` reports `PUBLIC` and `main`.

- [ ] **Step 3: Tag and release v0.1.0**

```bash
git tag -a v0.1.0 -m "pi-loop v0.1.0"
git push origin v0.1.0
gh release create v0.1.0 --title "pi-loop v0.1.0" --notes-file CHANGELOG.md
```

Verify tag commit equals local `HEAD` and release is public.

- [ ] **Step 4: Run isolated remote Pi installation smoke**

Create a temporary `PI_CODING_AGENT_DIR`, install exactly `git:github.com/jparr721/pi-loop@v0.1.0`, and use Pi's non-interactive discovery/config surfaces to verify one `/loop`, the loop skill, and all four tool names. Do not reference the local checkout or global agent directory. Remove the temporary directory afterward.

- [ ] **Step 5: Install the pinned release globally**

Run: `pi install git:github.com/jparr721/pi-loop@v0.1.0`
Then inspect global settings/package state and start a clean non-interactive Pi session to verify discovery before touching legacy files.

- [ ] **Step 6: Back up the legacy implementation outside discovery paths**

After Step 5 succeeds, move both `~/.pi/agent/extensions/loop` and `~/.pi/agent/skills/loop` into one timestamped directory such as `~/.pi/backups/pi-loop-legacy-<UTC timestamp>/`. Preserve permissions and print the exact backup path. Do not delete it.

- [ ] **Step 7: Verify final global state**

Start a clean Pi process and verify exactly one `/loop`, one loop skill, and `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`. Run a temporary session-only create/list/delete smoke without a live model call, verify no project durable file remains, and report that already-open Pi sessions need `/reload`.

- [ ] **Step 8: Report release evidence and residual risks**

Include repository URL, commit, tag, release URL, isolated/global install commands, discovery output summary, backup path, test counts, and the documented crash/input/no-daemon/plaintext limitations.
