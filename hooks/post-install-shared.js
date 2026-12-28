#!/usr/bin/env node
/**
 * Shared helpers for post-install and post-upgrade hooks.
 *
 * Verify Core compatibility, the component-owned CLI, and synchronize credentials.
 */

import fs from 'fs';
import path from 'path';
import { execSync, execFileSync } from 'child_process';
import { parse as parseDotenv } from 'dotenv';
import { fileURLToPath } from 'url';
import { ENV_PATH } from '../src/lib/config.js';

const MIN_CORE_VERSION = '0.5.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LARK_CLI_ENTRY = path.resolve(__dirname, '..', 'node_modules/@larksuite/cli/scripts/run.js');
const LARK_BRAND = 'feishu';
const DEFAULT_LARK_LANG = 'zh';
const LOG_PREFIX = '[zylos-feishu]';

function semverCompare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

/**
 * Guard: abort if zylos-core is not installed or is too old.
 * Called by both post-install and post-upgrade hooks.
 */
export function requireMinCoreVersion() {
  // Core mounts the sandbox root at /zylos. A system zylos can still be on PATH.
  if (process.env.ZYLOS_DIR === '/zylos') return undefined;

  let coreVersion = null;
  try {
    coreVersion = execSync('zylos --version', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    if (err.status === 127) {
      try {
        execSync('command -v zylos', { stdio: 'ignore' });
      } catch (lookupError) {
        if (lookupError.status === 127 || lookupError.status === 1) {
          console.log(`${LOG_PREFIX} zylos command unavailable; skipping Core version check.`);
          return;
        }
      }
    }
  }
  if (!coreVersion) {
    console.error(
      `${LOG_PREFIX} requires zylos-core > ${MIN_CORE_VERSION}, but \`zylos --version\` could not be read.`
    );
    console.error(
      `${LOG_PREFIX} Aborting to avoid a broken install. Please run: zylos upgrade --self  (then retry).`
    );
    process.exit(1);
  }
  if (!/^\d+\.\d+\.\d+/.test(coreVersion) || semverCompare(coreVersion, MIN_CORE_VERSION) <= 0) {
    console.error(
      `${LOG_PREFIX} requires zylos-core > ${MIN_CORE_VERSION}, found ${coreVersion}.`
    );
    console.error(`${LOG_PREFIX} Please run: zylos upgrade --self  (then retry).`);
    process.exit(1);
  }
  return coreVersion;
}

/** Verify that the dependency installed with this component can run. */
export function installLarkCliBinary(execFile = execFileSync) {
  try {
    const version = execFile(process.execPath, [LARK_CLI_ENTRY, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    console.log(`${LOG_PREFIX} component lark-cli: ${version}`);
  } catch (err) {
    throw new Error(`Cannot run component lark-cli at ${LARK_CLI_ENTRY}: ${err.message}`, { cause: err });
  }
}

/**
 * Push FEISHU_APP_ID / FEISHU_APP_SECRET into lark-cli's keychain by delegating
 * to `lark-cli config init --app-secret-stdin`.
 *
 * Resolution order (first non-empty wins per field):
 *   appId / appSecret:
 *     1. opts.appId / opts.appSecret
 *     2. ZYLOS_DIR/.env (default ~/zylos/.env, without changing process.env)
 *     3. process.env.FEISHU_APP_ID / FEISHU_APP_SECRET
 *   lang:
 *     1. opts.lang
 *     2. ZYLOS_DIR/.env  FEISHU_LANG
 *     3. process.env.FEISHU_LANG
 *     4. fallback 'zh'
 *
 * If appId or appSecret cannot be resolved, logs a warning and returns
 * {skipped: true, reason: 'credentials_missing'} — does NOT throw.
 *
 * Secret is piped via stdin so it never appears in the process listing.
 */
export function syncCredentialsToLarkCli(opts = {}) {
  let { appId, appSecret, lang, envFile = ENV_PATH } = opts;

  if (fs.existsSync(envFile)) {
    const parsed = parseDotenv(fs.readFileSync(envFile));
    appId = appId || parsed.FEISHU_APP_ID;
    appSecret = appSecret || parsed.FEISHU_APP_SECRET;
    lang = lang || parsed.FEISHU_LANG;
  }
  appId = appId || process.env.FEISHU_APP_ID;
  appSecret = appSecret || process.env.FEISHU_APP_SECRET;
  lang = lang || process.env.FEISHU_LANG || DEFAULT_LARK_LANG;

  if (!appId || !appSecret) {
    console.warn(
      `${LOG_PREFIX} FEISHU_APP_ID or FEISHU_APP_SECRET is missing. Skipping lark-cli keychain sync. ` +
      'On the host, set the variables in ZYLOS_DIR/.env (default ~/zylos/.env) and rerun the sync. ' +
      'On a fresh sandbox install, credential sync waits for owner approval of sandbox env. ' +
      'After approval, the service can authenticate and a later upgrade or sync rerun can read the credentials.'
    );
    return { skipped: true, reason: 'credentials_missing' };
  }

  execFileSync(process.execPath, [
    LARK_CLI_ENTRY,
    'config', 'init',
    '--app-id', appId,
    '--app-secret-stdin',
    '--brand', LARK_BRAND,
    '--name', LARK_BRAND,
    '--lang', lang,
  ], {
    input: appSecret + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  console.log(`${LOG_PREFIX} synced App credentials to lark-cli (brand=${LARK_BRAND}, lang=${lang})`);

  return {
    appId,
    brand: LARK_BRAND,
    lang,
    configPath: path.join(process.env.HOME || '', '.lark-cli', 'config.json'),
    keychainID: `appsecret:${appId}`,
  };
}
