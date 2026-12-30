#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { initializeLarkCliForCommand } from '../hooks/post-install-shared.js';
import { LARK_CLI_ENTRY, resolveLarkCliState } from '../src/lib/lark-cli-state.js';

try {
  const state = resolveLarkCliState({ wrapper: true });
  initializeLarkCliForCommand(state);
  const result = spawnSync(process.execPath, [LARK_CLI_ENTRY, ...process.argv.slice(2)], {
    env: state.env, stdio: 'inherit',
  });
  if (result.error) throw new Error('Could not start the Feishu lark-cli.');
  process.exitCode = result.status ?? (128 + os.constants.signals[result.signal]);
} catch (error) {
  console.error(error.userMessage ?? 'Could not initialize Feishu lark-cli. Check Feishu setup and retry.');
  process.exitCode = 1;
}
