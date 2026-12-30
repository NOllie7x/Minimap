function supervisorError(message, code = 'RUN_SUPERVISOR_CONFIGURATION_INVALID') {
  return Object.assign(new Error(message), { status: 500, code });
}

function positiveDelay(value, field, { allowZero = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)
      || value > 3600000) {
    throw supervisorError(`${field} 超出允许范围`);
  }
  return value;
}

function issue(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'RUN_SUPERVISOR_ERROR',
    status: Number.isSafeInteger(error?.status) ? error.status : 500,
    message: typeof error?.message === 'string' ? error.message : String(error)
  };
}

export function evaluateRunSchedulerActivation({
  requested = false, adapters = [], verifier = null
} = {}) {
  const blockers = [];
  if (requested !== true) blockers.push('disabled_by_server_config');
  if (!Array.isArray(adapters) || adapters.length === 0) {
    blockers.push('reviewed_adapter_unavailable');
  }
  if (verifier === null || verifier === undefined) {
    blockers.push('independent_verifier_unavailable');
  }
  return {
    allowed: blockers.length === 0,
    blockers
  };
}

export function createRunSupervisor({
  scheduler,
  worktreeManager = null,
  integrationManager = null,
  runRecoveryService = null,
  scanIntervalMs = 1000,
  heartbeatIntervalMs = 5000,
  timers = {}
}) {
  if (!scheduler
      || typeof scheduler.scanOnce !== 'function'
      || typeof scheduler.maintainLeases !== 'function'
      || typeof scheduler.waitForIdle !== 'function') {
    throw supervisorError('RunSupervisor 需要受信 Scheduler');
  }
  positiveDelay(scanIntervalMs, 'scanIntervalMs');
  positiveDelay(heartbeatIntervalMs, 'heartbeatIntervalMs', { allowZero: true });
  const setTimer = timers.setTimeout ?? setTimeout;
  const clearTimer = timers.clearTimeout ?? clearTimeout;
  const setRepeating = timers.setInterval ?? setInterval;
  const clearRepeating = timers.clearInterval ?? clearInterval;

  let running = false;
  let cyclePromise = null;
  let scanTimer = null;
  let heartbeatTimer = null;
  let heartbeatPromise = null;
  let wakeRequested = false;
  let startupRecovery = null;
  let startupRecoveryPromise = null;
  let lastCycle = null;
  let lastHeartbeat = null;
  let lastError = null;

  async function recoverOnStartup() {
    if (startupRecovery) return startupRecovery;
    if (startupRecoveryPromise) return startupRecoveryPromise;
    startupRecoveryPromise = (async () => {
      const worktree = worktreeManager
        ? await worktreeManager.recoverOnStartup()
        : null;
      const integration = integrationManager
        ? await integrationManager.recoverOnStartup()
        : null;
      const run = runRecoveryService
        ? await runRecoveryService.recoverOnStartup()
        : null;
      startupRecovery = {
        order: ['worktree', 'integration', 'run'],
        worktree,
        integration,
        run,
        startedProcesses: 0
      };
      return startupRecovery;
    })();
    try {
      return await startupRecoveryPromise;
    } finally {
      startupRecoveryPromise = null;
    }
  }

  async function runOnce({ recover = true } = {}) {
    if (cyclePromise) return cyclePromise;
    cyclePromise = (async () => {
      lastError = null;
      try {
        // Recovery is always complete before the first scheduling cycle.
        // The option is retained for call-site compatibility but cannot bypass
        // the startup barrier.
        const recovery = startupRecovery
          ? readyRecovery()
          : await recoverOnStartup();
        const leaseMaintenance = scheduler.maintainLeases();
        const scan = await scheduler.scanOnce();
        lastCycle = {
          recovery,
          leaseMaintenance,
          scan
        };
        return lastCycle;
      } catch (error) {
        lastError = issue(error);
        throw error;
      }
    })();
    try {
      return await cyclePromise;
    } finally {
      cyclePromise = null;
    }
  }

  function readyRecovery() {
    return startupRecovery ? {
      ...startupRecovery,
      reused: true
    } : null;
  }

  function heartbeatOnce({ requireRunning = false } = {}) {
    if (heartbeatPromise) return heartbeatPromise;
    heartbeatPromise = Promise.resolve()
      .then(() => {
        if (requireRunning && !running) {
          return { renewed: [], lost: [] };
        }
        return scheduler.maintainLeases();
      })
      .then(value => {
        lastHeartbeat = value;
        return value;
      })
      .catch(error => {
        lastError = issue(error);
        return null;
      })
      .finally(() => {
        heartbeatPromise = null;
      });
    return heartbeatPromise;
  }

  function clearScanTimer() {
    if (scanTimer !== null) {
      clearTimer(scanTimer);
      scanTimer = null;
    }
  }

  function scheduleScan(delay) {
    if (!running) return;
    clearScanTimer();
    scanTimer = setTimer(() => {
      scanTimer = null;
      void tick();
    }, delay);
    scanTimer?.unref?.();
  }

  function scheduleAfterCurrentCycle(current) {
    current.then(
      () => {
        if (running && scanTimer === null) scheduleScan(0);
      },
      () => {
        if (running && scanTimer === null) scheduleScan(0);
      }
    );
  }

  async function tick() {
    if (!running) return null;
    if (cyclePromise) {
      wakeRequested = true;
      scheduleAfterCurrentCycle(cyclePromise);
      return null;
    }
    try {
      return await runOnce({ recover: true });
    } catch {
      return null;
    } finally {
      if (running) {
        if (wakeRequested) {
          wakeRequested = false;
          scheduleScan(0);
        } else {
          scheduleScan(scanIntervalMs);
        }
      }
    }
  }

  function wake() {
    if (!running) return false;
    wakeRequested = true;
    if (cyclePromise) {
      scheduleAfterCurrentCycle(cyclePromise);
    } else {
      wakeRequested = false;
      scheduleScan(0);
    }
    return true;
  }

  function start() {
    if (running) return status();
    scheduler.resumeDispatch?.();
    running = true;
    wakeRequested = false;
    scheduleScan(0);
    if (heartbeatIntervalMs > 0) {
      heartbeatTimer = setRepeating(() => {
        if (running) void heartbeatOnce({ requireRunning: true });
      }, heartbeatIntervalMs);
      heartbeatTimer?.unref?.();
    }
    return status();
  }

  function stop() {
    scheduler.pauseDispatch?.();
    running = false;
    wakeRequested = false;
    clearScanTimer();
    if (heartbeatTimer !== null) {
      clearRepeating(heartbeatTimer);
      heartbeatTimer = null;
    }
    return {
      ...status(),
      stopped: true,
      processStopConfirmed: false,
      note: '停止循环不会推定在途进程或远端会话已经停止'
    };
  }

  async function drain() {
    const launches = [];
    for (;;) {
      const recovery = startupRecoveryPromise;
      if (recovery) await recovery.catch(() => null);
      const cycle = cyclePromise;
      if (cycle) await cycle.catch(() => null);
      const heartbeat = heartbeatPromise;
      if (heartbeat) await heartbeat;
      const idle = await scheduler.waitForIdle();
      launches.push(...idle);
      const remaining = scheduler.status();
      if (!cyclePromise && !heartbeatPromise
          && remaining.inFlight.length === 0
          && (remaining.scanInFlight ?? 0) === 0) {
        break;
      }
    }
    return {
      launches,
      inFlight: scheduler.status().inFlight.length,
      scanInFlight: scheduler.status().scanInFlight ?? null,
      recoveryInFlight: startupRecoveryPromise !== null,
      heartbeatInFlight: heartbeatPromise !== null,
      running,
      dispatchAllowed: scheduler.status().dispatchAllowed ?? null,
      scanScheduled: scanTimer !== null,
      heartbeatScheduled: heartbeatTimer !== null
    };
  }

  function status() {
    return {
      running,
      started: startupRecovery !== null,
      scanScheduled: scanTimer !== null,
      heartbeatScheduled: heartbeatTimer !== null,
      scanIntervalMs,
      heartbeatIntervalMs,
      cycleInFlight: cyclePromise !== null,
      recoveryInFlight: startupRecoveryPromise !== null,
      scanInFlight: scheduler.status().scanInFlight ?? null,
      heartbeatInFlight: heartbeatPromise !== null,
      inFlight: scheduler.status().inFlight,
      ownedLeases: scheduler.status().ownedLeases,
      dispatchAllowed: scheduler.status().dispatchAllowed ?? null,
      lastError
    };
  }

  return Object.freeze({
    recoverOnStartup,
    runOnce,
    wake,
    start,
    stop,
    drain,
    heartbeatOnce,
    status,
    get lastCycle() { return lastCycle; }
  });
}
