import { createHash } from 'node:crypto';

export const TEST_EVIDENCE_SCHEMA_VERSION = 1;

function digestValue(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function evidenceError(code, message) {
  return Object.assign(new Error(message), { code });
}

function reportProblems(report) {
  const problems = [];
  if (!report || report.schema_version !== 1) {
    problems.push('REPORT_SCHEMA');
  }
  if (!report?.reconciliation?.complete_registry_run) {
    problems.push('NOT_COMPLETE_REGISTRY_RUN');
  }
  if (!report?.reconciliation?.fully_successful) {
    problems.push('NOT_FULLY_SUCCESSFUL');
  }
  if (report?.exit_code !== 0) {
    problems.push('NONZERO_EXIT');
  }
  if (report?.counts?.skipped !== 0) problems.push('SKIPPED_SUITE');
  if (report?.counts?.failed !== 0) problems.push('FAILED_SUITE');
  if (report?.counts?.not_run !== 0) problems.push('NOT_RUN_SUITE');
  if (!Array.isArray(report?.runs)
      || report.runs.length !== report.registry_count
      || report.runs.some(item => item.status !== 'passed')) {
    problems.push('RUN_RESULTS_NOT_ALL_PASSED');
  }
  if (report?.reconciliation?.errors?.length) {
    problems.push('RECONCILIATION_ERRORS');
  }
  if (!report?.commit || !report?.registry_sha256 || !report?.environment) {
    problems.push('ENVIRONMENT_MISSING');
  }
  if (report?.environment?.git?.collection_error) {
    problems.push('ENVIRONMENT_COLLECTION_ERROR');
  }
  return [...new Set(problems)];
}

function sourceFingerprint(record) {
  return digestValue({
    commit: record.commit,
    git: record.diff_summary
  });
}

function executionFingerprint(record) {
  return digestValue({
    registry_sha256: record.registry_sha256,
    environment: record.environment,
    mode: record.execution.mode,
    jobs_requested: record.execution.jobs_requested,
    selected_ids: record.execution.selected_ids
  });
}

export function createEvidenceRecord(report, {
  executedBy,
  command = null,
  reason = null,
  referenceScope = 'full regression',
  createdAt = new Date().toISOString()
} = {}) {
  const problems = reportProblems(report);
  if (problems.length) {
    throw evidenceError(
      'EVIDENCE_REPORT_NOT_REUSABLE',
      `report is not a complete successful regression: ${problems.join(', ')}`
    );
  }
  const record = {
    schema_version: TEST_EVIDENCE_SCHEMA_VERSION,
    record_type: 'minimap_test_evidence',
    created_at: createdAt,
    executed_by: executedBy || null,
    commit: report.commit,
    diff_summary: {
      ...report.environment.git
    },
    environment: {
      runtime: { ...report.environment.runtime },
      config_sha256: report.environment.config_sha256,
      environment_sha256: report.environment_sha256
    },
    registry_sha256: report.registry_sha256,
    registry_count: report.registry_count,
    execution: {
      mode: report.mode,
      jobs_requested: report.jobs_requested,
      concurrency_peak: report.concurrency_peak,
      command,
      argv: report.argv,
      started_at: report.started_at,
      ended_at: report.ended_at,
      wall_time_ms: report.wall_time_ms,
      sum_suite_duration_ms: report.sum_suite_duration_ms,
      exit_code: report.exit_code,
      selected_ids: report.scope.selected_ids
    },
    counts: { ...report.counts },
    reconciliation: {
      complete_registry_run: true,
      fully_successful: true,
      errors: []
    },
    logs: { ...report.logs },
    report_path: report.report_path,
    reference_scope: referenceScope,
    reuse_reason: reason,
    reusable_as_full_regression: true
  };
  record.source_fingerprint = sourceFingerprint(record);
  record.execution_fingerprint = executionFingerprint(record);
  return record;
}

function mismatch(reasons, code, expected, actual) {
  if (expected !== actual) reasons.push({ code, expected, actual });
}

export function evaluateReuse(record, current) {
  const reasons = [];
  if (!record?.reusable_as_full_regression
      || !record?.reconciliation?.complete_registry_run
      || !record?.reconciliation?.fully_successful
      || record.counts?.failed !== 0
      || record.counts?.skipped !== 0
      || record.counts?.not_run !== 0) {
    reasons.push({ code: 'INCOMPLETE_RECORD' });
    return { reusable: false, reasons };
  }
  mismatch(reasons, 'COMMIT_CHANGED', record.commit, current.commit);
  mismatch(
    reasons,
    'GIT_STATUS_CHANGED',
    record.diff_summary.status_sha256,
    current.git?.status_sha256
  );
  mismatch(
    reasons,
    'TRACKED_DIFF_CHANGED',
    record.diff_summary.tracked_diff_sha256,
    current.git?.tracked_diff_sha256
  );
  mismatch(
    reasons,
    'UNTRACKED_CODE_CHANGED',
    record.diff_summary.untracked_code_sha256,
    current.git?.untracked_code_sha256
  );
  mismatch(
    reasons,
    'REGISTRY_CHANGED',
    record.registry_sha256,
    current.registry_sha256
  );
  mismatch(
    reasons,
    'CONFIG_CHANGED',
    record.environment.config_sha256,
    current.config_sha256
  );
  mismatch(
    reasons,
    'NODE_CHANGED',
    record.environment.runtime.node,
    current.runtime?.node
  );
  mismatch(
    reasons,
    'NPM_CHANGED',
    record.environment.runtime.npm,
    current.runtime?.npm
  );
  mismatch(
    reasons,
    'PLATFORM_CHANGED',
    record.environment.runtime.platform,
    current.runtime?.platform
  );
  mismatch(
    reasons,
    'OS_RELEASE_CHANGED',
    record.environment.runtime.release,
    current.runtime?.release
  );
  mismatch(
    reasons,
    'ARCH_CHANGED',
    record.environment.runtime.arch,
    current.runtime?.arch
  );
  mismatch(
    reasons,
    'CPU_CHANGED',
    record.environment.runtime.cpu_model,
    current.runtime?.cpu_model
  );
  mismatch(
    reasons,
    'CPU_COUNT_CHANGED',
    record.environment.runtime.cpu_count,
    current.runtime?.cpu_count
  );
  mismatch(
    reasons,
    'MEMORY_CHANGED',
    record.environment.runtime.total_memory_bytes,
    current.runtime?.total_memory_bytes
  );
  mismatch(
    reasons,
    'GIT_VERSION_CHANGED',
    record.diff_summary.version,
    current.git?.version
  );
  if (current.environment_sha256 && record.environment.environment_sha256) {
    mismatch(
      reasons,
      'ENVIRONMENT_CHANGED',
      record.environment.environment_sha256,
      current.environment_sha256
    );
  }
  if (current.execution) {
    mismatch(
      reasons,
      'EXECUTION_MODE_CHANGED',
      record.execution.mode,
      current.execution.mode
    );
    mismatch(
      reasons,
      'JOBS_CHANGED',
      record.execution.jobs_requested,
      current.execution.jobs_requested
    );
    mismatch(
      reasons,
      'SELECTION_CHANGED',
      JSON.stringify(record.execution.selected_ids),
      JSON.stringify(current.execution.selected_ids)
    );
  }
  return { reusable: reasons.length === 0, reasons };
}
