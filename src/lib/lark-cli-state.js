import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LARK_CLI_ENTRY = fileURLToPath(new URL('../../node_modules/@larksuite/cli/scripts/run.js', import.meta.url));
export const PROFILE_NAME = 'feishu';
export const INITIALIZED_MARKER = '.initialized';

export function isLarkCliStateInitialized(directory) {
  return Boolean(fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    && fs.lstatSync(path.join(directory, INITIALIZED_MARKER), { throwIfNoEntry: false })?.isFile());
}

export function getLarkCliConfigPath(env = process.env) {
  const base = env.LARKSUITE_CLI_CONFIG_DIR || path.join(env.HOME || '', '.lark-cli');
  return path.join(base, 'config.json');
}

/** Linux's lark-cli 1.0.81 file keychain ignores XDG_DATA_HOME. */
export function getLarkCliKeychainDir(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return null;
  const override = env.LARKSUITE_CLI_DATA_DIR;
  // eslint-disable-next-line no-control-regex
  if (override && path.isAbsolute(override) && !/[\x00-\x1f\x7f]/.test(override)) {
    return path.join(path.resolve(override), 'lark-cli');
  }
  return path.join(env.HOME || '', '.local', 'share', 'lark-cli');
}

export function resolveLarkCliState({
  env = process.env, platform = process.platform, wrapper = false, spawn = spawnSync,
} = {}) {
  const root = path.resolve(env.ZYLOS_DIR || path.join(env.HOME || os.homedir(), 'zylos'));
  const componentDirectory = path.join(root, 'components', PROFILE_NAME, 'lark-cli');
  let isolated = wrapper;
  if (!wrapper) {
    const result = spawn('zylos', ['component', '--help'], {
      env, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const help = (result.stdout ?? '') + '\n' + (result.stderr ?? '');
    if (result.status === 0) {
      isolated = /^(?:Usage:\s*)?\s*zylos component exec(?:\s|$)/m.test(help);
    } else if (result.error?.code === 'ENOENT' || result.status === 127) {
      isolated = true;
    } else {
      isolated = isLarkCliStateInitialized(componentDirectory);
      if (!isolated) {
        console.warn('[zylos-feishu] Could not check Core component exec support. Using the shared lark-cli directory while the lark-cli wrapper uses the component directory.');
      }
    }
  }

  const directory = isolated ? componentDirectory : null;
  const cliEnv = { ...env };
  if (directory) {
    for (const name of Object.keys(cliEnv)) {
      if (/^(OPENCLAW_|HERMES_|LARK_CHANNEL$)/.test(name)) delete cliEnv[name];
    }
    cliEnv.LARKSUITE_CLI_CONFIG_DIR = path.join(directory, 'config');
    if (platform === 'darwin') {
      delete cliEnv.LARKSUITE_CLI_DATA_DIR;
    } else {
      cliEnv.LARKSUITE_CLI_DATA_DIR = path.join(directory, 'data');
    }
  }

  return {
    root, directory, env: cliEnv, sourceEnv: env, platform,
    configPath: getLarkCliConfigPath(cliEnv),
    keychainDir: getLarkCliKeychainDir(cliEnv, platform),
  };
}
