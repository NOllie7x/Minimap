import { appendFileSync } from 'node:fs';

function enabledByEnvironment() {
  return process.env.MINIMAP_TEST_METRICS === '1';
}

function metricFileFromEnvironment() {
  const value = process.env.MINIMAP_TEST_METRICS_FILE;
  return typeof value === 'string' && value.trim() ? value : null;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function gitOperation(args) {
  if (!Array.isArray(args) || args.length === 0) return 'unknown';
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === '-c' || item === '-C') {
      index += 1;
      continue;
    }
    if (!item.startsWith('-')) return item;
    if (item.startsWith('--')) return item;
  }
  return args[0];
}

function unionDurationMs(samples) {
  if (!samples.length) return 0;
  const sorted = samples
    .map(item => [item.start_ns, item.end_ns])
    .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
  let total = 0n;
  let start = sorted[0][0];
  let end = sorted[0][1];
  for (let index = 1; index < sorted.length; index += 1) {
    const [nextStart, nextEnd] = sorted[index];
    if (nextStart <= end) {
      if (nextEnd > end) end = nextEnd;
    } else {
      total += end - start;
      start = nextStart;
      end = nextEnd;
    }
  }
  total += end - start;
  return Number(total) / 1e6;
}

function summarize(samples, counters) {
  const categories = {};
  for (const sample of samples) {
    const category = categories[sample.category]
      ||= { calls: 0, sum_ms: 0, union_ms: 0, max_ms: 0, operations: {} };
    category.calls += 1;
    category.sum_ms += sample.duration_ms;
    category.max_ms = Math.max(category.max_ms, sample.duration_ms);
    const operation = category.operations[sample.operation]
      ||= { calls: 0, sum_ms: 0, max_ms: 0 };
    operation.calls += 1;
    operation.sum_ms += sample.duration_ms;
    operation.max_ms = Math.max(operation.max_ms, sample.duration_ms);
  }
  for (const [categoryName, category] of Object.entries(categories)) {
    category.union_ms = unionDurationMs(samples.filter(
      sample => sample.category === categoryName
    ));
    category.sum_ms = round(category.sum_ms);
    category.union_ms = round(category.union_ms);
    category.max_ms = round(category.max_ms);
    for (const operation of Object.values(category.operations)) {
      operation.sum_ms = round(operation.sum_ms);
      operation.max_ms = round(operation.max_ms);
    }
  }
  return {
    categories,
    all_intervals: {
      calls: samples.length,
      sum_ms: round(samples.reduce((sum, item) => sum + item.duration_ms, 0)),
      union_ms: round(unionDurationMs(samples)),
      note: 'union_ms merges overlapping intervals; sum_ms is retained only as a per-call total'
    },
    counters
  };
}

export function createFixtureMetrics({
  label = 'fixture',
  enabled = enabledByEnvironment(),
  file = metricFileFromEnvironment(),
  autoEmit = false
} = {}) {
  const base = process.hrtime.bigint();
  const samples = [];
  const counters = {};
  let emitted = false;

  function record(category, operation, startNs, endNs, metadata = null) {
    if (!enabled) return;
    const sample = {
      category,
      operation,
      duration_ms: round(Number(endNs - startNs) / 1e6),
      start_ns: startNs - base,
      end_ns: endNs - base
    };
    if (metadata !== null) sample.metadata = metadata;
    samples.push(sample);
  }

  const metrics = {
    enabled,
    label,
    measureSync(category, operation, task, metadata = null) {
      if (!enabled) return task();
      const start = process.hrtime.bigint();
      try {
        return task();
      } finally {
        record(category, operation, start, process.hrtime.bigint(), metadata);
      }
    },
    async measureAsync(category, operation, task, metadata = null) {
      if (!enabled) return await task();
      const start = process.hrtime.bigint();
      try {
        return await task();
      } finally {
        record(category, operation, start, process.hrtime.bigint(), metadata);
      }
    },
    count(category, operation, amount = 1) {
      if (!enabled) return;
      const key = `${category}:${operation}`;
      counters[key] = (counters[key] || 0) + amount;
    },
    recordElapsed(category, operation, durationMs, metadata = null) {
      if (!enabled || !Number.isFinite(durationMs)) return;
      const end = process.hrtime.bigint();
      const start = end - BigInt(Math.max(0, Math.round(durationMs * 1e6)));
      record(category, operation, start, end, metadata);
    },
    wrapGitRuntime(runtime, category = 'manager_git') {
      if (!enabled || !runtime) return runtime;
      return {
        available: runtime.available,
        executable: runtime.executable,
        run(args, options) {
          return metrics.measureAsync(
            category,
            gitOperation(args),
            () => runtime.run(args, options)
          );
        }
      };
    },
    snapshot(extra = {}) {
      return {
        schema_version: 1,
        emitted_at: new Date().toISOString(),
        pid: process.pid,
        label,
        enabled,
        ...summarize(samples, counters),
        ...extra
      };
    },
    emit(extra = {}) {
      if (!enabled || !file || emitted) return metrics.snapshot(extra);
      emitted = true;
      const snapshot = metrics.snapshot(extra);
      try {
        appendFileSync(file, `${JSON.stringify(snapshot)}\n`, 'utf8');
      } catch (error) {
        console.error(`[fixture-metrics] write failed: ${error.message}`);
      }
      return snapshot;
    }
  };

  if (enabled && autoEmit && file) {
    process.once('beforeExit', () => metrics.emit());
  }
  return metrics;
}
