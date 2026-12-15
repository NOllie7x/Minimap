// Entity-level incremental persistence for the existing data model.
//
// Design contract:
// - SQLite is the durable source of truth; the in-memory `state` object is the
//   runtime read model.
// - Every business mutation registers explicit INSERT / UPDATE / DELETE
//   operations in a UnitOfWork and commits them in a single BEGIN IMMEDIATE
//   transaction. No INSERT OR REPLACE and no full-table rewrite.
// - The in-memory mutation and UnitOfWork.run() must happen synchronously (no
//   await between them), so the single-threaded server never exposes an
//   uncommitted state to another request. On failure the caller reloads the
//   in-memory state from the database.

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(value, label) {
  const identifier = String(value);
  if (!IDENTIFIER.test(identifier)) {
    throw new Error(`Invalid SQL identifier for ${label}: ${identifier}`);
  }
  return identifier;
}

export class UnitOfWork {
  #db;
  #ops = [];
  #guards = [];
  #finished = false;
  #inTransaction = false;

  constructor(db) {
    this.#db = db;
  }

  get pendingCount() {
    return this.#ops.length;
  }

  guard(handler) {
    if (this.#finished) throw new Error('UnitOfWork has already been executed');
    if (typeof handler !== 'function') throw new TypeError('UnitOfWork guard must be a function');
    this.#guards.push(handler);
    return this;
  }

  add(sql, values = [], options = {}) {
    if (this.#finished) throw new Error('UnitOfWork has already been executed');
    this.#ops.push({ sql, values, ...options });
    return this;
  }

  insert(table, columns, values) {
    const safeTable = assertIdentifier(table, 'table');
    const safeColumns = columns.map((column) => assertIdentifier(column, 'column'));
    const placeholders = safeColumns.map(() => '?').join(', ');
    return this.add(
      `INSERT INTO ${safeTable} (${safeColumns.join(', ')}) VALUES (${placeholders})`,
      values
    );
  }

  update(table, assignments, where, values) {
    const safeTable = assertIdentifier(table, 'table');
    const safeAssignments = assignments.map((column) => `${assertIdentifier(column, 'column')} = ?`);
    return this.add(
      `UPDATE ${safeTable} SET ${safeAssignments.join(', ')} WHERE ${where}`,
      values
    );
  }

  delete(table, where, values) {
    const safeTable = assertIdentifier(table, 'table');
    return this.add(`DELETE FROM ${safeTable} WHERE ${where}`, values);
  }

  run() {
    if (this.#finished) throw new Error('UnitOfWork has already been executed');
    this.#finished = true;
    this.#db.exec('BEGIN IMMEDIATE');
    this.#inTransaction = true;
    try {
      for (const guard of this.#guards) {
        const result = guard(this.#db);
        if (result !== undefined && result !== null) {
          this.#inTransaction = false;
          this.#db.exec('ROLLBACK');
          return { committed: false, value: result };
        }
      }
      for (const op of this.#ops) {
        const result = this.#db.prepare(op.sql).run(...op.values);
        if (op.assertChanges !== undefined && result.changes !== op.assertChanges) {
          throw op.assertError
            ? op.assertError()
            : new Error(`expected ${op.assertChanges} row change(s), got ${result.changes}`);
        }
      }
      this.#db.exec('COMMIT');
      this.#inTransaction = false;
      return { committed: true };
    } catch (error) {
      if (this.#inTransaction) {
        this.#inTransaction = false;
        try {
          this.#db.exec('ROLLBACK');
        } catch {
          // Preserve the original error.
        }
      }
      throw error;
    }
  }
}

function nullable(value) {
  return value === undefined ? null : value;
}

function leaseConflictError(ticket, message = '当前主体未持有有效租约') {
  return Object.assign(new Error(message), {
    status: 409,
    code: 'LEASE_NOT_HELD',
    details: { ticket }
  });
}

const MAX_LEASE_GENERATION = Number.MAX_SAFE_INTEGER;

function leaseGenerationValue(value) {
  const generation = value === undefined || value === null ? 0 : value;
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw Object.assign(new Error('lease_generation 必须是非负安全整数'), {
      status: 400,
      code: 'INVALID_LEASE'
    });
  }
  return generation;
}

export function createRepository({ database }) {
  // Entity write methods added incrementally. Each method receives a
  // UnitOfWork so a single request can group all of its writes into one
  // transaction. SQL is hardcoded per entity; identifiers never come from
  // request input.
  return {
    begin() {
      return new UnitOfWork(database);
    },

    insertProject(uow, project) {
      return uow.add(
        'INSERT INTO projects (id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [project.id, project.prefix, project.title, project.visibility, project.owner, project.created_at, nullable(project.archived_at)]
      );
    },

    updateProject(uow, project) {
      return uow.add(
        'UPDATE projects SET title = ?, visibility = ?, owner = ?, archived_at = ? WHERE id = ?',
        [project.title, project.visibility, project.owner, nullable(project.archived_at), project.id]
      );
    },

    insertMembership(uow, member) {
      return uow.add(
        'INSERT INTO memberships (id, project_id, subject_id, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [member.id, member.project_id, member.subject_id, member.role, member.status || 'active', member.created_at]
      );
    },

    updateMembership(uow, member) {
      return uow.add(
        'UPDATE memberships SET role = ?, status = ? WHERE id = ?',
        [member.role, member.status || 'active', member.id]
      );
    },

    deleteMembership(uow, memberId) {
      return uow.add('DELETE FROM memberships WHERE id = ?', [memberId]);
    },

    insertIdempotency(uow, actor, key, record) {
      return uow.add(
        'INSERT INTO idempotency_keys (key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          `${actor}:${key}`,
          actor,
          record.status,
          JSON.stringify(record.body),
          record.created_at,
          nullable(record.request_hash),
          nullable(record.request_id)
        ]
      );
    },

    findIdempotency(actor, key) {
      const row = database.prepare(
        'SELECT status, body_json, created_at, request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
      ).get(actor, `${actor}:${key}`);
      if (!row) return null;
      return {
        status: row.status,
        body: JSON.parse(row.body_json),
        created_at: row.created_at,
        request_hash: row.request_hash ?? null,
        request_id: row.request_id ?? null
      };
    },

    insertTask(uow, task) {
      return uow.add(
        'INSERT INTO tasks (id, project_id, project_prefix, project_number, record_kind, title, brief, dri, priority, due_at, current_step, state, version, created_at, updated_at, blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, archived_at, lease_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          task.id, task.project_id, task.project_prefix, task.project_number, task.record_kind,
          task.title, task.brief, task.dri, task.priority, nullable(task.due_at),
          task.current_step, task.state, task.version, task.created_at, task.updated_at,
          nullable(task.blocked_by), nullable(task.lease_owner), nullable(task.lease_expires_at),
          nullable(task.lease_heartbeat_at), nullable(task.workspace), nullable(task.branch),
          nullable(task.archived_at), leaseGenerationValue(task.lease_generation)
        ]
      );
    },

    updateTask(uow, task, expectedVersion) {
      // Explicit full-row replacement remains available for versioned callers
      // and tests. Server write paths use field-specific conditional updates so
      // a stale snapshot cannot overwrite non-versioned Heartbeat fields.
      return uow.add(
        'UPDATE tasks SET project_id = ?, project_prefix = ?, project_number = ?, record_kind = ?, title = ?, brief = ?, dri = ?, priority = ?, due_at = ?, current_step = ?, state = ?, version = ?, created_at = ?, updated_at = ?, blocked_by = ?, lease_owner = ?, lease_expires_at = ?, lease_heartbeat_at = ?, workspace = ?, branch = ?, archived_at = ? WHERE id = ? AND version = ?',
        [
          task.project_id, task.project_prefix, task.project_number, task.record_kind,
          task.title, task.brief, task.dri, task.priority, nullable(task.due_at),
          task.current_step, task.state, task.version, task.created_at, task.updated_at,
          nullable(task.blocked_by), nullable(task.lease_owner), nullable(task.lease_expires_at),
          nullable(task.lease_heartbeat_at), nullable(task.workspace), nullable(task.branch),
          nullable(task.archived_at), task.id, expectedVersion
        ],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), { status: 409, code: 'TASK_VERSION_CONFLICT', details: { ticket: task.ticket } })
        }
      );
    },

    archiveTask(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET archived_at = ?, version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND version = ?',
        [nullable(task.archived_at), task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    restoreTask(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    updateTaskActivity(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET current_step = ?, dri = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        [task.current_step, task.dri, task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    updateTaskTransition(uow, task, expectedVersion, clearLeaseFields = false) {
      const leaseAssignments = clearLeaseFields
        ? ', lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL'
        : '';
      return uow.add(
        `UPDATE tasks SET state = ?, current_step = ?, dri = ?, blocked_by = ?, version = version + 1, updated_at = ?${leaseAssignments} WHERE id = ? AND version = ?`,
        [task.state, task.current_step, task.dri, nullable(task.blocked_by), task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    resolveDependentTask(uow, task, expectedVersion) {
      return uow.add(
        "UPDATE tasks SET state = 'ready', blocked_by = NULL, version = version + 1, updated_at = ? WHERE id = ? AND version = ?",
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    bumpTaskVersion(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    claimLease(uow, task, expectedVersion, expectedGeneration) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'in_progress', version = version + 1, updated_at = ?, lease_owner = ?, lease_expires_at = ?, lease_heartbeat_at = ?, workspace = ?, branch = ?, lease_generation = lease_generation + 1 WHERE id = ? AND version = ? AND state = 'ready' AND archived_at IS NULL AND lease_generation = ? AND lease_generation < ?",
        [
          task.updated_at,
          task.lease_owner,
          task.lease_expires_at,
          task.lease_heartbeat_at,
          nullable(task.workspace),
          nullable(task.branch),
          task.id,
          expectedVersion,
          generation,
          MAX_LEASE_GENERATION
        ],
        {
          assertChanges: 1,
          assertError: () => generation >= MAX_LEASE_GENERATION
            ? leaseConflictError(task.ticket, '租约代际已达安全整数上限')
            : Object.assign(new Error('Task version conflict'), {
              status: 409,
              code: 'TASK_VERSION_CONFLICT',
              details: { ticket: task.ticket }
            })
        }
      );
    },

    renewLease(uow, task, expectedGeneration, nowIso, expectedVersion = null) {
      const generation = leaseGenerationValue(expectedGeneration);
      const hasExpectedVersion = expectedVersion !== null && expectedVersion !== undefined;
      const sql = `UPDATE tasks SET
        lease_expires_at = CASE WHEN julianday(lease_expires_at) < julianday(?) THEN ? ELSE lease_expires_at END,
        lease_heartbeat_at = ?
        WHERE id = ? AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ?
          AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)${hasExpectedVersion ? ' AND version = ?' : ''}`;
      const values = [
        task.lease_expires_at,
        task.lease_expires_at,
        task.lease_heartbeat_at,
        task.id,
        task.lease_owner,
        generation,
        nowIso
      ];
      if (hasExpectedVersion) values.push(Number(expectedVersion));
      return uow.add(
        sql,
        values,
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket)
        }
      );
    },

    releaseLease(uow, task, expectedVersion, expectedOwner, expectedGeneration) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'ready', version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND version = ? AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ?",
        [task.updated_at, task.id, expectedVersion, expectedOwner, generation],
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket)
        }
      );
    },

    recoverLease(uow, task, expectedVersion, expectedOwner, expectedGeneration, expectedExpiresAt, recoveryNow) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'ready', version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND version = ? AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ? AND lease_expires_at = ? AND julianday(lease_expires_at) <= julianday(?)",
        [task.updated_at, task.id, expectedVersion, expectedOwner, generation, expectedExpiresAt, recoveryNow],
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket, '租约状态已变化，无法过期恢复')
        }
      );
    },

    findTaskLease(taskId) {
      const row = database.prepare(
        'SELECT lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, lease_generation FROM tasks WHERE id = ?'
      ).get(taskId);
      if (!row) return null;
      return {
        ...row,
        lease_generation: leaseGenerationValue(row.lease_generation)
      };
    },

    insertTaskEvent(uow, event) {
      return uow.add(
        'INSERT INTO task_events (id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          event.id, event.task_id, event.action, event.actor, event.at,
          nullable(event.from_state), nullable(event.to_state), event.note || '',
          JSON.stringify(event.context || {}), event.request_id
        ]
      );
    },

    insertAsk(uow, ask) {
      return uow.add(
        'INSERT INTO peer_asks (id, task_id, request_type, recipient_id, question, options_json, answer_json, status, created_by, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          ask.id, ask.task_id, ask.request_type, ask.recipient_id, ask.question,
          JSON.stringify(ask.options || []), ask.answer ? JSON.stringify(ask.answer) : null,
          ask.status, ask.created_by, ask.created_at, nullable(ask.answered_at)
        ]
      );
    },

    updateAsk(uow, ask, expectedStatus = 'open') {
      return uow.add(
        'UPDATE peer_asks SET answer_json = ?, status = ?, answered_at = ? WHERE id = ? AND status = ?',
        [ask.answer ? JSON.stringify(ask.answer) : null, ask.status, nullable(ask.answered_at), ask.id, expectedStatus],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('请求已经处理'), {
            status: 409,
            code: 'ASK_ALREADY_ANSWERED',
            details: { ask_id: ask.id }
          })
        }
      );
    }
  };
}
