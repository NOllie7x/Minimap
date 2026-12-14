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
  #finished = false;

  constructor(db) {
    this.#db = db;
  }

  get pendingCount() {
    return this.#ops.length;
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
    try {
      for (const op of this.#ops) {
        const result = this.#db.prepare(op.sql).run(...op.values);
        if (op.assertChanges !== undefined && result.changes !== op.assertChanges) {
          throw op.assertError
            ? op.assertError()
            : new Error(`expected ${op.assertChanges} row change(s), got ${result.changes}`);
        }
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }
}

function nullable(value) {
  return value === undefined ? null : value;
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
        'INSERT INTO idempotency_keys (key, actor, status, body_json, created_at) VALUES (?, ?, ?, ?, ?)',
        [`${actor}:${key}`, actor, record.status, JSON.stringify(record.body), record.created_at]
      );
    },

    insertTask(uow, task) {
      return uow.add(
        'INSERT INTO tasks (id, project_id, project_prefix, project_number, record_kind, title, brief, dri, priority, due_at, current_step, state, version, created_at, updated_at, blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          task.id, task.project_id, task.project_prefix, task.project_number, task.record_kind,
          task.title, task.brief, task.dri, task.priority, nullable(task.due_at),
          task.current_step, task.state, task.version, task.created_at, task.updated_at,
          nullable(task.blocked_by), nullable(task.lease_owner), nullable(task.lease_expires_at),
          nullable(task.lease_heartbeat_at), nullable(task.workspace), nullable(task.branch),
          nullable(task.archived_at)
        ]
      );
    },

    updateTask(uow, task, expectedVersion) {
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

    updateAsk(uow, ask) {
      return uow.add(
        'UPDATE peer_asks SET answer_json = ?, status = ?, answered_at = ? WHERE id = ?',
        [ask.answer ? JSON.stringify(ask.answer) : null, ask.status, nullable(ask.answered_at), ask.id]
      );
    }
  };
}
