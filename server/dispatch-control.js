export const DEFAULT_LAUNCH_TIMEOUT_SECONDS = 60;

const PHASES = new Set(['pre-permit', 'post-permit', 'executing']);

export function createDispatchControl({
  deadlineAt,
  phase = 'pre-permit',
  label = 'dispatch'
}) {
  if (!Number.isFinite(deadlineAt) || !PHASES.has(phase)) {
    throw new Error('dispatch control 配置无效');
  }
  let active = true;
  let reason = null;
  let currentPhase = phase;
  const listeners = new Set();

  function revoke(nextReason = 'SCHEDULER_DISPATCH_STOPPED') {
    if (!active) return false;
    active = false;
    reason = nextReason;
    for (const listener of [...listeners]) listener(reason);
    listeners.clear();
    return true;
  }

  return {
    label,
    deadlineAt,
    get active() {
      return active;
    },
    get reason() {
      return reason;
    },
    get phase() {
      return currentPhase;
    },
    setPhase(nextPhase) {
      if (!active || !PHASES.has(nextPhase)) return false;
      currentPhase = nextPhase;
      return true;
    },
    subscribe(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('dispatch control listener 必须是函数');
      }
      if (!active) {
        listener(reason);
        return () => {};
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revoke
  };
}
