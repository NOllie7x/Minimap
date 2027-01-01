const suite = (id, name, script, timeoutMs = 300000, overrides = {}) =>
  Object.freeze({
    id,
    name,
    script,
    args: [],
    cwd: '.',
    timeoutMs,
    parallelizable: false,
    ...overrides
  });

// Single authoritative registration source. Original suites S01..S42 preserve
// the pre-§6.0 order, names, scripts and timeout locks.
export const registeredTests = Object.freeze([
  suite('S01', 'Web syntax', 'tools/web-syntax.mjs'),
  suite('S02', 'Persistence step 2', 'tools/persistence-step2-test.mjs'),
  suite('S03', 'Persistence step 3', 'tools/persistence-step3-test.mjs'),
  suite('S04', 'Persistence step 6 stage 1', 'tools/persistence-step6-test.mjs'),
  suite('S05', 'Persistence step 6 stage 2', 'tools/persistence-step6-fingerprint-test.mjs'),
  suite('S06', 'Persistence step 6 stage 3', 'tools/persistence-step6-request-id-test.mjs'),
  suite('S07', 'Persistence step 6 stage 4 repository concurrency', 'tools/persistence-concurrency-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S08', 'Persistence step 6 stage 4 Lease and Peer Ask HTTP', 'tools/lease-ask-concurrency-http-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S09', 'Persistence step 6.1 Lease generation', 'tools/lease-generation-test.mjs'),
  suite('S10', 'Worker lease generation', 'tools/worker-generation-test.mjs'),
  suite('S11', 'Migration 8', 'tools/migration-v8-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S12', 'Migration 9', 'tools/migration-v9-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S13', 'Migration 10', 'tools/migration-v10-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S14', 'API integration', 'tools/integration.mjs'),
  suite('S15', 'MCP integration', 'tools/mcp-integration.mjs'),
  suite('S16', 'Security integration', 'tools/security-integration.mjs'),
  suite('S17', 'OIDC integration', 'tools/oidc-integration.mjs'),
  suite('S18', 'Worker integration', 'tools/worker-integration.mjs'),
  suite('S19', 'Mission repository', 'tools/mission-repository-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S20', 'Execution repository', 'tools/execution-repository-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S21', 'Dispatch consistency', 'tools/dispatch-consistency-test.mjs'),
  suite('S22', 'Data layer acceptance', 'tools/data-layer-acceptance-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S23', 'Runtime capability matrix', 'tools/runtime-capabilities-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S24', 'Runtime Profile and Adapter', 'tools/runtime-adapter-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S25', 'Runtime Subagent boundary', 'tools/runtime-subagent-test.mjs', 300000, {
    parallelizable: true
  }),
  suite('S26', 'Runtime security and credentials', 'tools/runtime-security-test.mjs'),
  suite('S27', 'Runtime joint acceptance', 'tools/runtime-joint-acceptance-test.mjs'),
  suite('S28', 'Mission planning governance', 'tools/mission-governance-test.mjs'),
  suite('S29', 'Agent Run lifecycle', 'tools/run-lifecycle-test.mjs'),
  suite('S30', 'Agent Run recovery', 'tools/run-recovery-test.mjs'),
  suite('S31', 'Agent Run joint acceptance', 'tools/run-lifecycle-joint-test.mjs'),
  suite('S32', 'Worktree preflight', 'tools/worktree-preflight-test.mjs'),
  suite('S33', 'Worktree manager', 'tools/worktree-manager-test.mjs'),
  suite('S34', 'Worktree snapshot and cleanup', 'tools/worktree-snapshot-test.mjs'),
  suite('S35', 'Worktree integration', 'tools/worktree-integration-test.mjs'),
  suite('S36', 'Worktree joint acceptance', 'tools/worktree-joint-test.mjs', 900000),
  suite('S37', 'Worktree remediation', 'tools/worktree-remediation-test.mjs', 900000),
  suite('S38', 'Worktree second remediation', 'tools/worktree-second-remediation-test.mjs', 900000),
  suite('S39', 'Worktree third remediation', 'tools/worktree-third-remediation-test.mjs', 1200000),
  suite('S40', 'Worktree fourth remediation', 'tools/worktree-fourth-remediation-test.mjs', 1800000),
  suite('S41', 'Worktree fifth remediation', 'tools/worktree-fifth-remediation-test.mjs', 1800000),
  suite('S42', 'Worktree branch ownership', 'tools/worktree-branch-ownership-test.mjs', 900000),
  suite('S43', 'Test runner self-test', 'tools/test-runner-test.mjs'),
  suite('S44', 'Controllable clock', 'tools/test-clock-test.mjs'),
  suite('S45', 'Worktree fixture template isolation', 'tools/worktree-fixture-template-test.mjs'),
  suite('S46', 'Mission scheduler and Run Supervisor', 'tools/mission-scheduler-test.mjs', 900000),
  suite('S47', 'Mission layered budget', 'tools/mission-budget-test.mjs', 300000)
]);

export function cloneRegisteredTests(manifest = registeredTests) {
  return manifest.map(item => ({ ...item, args: [...(item.args || [])] }));
}
