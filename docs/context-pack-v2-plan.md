# Context-pack API and schema enhancement plan

## Goal

Make a task context pack useful for a person or coding agent taking over work
after a context switch. The pack should be structured, bounded, attributable to
source records, and safe to evolve. It should preserve the current v1 response
for the existing CLI, web UI, and smoke test.

## Current contract and constraints

The current endpoint is `GET /api/v1/tasks/{ticket}/context-pack`. It returns a
flat `context` object with `schema_version: 1`, task fields, one derived
`blocker`, open peer asks, the latest eight activities, and a Chinese
`resume_summary` string. The data comes from `tasks`, `task_events`, and
`peer_asks`. `tasks.blocked_by` can represent only one dependency, and steps,
goals, attachments, and worker runs are not persisted yet.

The enhancement must therefore:

- keep v1 as the default response until clients migrate.
- avoid storing a generated pack as a second source of truth.
- preserve project visibility checks and the existing 404 behavior for hidden
  tasks.
- bound all collections and expose when content was omitted.
- carry source IDs and timestamps so a consumer can distinguish current state
  from historical evidence;
- use the existing `request_id`, optimistic task `version`, and JSON error
  envelope conventions.

## API proposal

### Opt-in v2 endpoint

```http
GET /api/v1/tasks/{ticket}/context-pack?version=2
```

The route and wrapper remain the same. A missing `version` continues to return
v1. An unknown version returns `400 UNSUPPORTED_CONTEXT_VERSION` with the
supported versions in `error.details`.

Supported query parameters for v2 are:

| Parameter | Default | Range | Meaning |
| --- | ---: | ---: | --- |
| `version` | `1` | `1`, `2` | Response schema version |
| `activity_limit` | `8` | `0..50` | Recent activity entries |
| `request_limit` | `20` | `0..50` | Open and recently answered requests |
| `dependency_depth` | `1` | `0..3` | Number of dependency hops to expand |
| `include` | all supported | comma-separated | `activity`, `requests`, `dependencies`, `steps`, `goals`, `evidence` |

Invalid values return `400 INVALID_CONTEXT_OPTIONS`. The server applies the
limits after permission filtering and reports truncation in `coverage`, so a
consumer never has to infer whether an empty collection means “none” or
“excluded”.

The v2 response keeps the current outer envelope:

```json
{
  "context": { "schema_version": 2, "...": "..." },
  "request_id": "req_..."
}
```

The response should also emit a weak `ETag` based on ticket and task version.
`If-None-Match` may return `304` when the task version and selected options are
unchanged. This is an optimization and is not required for correctness.

### V2 response shape

The machine-readable shape is in [`context-pack-v2.schema.json`](./context-pack-v2.schema.json).
The important sections are:

- `meta` identifies the ticket, project, generation time, task version, and
  server API version.
- `task` contains the current task snapshot. It is the authoritative current
  state, including `current_step`, `state`, `dri`, and `updated_at`.
- `resume` contains the handoff view. `next_step`, `last_checkpoint`, and
  `last_handoff` are structured records with source event IDs. `summary` is a
  presentation string. `resume_summary` remains as a compatibility alias in
  v2 and can be removed only in a future major version.
- `blockers` is an array. It can represent multiple task dependencies and
  external waits. Each item includes its kind, status, source, and resolved
  state when available.
- `requests` separates `open` requests from `recent_answered` requests. The
  ask ID, recipient, author, timestamps, options, and answer are retained.
- `activity` contains bounded recent events and named pointers to the latest
  checkpoint and handoff. Each event carries the event ID, action, actor,
  timestamps, state transition, note, links, and request ID.
- `related` exposes tasks that this task depends on and tasks blocked by it.
- `steps`, `goals`, and `evidence` are arrays. They start empty until their
  storage migrations land, which keeps the v2 contract stable while the
  repository catches up with the target domain model.
- `coverage` records included sections, applied limits, omitted counts, and
  unsupported sections. This is required for bounded packs.
- `extensions` is reserved for additive, namespaced fields. Clients must
  ignore unknown extension keys.

### Example v2 payload

```json
{
  "context": {
    "schema_version": 2,
    "meta": {
      "ticket": "OPS-7",
      "project": { "prefix": "OPS", "title": "Operations" },
      "generated_at": "2026-12-12T04:00:00.000Z",
      "task_version": 8,
      "task_updated_at": "2026-12-12T03:58:21.000Z"
    },
    "task": {
      "id": "task_abc",
      "ticket": "OPS-7",
      "record_kind": "work",
      "title": "Verify monthly export",
      "brief": "Compare fixed sample latency and row counts.",
      "state": "in_progress",
      "priority": "high",
      "dri": "agent-a",
      "due_at": null,
      "current_step": "Record baseline latency and row count",
      "created_at": "2026-12-11T09:00:00.000Z",
      "updated_at": "2026-12-12T03:58:21.000Z"
    },
    "resume": {
      "next_step": {
        "text": "Record baseline latency and row count",
        "source": "task.current_step"
      },
      "last_checkpoint": {
        "event_id": "evt_1",
        "action": "checkpoint",
        "at": "2026-12-12T03:55:00.000Z",
        "actor": "agent-a",
        "note": "Sample fixed at 10k rows",
        "request_id": "req_checkpoint"
      },
      "last_handoff": null,
      "summary": "OPS-7 · Verify monthly export\nNext step: Record baseline latency and row count",
      "resume_summary": "OPS-7 · Verify monthly export\nNext step: Record baseline latency and row count"
    },
    "blockers": [],
    "requests": { "open": [], "recent_answered": [] },
    "activity": {
      "recent": [],
      "last_checkpoint": "evt_1",
      "last_handoff": null
    },
    "related": { "depends_on": [], "blocking": [] },
    "steps": [],
    "goals": [],
    "evidence": [],
    "coverage": {
      "included": ["activity", "requests", "dependencies"],
      "limits": { "activity": 8, "requests": 20, "dependency_depth": 1 },
      "omitted": { "activity": 0, "requests": 0, "dependencies": 0 },
      "unsupported": ["steps", "goals", "evidence"]
    },
    "extensions": {}
  },
  "request_id": "req_xyz"
}
```

## Persistence changes

Do not add a `context_packs` table. A pack is a read model assembled from the
current task snapshot and related records. Add the following tables in a
versioned SQLite migration when the corresponding features are implemented.

### `task_steps`

```sql
CREATE TABLE task_steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_progress', 'done', 'skipped')),
  started_at TEXT,
  completed_at TEXT,
  completed_by TEXT,
  result TEXT,
  UNIQUE(task_id, position)
);
```

### `task_goals`

```sql
CREATE TABLE task_goals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  metric TEXT NOT NULL,
  target_value TEXT NOT NULL,
  target_at TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'met', 'missed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

### `task_dependencies`

```sql
CREATE TABLE task_dependencies (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
  condition TEXT NOT NULL DEFAULT 'done',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE(task_id, blocked_by_task_id)
);
```

Migration rules for `task_dependencies` are important.

1. For every non-null `tasks.blocked_by`, resolve the ticket to a task ID.
2. Reject and report an orphan, self-dependency, or cycle instead of silently
   creating a bad row.
3. Backfill `resolved_at` for dependencies whose blocker is already `done` or
   `closed`.
4. Keep `tasks.blocked_by` readable during one release as a compatibility
   column. The writer should update both representations in one transaction.
5. Remove the compatibility column only after v2 is the default and a backup
   has been verified.

The existing `task_events.context_json` remains the event extension point. V2
should read `waiting_on`, `details`, `links`, `next_step`, and `new_dri` from
that object until dedicated columns are warranted.

## Implementation sequence

1. Add the JSON Schema and v2 serializer beside the existing `contextPack`
   function. Keep the serializer pure by passing it a bounded read model.
2. Add query-option parsing and validation. Apply project visibility before
   loading related records. Keep the current v1 route behavior unchanged.
3. Add golden tests for v1 and v2, including empty sections, limits,
   truncation, external waits, task blockers, answered asks, and malformed
   options.
4. Add the three storage migrations with backfill diagnostics and transaction
   rollback. Extend `schema.sql` to match the final migrated schema.
5. Populate `steps`, `goals`, and `evidence` as their write APIs arrive. Until
   then, return empty arrays and mark those sections `unsupported`.
6. Update `tools/tasks.mjs` with `brief --version 2` and `--activity-limit`,
   while keeping the existing default output. Update the web UI to request v2
   and render structured blockers, requests, and checkpoints.
7. Add a capability entry such as `context_pack_versions: [1, 2]` to
   `/api/v1/context`. After all clients migrate, introduce `/api/v2` with v2 as
   the default and publish a v1 removal date.

## Acceptance criteria

- Existing `node tools/smoke.mjs` passes without changing its v1 assertion.
- A v2 request returns a payload that validates against the checked-in JSON
  Schema.
- The same task version and selected options produce the same pack content,
  aside from `generated_at` and request metadata.
- A pack never includes data from a private project the caller cannot read.
- Activity, request, and dependency limits are enforced and represented in
  `coverage.omitted`.
- Dependency migration reports every invalid legacy value and leaves the
  database unchanged if the migration fails.
- CLI and web consumers can use `resume.next_step` without parsing the summary
  string.
- v1 remains available until the capability response and release notes show
  that all supported clients use v2.

## Decisions requiring confirmation before implementation

- Whether v2 should eventually become the default on `/api/v1` or only under a
  new `/api/v2` prefix.
- Whether the service needs locale-specific summaries or only a stable English
  machine-readable shape with a Chinese presentation string.
- Whether evidence should be links in event context or a first-class
  attachment store. The current repository explicitly does not implement
  attachments.
