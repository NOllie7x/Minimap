import { spawnSync } from 'node:child_process';

const tests = [
  ['Web syntax', 'tools/web-syntax.mjs'],
  ['Persistence step 2', 'tools/persistence-step2-test.mjs'],
  ['Persistence step 3', 'tools/persistence-step3-test.mjs'],
  ['Persistence step 6 stage 1', 'tools/persistence-step6-test.mjs'],
  ['Persistence step 6 stage 2', 'tools/persistence-step6-fingerprint-test.mjs'],
  ['Persistence step 6 stage 3', 'tools/persistence-step6-request-id-test.mjs'],
  ['Persistence step 6 stage 4 repository concurrency', 'tools/persistence-concurrency-test.mjs'],
  ['Persistence step 6 stage 4 Lease and Peer Ask HTTP', 'tools/lease-ask-concurrency-http-test.mjs'],
  ['Persistence step 6.1 Lease generation', 'tools/lease-generation-test.mjs'],
  ['Worker lease generation', 'tools/worker-generation-test.mjs'],
  ['Migration 8', 'tools/migration-v8-test.mjs'],
  ['Migration 9', 'tools/migration-v9-test.mjs'],
  ['Migration 10', 'tools/migration-v10-test.mjs'],
  ['API integration', 'tools/integration.mjs'],
  ['MCP integration', 'tools/mcp-integration.mjs'],
  ['Security integration', 'tools/security-integration.mjs'],
  ['OIDC integration', 'tools/oidc-integration.mjs'],
  ['Worker integration', 'tools/worker-integration.mjs'],
  ['Mission repository', 'tools/mission-repository-test.mjs'],
  ['Execution repository', 'tools/execution-repository-test.mjs'],
  ['Dispatch consistency', 'tools/dispatch-consistency-test.mjs'],
  ['Data layer acceptance', 'tools/data-layer-acceptance-test.mjs'],
  ['Runtime capability matrix', 'tools/runtime-capabilities-test.mjs'],
  ['Runtime Profile and Adapter', 'tools/runtime-adapter-test.mjs'],
  ['Runtime Subagent boundary', 'tools/runtime-subagent-test.mjs'],
  ['Runtime security and credentials', 'tools/runtime-security-test.mjs'],
  ['Runtime joint acceptance', 'tools/runtime-joint-acceptance-test.mjs'],
  ['Mission planning governance', 'tools/mission-governance-test.mjs'],
  ['Agent Run lifecycle', 'tools/run-lifecycle-test.mjs'],
  ['Agent Run recovery', 'tools/run-recovery-test.mjs'],
  ['Agent Run joint acceptance', 'tools/run-lifecycle-joint-test.mjs'],
  ['Worktree preflight', 'tools/worktree-preflight-test.mjs'],
  ['Worktree manager', 'tools/worktree-manager-test.mjs'],
  ['Worktree snapshot and cleanup', 'tools/worktree-snapshot-test.mjs'],
  ['Worktree integration', 'tools/worktree-integration-test.mjs'],
  ['Worktree joint acceptance', 'tools/worktree-joint-test.mjs', 900000],
  ['Worktree remediation', 'tools/worktree-remediation-test.mjs', 900000],
  ['Worktree second remediation', 'tools/worktree-second-remediation-test.mjs', 900000],
  ['Worktree third remediation', 'tools/worktree-third-remediation-test.mjs', 1200000],
  ['Worktree fourth remediation', 'tools/worktree-fourth-remediation-test.mjs', 1800000],
  ['Worktree fifth remediation', 'tools/worktree-fifth-remediation-test.mjs', 1800000],
  ['Worktree branch ownership', 'tools/worktree-branch-ownership-test.mjs', 900000]
];

for (const [name, script, timeout = 300000] of tests) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(process.execPath, [script], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
    timeout
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
    break;
  }
}
