# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-11

### Fixed

- Extension load no longer crashes with `ENOENT: ... realpath '<agentDir>/sessions/<cwd>'` on a brand-new session: Pi names the session file before it creates the session directory, so the session path is now canonicalized from the nearest existing ancestor instead of requiring the parent directory to exist.

## [0.1.0] - 2026-08-03

### Added

- Fixed local-time cron scheduling with strict five-field validation, deterministic jitter, bounded expiry, one-shot and recurring jobs, and interval normalization for `/loop`.
- Self-paced loops with exactly-once `ScheduleWakeup` decisions, optional replacement prompts, non-executable wakeup reasons, stop decisions, and a bounded omission fallback.
- Authorized maintenance loops with live trusted-project, global, or built-in `loop.md` prompt resolution and hardened file handling.
- Durable version-1 project storage with session binding, trust checks, atomic updates, backups, locks, corruption diagnostics, and explicit repair.
- Per-session process leases and dispatch barriers with exact lifecycle correlation, quarantine of ambiguous delivery, and evidence-based reload recovery.
- Pi tools `CronCreate`, `CronList`, `CronDelete`, and `ScheduleWakeup`; the `/loop` command; compact redacted rendering; footer status; and a bundled loop skill.
- Release documentation, Node 22.19/24 CI, package allowlist/install/Pi extension-load smoke coverage, and local validation scripts.

[Unreleased]: https://github.com/jparr721/pi-loop/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/jparr721/pi-loop/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jparr721/pi-loop/releases/tag/v0.1.0
