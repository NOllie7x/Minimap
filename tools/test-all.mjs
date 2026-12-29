#!/usr/bin/env node
import { registeredTests } from './test-registry.mjs';
import { runTestManifestCli } from './test-runner.mjs';
import { collectTestEnvironment } from './test-environment.mjs';

process.exitCode = await runTestManifestCli({
  registry: registeredTests,
  runnerEnvironment: collectTestEnvironment({
    cwd: process.cwd(),
    registry: registeredTests
  })
});
