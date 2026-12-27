# Changelog

All notable changes to Minimap are documented here.

## [Unreleased]

### Changed

- Added the Schema-v11 execution Run lifecycle service: approved-Plan/Task policy narrowing, immutable `run.execution_policy_bound` events, one-shot launch permits, waiting input, exit evidence, independent verification, bounded retry, cancellation states and terminal replay.
- Unified Adapter outcomes under one server-side classifier: `started/running/unknown` and incomplete/conflicting exit evidence remain `blocked/uncertain` with recovery decisions and no `executor.exited`, while confirmed crash/timeout/failure and explicit nonzero exits close through the existing failure policy. API `exitCode:null` remains supported and CLI exits require integer codes.
- Adapter settlement now respects explicit `stopConfirmed:false`/non-true stop evidence over superficial terminal names, requires server-side start confirmation before `exited` can settle, and applies the same classification to returned results and thrown adapter errors. `started` in responses is factual and never inferred from a missing `onStarted`.
- Reported usage is still persisted exactly once and checked against Run/Mission budgets, but budget overflow is attached as structured `budgetExceeded` evidence instead of overwriting an already-locked timeout/cancel/error first cause. Confirmed cancellation and terminal timeout retain their first cause while future starts still see the accumulated overrun.
- Built-in API timeout normalization now treats only an own strict-boolean `stopConfirmed:true` as confirmed stop evidence. Explicit `false`, `null`, `0`, `"true"` and other non-true values follow the existing unconfirmed timeout path (`unknown`, `RUN_TIMEOUT`, no exit event, recovery decision, slot retained) while preserving Session, normalized events and one usage fact.
- Nonzero executor exits now return the repository's real `failed/closed` settlement, exit code, `EXECUTOR_EXIT` failure taxonomy and failure policy instead of a fixed `blocked` response. Terminal/uncertain database write failures expose `stateRecorded:false` and the actual currently persisted state.
- Writable execution Runs now share one workspace-root rule across binding, Launcher preflight and verification: they cannot use the Mission root itself and cannot be redirected through a Junction/link to another directory. Launcher checks before credential access and Adapter `preflight`, then compares directory identity again before issuing `launchGranted`; read-only Mission-root runs remain valid.
- Independent Run verification now rebuilds the Mission/Worktree/Artifact ownership from the narrowed execution policy, rejects root or artifact Junction/redirection and non-regular replacements, streams bounded SHA-256/file-identity baselines, and rechecks every proposed pass after the verifier callback.
- Final verification transactions now compare a server-generated Run/Dispatch/exit/Artifact-set baseline before updating anything, so concurrent Artifact insertion or verification-state drift rolls back the entire receipt instead of recording partial success.
- Mission Run completion requests and executor exit code 0 now remain `blocked/exited` until a trusted verifier proves current-Attempt artifacts, workspace, exit and acceptance; production verifier wiring remains unavailable and fail-closed.
- Explicit Retry now creates a new Run ID and incremented Attempt only from `failed/closed`, revalidating current Plan/Profile/Policy, side effects, budget, backoff and Mission concurrency.
- Cancellation now records request, signal delivery and confirmed stop separately; `starting` cannot be written directly to `closed`, Worker cancellation is lease-owner scoped, and unconfirmed stop retains an uncertain slot.
- Pending Runs now require manager/admin cancellation; Worker cancellation of a claimed Run requires the current holder and `now < expiresAt`, while exact-expiry/late Worker cancellation is rejected for recovery. Legacy `cancelClaimedRun` applies the same owner/expiry fence.
- Startup and explicit recovery scans classify pending/unmanaged, queued, claimed, starting, running, waiting input, uncertain, awaiting verification and closed Runs without spawning; exact same-session identity is candidate-only.
- Artifact registration now consumes the Workstream-narrowed execution policy, requires `create_artifact` plus a contained `relative_path`, rejects `opaque_ref` bypasses, rechecks ownership in the repository transaction and emits an independent denial audit whose failure cannot turn denial into allow.
- Independent verification now binds required path artifacts to canonical `storageRef`/storage kind rather than display name, rejects ambiguous candidates, and requires unique consistent acceptance evidence with no contradictory failure reason.
- API Adapter cancellation/timeout locks the first cause; ignored/late transport completion without trusted stop evidence enters `blocked/uncertain` with `RUN_TIMEOUT`/`CANCEL_NOT_CONFIRMED`, while explicit terminal transport evidence can still close as failed.
- Windows CLI Adapter runs targets inside a non-breakaway Job Object, terminates the whole job and checks active-process count before confirming stop; root exit alone, process names, `taskkill` results and unbounded enumeration are not stop evidence.
- Windows process-tree tests keep random ownership-token/PID/CreationDate/command-line checks and add real Launcher→CLI→Job Object→SQLite coverage; read-only Git observation preserves dirty/untracked files and distinguishes branch, HEAD and base-commit drift.
- Mission and Mission Run trusted contexts now use module-private `WeakSet` object identity, so spreads, inherited copies, descriptor clones and Proxies cannot retain authority while changing role/action fields.
- Runtime error taxonomy now classifies lifecycle, input, retry, verification, recovery and persistence codes with stable categories, retryability, redaction and HTTP status.
- Added server-authoritative Mission commands and strict transition table over the existing Schema v11; no timestamp-based version lock or new migration is used.
- Mission planning, Plan validation and Plan Approval now use project-scoped `mission-v1-` idempotency receipts in `idempotency_keys`, with replay authorization and same-key/different-body conflict handling.
- Plan v2 validation now computes deterministic topology, parallel batches, path conflict analysis, Profile permission/Runtime checks, budget aggregation and evidence fingerprints on the server.
- Approving a Plan and generating 1–3 Mission Tasks, dependency edges, old-task invalidation, Mission state, events and receipt now commit in one `BEGIN IMMEDIATE` transaction without creating a Run or launch permit.
- Human Decision handling now covers all eight types, explicit options/risk/deadlines, trusted-clock expiry, mutual exclusion and high-risk timeout refusal, while Plan Approval and Run Recovery retain dedicated rules.
- Reopening planning or cancelling a Mission refuses when active/uncertain Runs or Task leases exist; completed/awaiting-review transitions fail closed until independent verification exists.
- Plan review provenance now requires a server-only exact Plan/version/hash/evidence/Decision binding; ordinary clarification or scope-conflict decisions cannot satisfy a required review, and explicit `allow_original`, `accept_findings` and `reject_plan` outcomes remain distinct.
- Completed Plan reviews are recovered before checking remaining Reviewers, so same/different-key and post-restart retries do not call Reviewers again, create duplicate Decisions or enter `blocked`.
- Blocking a Mission while awaiting Plan approval persists the exact Decision/Plan/version/hash/evidence binding; resume preserves only that still-valid approval, keeps other pending Decisions blocking, and expires/cancels stale approvals back to `planning` instead of leaving ghost wait state.
- Plan validation v2.1 uses segment-level wildcard language intersection for `*`, `?` and recursive `**`, includes Lead Planner drift in evidence, independently enforces Profile hard requirements, and keeps malformed Workstream arrays as stable domain validation errors.
- Plan validation v2.2 aligns path NFA matching with the runtime's UTF-16 code-unit regex semantics for BMP, extended CJK and emoji paths, and requires a non-empty descendant for recursive `/**` authorization without adding parent-file matches.
- Explicit Workstream Runtime requirements and tool implications are validated before merging; contradictions such as `mcp_tool` with `supports_mcp=unsupported` return `PLAN_RUNTIME_REQUIREMENT_CONFLICT` instead of last-writer overwrite.
- Lead Planner hard capability requirements now use the same trusted `reason === 'matched' && matches === true` check as Workers; unknown capability evidence keeps the draft invalid and cannot create an approval or Task.
- Agent Profile v2 adds explicit capability requirements, permission scopes, four budget ceilings, execution policy and immutable Run snapshots while preserving legacy profile readability.
- Added the trusted unified Mission Run launch gate for snapshot requirements, lease, workspace, budget, credential binding and Adapter enforcement; production adapters remain fail-closed.
- Adapter events are normalized, size-limited, redacted, required to carry stable IDs and validated for ownership/order/replay before persistence.
- Normal executor exit remains `blocked/exited` pending independent verification; post-permit start failure or lost execution enters recovery instead of being closed or retried automatically.
- Added default-off native Subagent governance with capability gates, maximum depth/concurrency/total, tool subset, parent-remaining budget reservation, cancellation cascade and aggregate-only observability fallback.
- Added Mission Run authorization to the real HTTP/MCP path with trusted actor, project/mission/run, worker, lease generation, phase, tool, path and idempotent audit checks.
- CLI child environments now use a minimal explicit allowlist, empty PATH and scratch Home/AppData; adapter factories no longer self-attest unsupported enforcement.
- Task, Lease and Peer Ask business mutations now register their idempotency record in the same UnitOfWork and commit or roll back as one transaction.
- Failed transaction registration or execution now restores in-memory state through one shared recovery path; Heartbeat keeps its existing non-idempotent renewal semantics.
- Request idempotency now uses a canonical SHA-256 fingerprint over HTTP method, normalized path, query parameters and JSON body; property order is normalized while array order remains significant.
- Reusing the same actor and idempotency key for a different request now returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- Idempotent replay still requires authentication, CSRF validation and current resource access authorization, but does not reapply Task version or state preconditions.
- Idempotency races use a transaction guard and database unique constraint as the final authority; failed transactions are rolled back before reading the committed record to replay or return `409 IDEMPOTENCY_KEY_CONFLICT`.
- Successful keyed no-op responses are recorded and replayed consistently.
- Heartbeat explicitly bypasses idempotent replay and keeps non-idempotent lease renewal semantics.
- `hydrateState()` failure now marks the service state unhealthy and blocks subsequent write requests with `503 STATE_RECOVERY_FAILED`.
- After `hydrateState()` failure, state-dependent read APIs and permission-filtered responses are also blocked; `/readyz` returns `503 STATE_RECOVERY_FAILED` while `/healthz` remains a liveness probe.
- Legacy idempotency records without `request_hash` now also verify current read access to the resources referenced by the saved response before replay.
- HTTP-triggered `lease_expired` events now use the triggering HTTP `request_id`; non-HTTP system events use independent `sys_` identifiers.
- Empty historical event `request_id` values use deterministic `legacy_<event_id>` hydration fallbacks without overwriting stored values or impersonating HTTP requests.
- Lease claim, renewal, release and expiry recovery now use field-level conditional Repository updates with database checks for version, state, owner, expiry and expected expiry.
- Task archive, restore, activity, transitions, dependency resolution and Peer Ask version bumps no longer rewrite unrelated Task fields from stale full-row snapshots.
- Peer Ask answers require `status = 'open'` at the database update and validate one affected row; concurrent answers return `409 ASK_ALREADY_ANSWERED` without Task/event side effects.
- Deterministic multi-process Repository tests now cover independent SQLite connections, Lease lifecycle races, Peer Ask answers, idempotency unique constraints, `busy_timeout` and cross-connection rollback.
- HTTP concurrency regression tests cover single-instance claim/release/reclaim behavior, stale Lease operations and duplicate Peer Ask answers.
- Lease claim/reclaim now atomically increment a non-negative safe-integer `lease_generation`; Heartbeat, Release, expiry recovery, ordinary Task updates, archive and restore never reset it.
- Heartbeat now uses generation instead of Task version as its primary lease-fence condition, while explicit client `expected_version` remains enforced.
- Same-generation Heartbeats use database monotonic expiry so late shorter TTL requests cannot shorten an already renewed Lease.
- Claim, `/leases/mine` and Heartbeat responses expose `lease.lease_generation`; Heartbeat and Release accept optional `expected_lease_generation`; general Task responses keep the field hidden.
- Worker Runner stores the immutable generation from claim or adoption, sends it on Heartbeat/Release, verifies idempotent Claim replay against current `/leases/mine`, and stops the Executor, heartbeat, failure writeback and release attempts after `LEASE_NOT_HELD` or `LEASE_EXPIRED`.
- Worker CLI adds optional `--lease-generation` flags for Heartbeat and Release while keeping existing invocations compatible.
- Added an independent hydration benchmark command (`npm run benchmark:hydrate`) with deterministic temporary databases, active-GC memory observation, repeated hydration and service startup measurements.
- Exported the production `buildStateFromDatabase()` path for benchmarking while keeping normal server startup behavior unchanged unless `MINIMAP_PROFILE_HYDRATE=1` is set.
- Recorded hydration baseline results for 100x10, 1,000x10, 5,000x10 and 1,000x100 Task/Event scales in `docs/hydrate-benchmark-report.md` and `docs/hydrate-benchmark-results.json`.
- SQLite migration 8 validates historical `lease_generation` values before committing, and adds INSERT/UPDATE triggers that require `typeof(NEW.lease_generation) = 'integer'` without rebuilding `tasks`.
- Restore drill now verifies foreign-key integrity, Migration 8 triggers, Lease generation summaries and row-level SHA-256 digests for all six business tables.
- Added `npm run verify:persistence` for an isolated Schema v8 backup, restore and recovery drill.

### Added

- `server/windows-job-runner.js` compiled Windows Job Object helper and in-repository review regressions for trusted-context forgery, cancellation fences, artifact policy/verification, API timeout races, Job Object stop evidence, lost handles and startup-confirmation failures. The external directed audit moved from 5/17 at `3a4f99d` to 17/17 at remediation self-test.
- `server/run-lifecycle-policy.js`, `mission-run-lifecycle-service.js`, `mission-run-recovery.js`, `git-workspace-observer.js` and the ownership-token Windows process-tree utility.
- `server/run-verification-evidence.js` for strict verification-root/Artifact ownership, streaming file identity/digest baselines and post-verifier rechecks; `run-lifecycle-joint-test` now includes F W01～W09 outcome cases and G W09～W13 workspace/artifact cases.
- Shared `inspectRunWorkspaceRoot()`/`sameRunWorkspaceRoot()` checks now serve bind, preflight and independent verification. `run-lifecycle-joint-test` adds H settlement/usage/persistence matrix and I shared/rebound/preflight-swap/read-only cases.
- `run-lifecycle-joint-test` adds built-in API timeout stop-evidence cases for timer-before/after parity, malformed non-boolean values, usage overrun, session/event retention and SQLite restart replay; the suite now emits 19 behavior lines.
- Mission Run HTTP create/command/status/recovery routes with role checks, allowlisted commands, idempotent receipts and no arbitrary PID/state/verification input.
- `run:lifecycle:test`, `run:recovery:test` and `run:joint:test`; local fault injection covers enqueue, state/event/artifact/Decision/receipt/COMMIT rollback, independent-connection races, real local Node process restart, HTTP/legacy isolation and dirty Git retention. `npm test` now registers 31 suites.
- Second independent-review remediation preserved the 31-suite test registry: external V01～V17 remains 17/17, external W01～W15 moved from 6/15 to 15/15, and `npm.cmd run run:joint:test` now emits 16 behavior lines including F/G regressions.
- Third independent-review remediation kept 31/31 suites: external V 17/17 and W 15/15 remained green, X01～X13 moved from 7/13 to 13/13, and `run:joint:test` now emits 18 lines including H/I regressions.
- Fourth independent-review API timeout remediation moved Y01～Y09 from 5/9 to 9/9 while keeping V 17/17, W 15/15, X 13/13, 31/31 suites and v11 persistence unchanged.
- ADR-0006 and `docs/run-lifecycle-recovery-report.md` with L01–L12, H01–H08 and J01–J10 implementation evidence and real-runtime limitations.
- Mission governance HTTP endpoints for Mission create/read and allowlisted commands; successful commands reload the legacy in-memory Task read model from SQLite.
- Structured Plan v2 validator and deterministic Planner/Reviewer substitute orchestration with at most two Reviewers and one persisted Planner revision.
- Mission Task/ticket allocation and dependency materialization with original `source_plan_id` and `workstream_key`, plus legacy Task API/Lease isolation.
- Mission planning governance test covering normal/minimal paths, malformed Plans, version replacement, stale evidence, all Decision types, independent-connection races, commit/task/dependency/event/receipt rollback, HTTP authorization and restart.
- ADR-0005 and `docs/mission-planning-governance-report.md`; full test entry is now 28 suites.
- Windows current-user DPAPI credential envelope behind opaque `keychain:` references, scoped to project/provider/executor/model/profile/role/permission digest/worker/mission.
- Strict path containment checks for traversal, Windows Junction/reparse, UNC, drive changes, case and changed-path scenarios, plus server-registered command and independent high-risk operation authorization.
- MCP tools `minimap_run_context`, `minimap_run_event` and `minimap_run_artifact`; existing 9 tools remain compatible for 12 total.
- Runtime adapter, Subagent, security/credential and joint acceptance regression suites; full `npm test` is now 28 suites.
- Codex CLI `0.180.0` win32 reviewed catalog row while preserving the historical `0.180.0-alpha.5.1` row and fingerprint.
- ADR-0004 and `docs/runtime-adapter-subagent-security-report.md` with 36-item acceptance evidence, residual real-runtime experiments and backend review notes.
- SQLite migration 6 adds nullable `request_hash` and `request_id` columns to `idempotency_keys`.
- SQLite migration 7 adds `tasks.lease_generation`, initializes unleased history to 0 and retained active/expired-unrecovered history to 1 without changing legacy Lease state.
- Request fingerprint, permission-aware replay, migration 6, legacy idempotency compatibility and UnitOfWork rollback responsibility test coverage.
- Full `request_id` trace coverage across Task create/activity/transition, Lease claim/release/expire, `GET /leases/mine`, Peer Ask create/answer, idempotent replay and historical restart stability.
- Independent-process concurrency coverage and Repository field-level update coverage.
- Lease generation lifecycle, migration 7 compatibility, monotonic Heartbeat, idempotent Claim replay, Worker lease-loss and old/new client compatibility coverage.
- Hydration timing, stage breakdown, heap/RSS observation, startup separation and SQLite constraint behavior baseline.
- Migration 8 valid/invalid history, direct SQL INSERT/UPDATE type guard, v8 backup/restore and final architecture audit evidence.

### Known compatibility limits

- Clients that omit `expected_lease_generation` remain accepted but do not receive complete same-owner cross-generation Lease protection.
- Lease generation covers Lease control operations only. Agent-originated activity, transition and peer-ask business writes remain protected by project permission and Task version until future Agent Run execution identity is designed.
- The service remains single-instance; multiple server processes sharing one SQLite database are still unsupported.
- SQLite `INTEGER` affinity may coerce integer-looking text to an integer before Migration 8 trigger validation; HTTP API input validation remains strict and rejects string values before SQL.
- Historical idempotency records without `request_hash` cannot validate original request content.
- The exact process-exit window after COMMIT but before HTTP response delivery remains outside reliable automated coverage.
- Hydration benchmark results are environment-dependent and do not constitute universal absolute performance guarantees.

## [0.2.0] - 2026-12-14

### Added

- Read and write MCP tools with optimistic task version checks and idempotency.
- Persistent task leases, heartbeats, workspace binding, recovery and Worker CLI.
- Supervised automatic Worker execution with timeout and failure writeback.
- Trusted-gateway HMAC identity with timestamp and nonce replay protection.
- OIDC Bearer JWT/JWKS validation and browser Authorization Code + PKCE login.
- Signed browser sessions, logout, rate limiting, Origin checks and security headers.
- Personal Windows startup, scheduled backup and non-destructive restore drill.
- Safe project and task archive/restore with maintenance UI and archived-data filtering.
- Cross-platform GitHub Actions CI and unified `npm test` command.

### Changed

- Project branding, runtime files, environment variables and documentation are fully Minimap-based.
- SQLite schema migration 4 adds lease and workspace metadata.

## [0.1.0] - 2026-12-13

### Added

- Initial local SQLite task board, HTTP API, CLI and Web interface.
- Projects, tasks, transitions, activities, requests, reports and context packs.
