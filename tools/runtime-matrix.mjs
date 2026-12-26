import { runtimeMatrix } from '../server/runtime-catalog.js';
import { capabilityNames } from '../server/runtime-capabilities.js';
import { probeCodex } from './probe-codex.mjs';

const args = process.argv.slice(2);
if (!args.length) {
  const rows = runtimeMatrix.list();
  rows.forEach((r, i) => console.log(`[${i + 1}] ${r.provider} / ${r.executorType} / ${r.runtime} / ${r.version} / ${r.platform ?? '跨平台'} / ${r.model ?? '通用'}`));
  const line = (name, values) => console.log([name.padEnd(26), ...values.map(value => value.padEnd(23))].join('  ').trimEnd());
  line('能力', rows.map((_, i) => `[${i + 1}]`));
  for (const name of capabilityNames) {
    line(name, rows.map(row => {
      const { status, reason } = row.features[name];
      return reason === 'verified' || reason === 'no_evidence' ? status : status + '/' + reason;
    }));
  }
  console.log('interface_only 仅验证接口，unverified 尚未实测。配置能力不代表工具已授权。');
} else if (args.length === 1 && args[0] === '--json') {
  console.log(JSON.stringify({ schemaVersion: 1, runtimes: runtimeMatrix.list() }, null, 2));
} else if (args.length === 2 && args[0] === '--probe-codex') {
  try {
    const result = probeCodex(args[1]);
    const { provider, executorType, runtime, version, platform } = result;
    const row = runtimeMatrix.resolve({ provider, executorType, runtime, version, platform });
    const differences = Object.values(row.features).flatMap(({ probe }) => {
      if (!probe) return [];
      const check = result.checks[probe.check];
      return check?.level === probe.level && check.outcome === 'observed' &&
        probe.status === 'supported' ? [] : [probe.check];
    });
    console.log(JSON.stringify({ ...result, catalogRevision: row.revision, differences }, null, 2));
    if (!row.revision || differences.length) process.exitCode = 1;
  } catch {
    console.error('Codex 离线探测失败。请检查可信可执行文件的绝对路径和版本。');
    process.exitCode = 1;
  }
} else {
  console.error('用法：npm run runtime:matrix -- [--json | --probe-codex <绝对路径>]');
  process.exitCode = 2;
}
