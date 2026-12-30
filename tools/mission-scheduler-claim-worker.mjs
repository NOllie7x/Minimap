import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { createRepository } from '../server/repository.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createMissionScheduler } from '../server/mission-scheduler.js';
import { createTrustedMissionRunContext } from '../server/mission-run-launcher.js';
import {
  completeSupportedStatuses, createFixtureRuntimeMatrix
} from './runtime-integration-fixture.mjs';

const {
  kind, file, projectId, missionId, runId = null,
  actor, idempotencyKey, now, identity,
  leaseTtlSeconds = 30
} = workerData;
const database = new DatabaseSync(file);
database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
const clock = () => new Date(now);
const runtimeMatrix = createFixtureRuntimeMatrix({
  identity,
  statuses: completeSupportedStatuses()
});
const repository = createRepository({ database, clock, runtimeMatrix });
const lifecycle = createMissionRunLifecycleService({
  repository,
  runtimeMatrix,
  clock
});

parentPort.postMessage({ type: 'ready', kind, actor });

parentPort.on('message', async message => {
  if (message?.type !== 'go') return;
  let result;
  try {
    if (kind === 'manual') {
      const trusted = createTrustedMissionRunContext({
        actor,
        projectId,
        missionId,
        role: 'worker',
        actions: ['claim-run']
      });
      result = {
        ok: true,
        claimed: await lifecycle.claimExecutionRun(trusted, {
          missionId,
          runId,
          ttlSeconds: leaseTtlSeconds,
          idempotencyKey
        })
      };
    } else if (kind === 'auto') {
      const scheduler = createMissionScheduler({
        repository,
        lifecycle,
        launcher: {
          async launch() {
            return {
              runState: 'blocked',
              dispatchStatus: 'exited',
              started: true
            };
          }
        },
        clock,
        actor,
        leaseTtlSeconds
      });
      const scan = await scheduler.scanOnce();
      await scheduler.waitForIdle();
      result = {
        ok: true,
        claimed: scan.claimed,
        waiting: scan.waiting
      };
    } else {
      throw Object.assign(new Error(`unknown worker kind ${kind}`), {
        code: 'INVALID_TEST_WORKER'
      });
    }
  } catch (error) {
    result = {
      ok: false,
      code: error?.code ?? 'WORKER_ERROR',
      message: error?.message ?? String(error),
      details: error?.details ?? {}
    };
  }
  try { database.close(); } catch { /* already closed */ }
  parentPort.postMessage({ type: 'result', result });
});
