import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  getLarkCliConfigPath, getLarkCliKeychainDir, INITIALIZED_MARKER, isLarkCliStateInitialized, PROFILE_NAME,
} from './lark-cli-state.js';

function assertDirectory(directory) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error('Expected a regular lark-cli directory');
  return true;
}

function readFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular lark-cli file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular lark-cli file');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readConfig(file) {
  const content = readFile(file);
  if (!content) return null;
  const config = JSON.parse(content);
  if (!Array.isArray(config?.apps)) throw new Error('Invalid lark-cli configuration');
  return config;
}

function writeFile(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
}

export function withLarkCliLock(state, callback, { timeoutMs = 30_000 } = {}) {
  const parent = path.dirname(state.directory);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(path.join(parent, 'lark-cli.lock'), flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular lark-cli lock file');
    const wait = timeoutMs > 0 ? ['-w', String(timeoutMs / 1000)] : ['-n'];
    try {
      execFileSync('/usr/bin/flock', ['-x', ...wait, '-E', '75', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd],
      });
    } catch (error) {
      if (error.status === 75) {
        error.userMessage = 'Feishu lark-cli initialization is in progress. Retry shortly.';
      }
      throw error;
    }
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Mirrors lark-cli v1.0.81 DetectWorkspaceFromEnv. Isolated calls always use local.
function sourceWorkspace(env) {
  const openClaw = [
    'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_SERVICE_MARKER',
    'OPENCLAW_SERVICE_VERSION', 'OPENCLAW_GATEWAY_PORT', 'OPENCLAW_SHELL',
  ];
  if (env.OPENCLAW_CLI === '1' || openClaw.some(name => env[name])) return 'openclaw';
  if (env.HERMES_HOME || env.HERMES_QUIET === '1' || env.HERMES_EXEC_ASK === '1'
      || env.HERMES_GATEWAY_TOKEN || env.HERMES_SESSION_KEY) return 'hermes';
  if (env.LARK_CHANNEL === '1') return 'lark-channel';
  return '';
}

function assertSourceDirectory(directory) {
  if (!assertDirectory(directory)) return false;
  if (fs.realpathSync(directory) !== path.resolve(directory)) {
    throw new Error('Legacy lark-cli directory must not traverse a symbolic link');
  }
  return true;
}

function legacyConfigPath(env) {
  const base = path.dirname(getLarkCliConfigPath(env));
  if (!assertSourceDirectory(base)) return null;
  const workspace = sourceWorkspace(env);
  if (workspace && !assertDirectory(path.join(base, workspace))) return null;
  return path.join(base, workspace, 'config.json');
}

function keychainFilename(account) {
  return account.replace(/[^a-zA-Z0-9._-]/gu, '_') + '.enc';
}

function secretFilename(appId) {
  return keychainFilename(`appsecret:${appId}`);
}

function userFiles(app) {
  return (app.users ?? []).map(user => {
    if (typeof user?.userOpenId !== 'string' || !user.userOpenId) {
      throw new Error('Invalid user entry in lark-cli configuration');
    }
    return keychainFilename(`${app.appId}:${user.userOpenId}`);
  });
}

function validCiphertext(data) {
  return data && data.length >= 28; // 12-byte IV and 16-byte authentication tag.
}

function prepareMigration(state, appId, targetApp, targetKey, { migrateUsers }) {
  const source = legacyConfigPath(state.sourceEnv);
  const config = source && readConfig(source);
  const app = config?.apps.find(candidate => candidate?.name === PROFILE_NAME && candidate.appId === appId);
  if (!app) return {};
  if (app.appSecret?.source !== 'keychain' || app.appSecret.id !== `appsecret:${appId}`) {
    return { reauthorize: Boolean(app.users?.length) };
  }
  const fromKeychain = getLarkCliKeychainDir(state.sourceEnv, state.platform);
  if (!assertSourceDirectory(fromKeychain)) return { reauthorize: Boolean(app.users?.length) };
  const key = readFile(path.join(fromKeychain, 'master.key'));
  const secret = secretFilename(appId);
  const ciphertext = readFile(path.join(fromKeychain, secret));
  if (!key || key.length !== 32 || !validCiphertext(ciphertext)) {
    return { reauthorize: Boolean(app.users?.length) };
  }
  if (targetKey && !key.equals(targetKey)) return { reauthorize: true };

  const files = new Map([['master.key', key], [secret, ciphertext]]);
  const users = [];
  const targetUsers = new Set(userFiles(targetApp ?? {}));
  if (migrateUsers || targetApp) {
    const filenames = userFiles(app);
    for (const [index, filename] of filenames.entries()) {
      if (targetApp && !targetUsers.has(filename)) continue;
      if (targetApp && readFile(path.join(state.keychainDir, filename))) continue;
      const token = readFile(path.join(fromKeychain, filename));
      if (!validCiphertext(token)) throw new Error('Missing lark-cli user credential in legacy state');
      files.set(filename, token);
      users.push(app.users[index]);
    }
  }
  return {
    files,
    config: targetApp ? undefined : {
      strictMode: config.strictMode,
      riskControl: config.riskControl,
      currentApp: PROFILE_NAME,
      apps: [{ ...app, users }],
    },
    reauthorize: !targetApp && users.length !== (app.users?.length ?? 0),
  };
}

function noticeOwner(state, message) {
  try {
    execFileSync(process.execPath, [
      path.join(state.root, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-owner-notice.js'),
    ], {
      env: { ...state.env, ZYLOS_COMPONENT: PROFILE_NAME },
      input: message + '\n', stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
    });
  } catch {
    console.warn('[zylos-feishu] Could not confirm delivery of the lark-cli migration notice.');
  }
}

function validateTarget(state, appId) {
  const app = readConfig(state.configPath)?.apps.find(candidate => candidate?.name === PROFILE_NAME);
  if (app?.appId !== appId || app.appSecret?.source !== 'keychain'
      || app.appSecret.id !== `appsecret:${appId}` || readFile(path.join(state.keychainDir, 'master.key'))?.length !== 32
      || !validCiphertext(readFile(path.join(state.keychainDir, secretFilename(appId))))) {
    throw new Error('Feishu lark-cli configuration and App Secret are incomplete');
  }
  for (const filename of userFiles(app)) {
    if (!validCiphertext(readFile(path.join(state.keychainDir, filename)))) {
      throw new Error('Feishu lark-cli user credentials are incomplete');
    }
  }
}

function stageState(state, directory) {
  const env = {
    ...state.env,
    LARKSUITE_CLI_CONFIG_DIR: path.join(directory, 'config'),
    LARKSUITE_CLI_DATA_DIR: path.join(directory, 'data'),
  };
  return {
    ...state, directory, env,
    configPath: getLarkCliConfigPath(env),
    keychainDir: getLarkCliKeychainDir(env, state.platform),
  };
}

function checkTargetDirectories(state) {
  if (!assertDirectory(state.directory)) return false;
  assertDirectory(path.dirname(state.configPath));
  if (assertDirectory(path.dirname(state.keychainDir))) assertDirectory(state.keychainDir);
  return true;
}

// Must run under the stable lock. A new tree is published with a single rename.
// When recovering an existing tree, the marker is the publication point and
// is written only once all data is present. Existing files are never replaced.
export function initializeLarkCliState(state, appId, initialize, {
  migrateUsers = true, notify = noticeOwner,
} = {}) {
  const exists = checkTargetDirectories(state);
  if (isLarkCliStateInitialized(state.directory)) return false;
  if (fs.lstatSync(path.join(state.directory, INITIALIZED_MARKER), { throwIfNoEntry: false })) {
    throw new Error('Invalid lark-cli initialization marker');
  }
  if (!appId) throw new Error('Feishu App ID is required to initialize lark-cli.');

  const config = readConfig(state.configPath);
  const app = config?.apps.find(candidate => candidate?.name === PROFILE_NAME);
  if (config && app?.appId !== appId) throw new Error('Unexpected Feishu lark-cli target profile');
  const targetKey = readFile(path.join(state.keychainDir, 'master.key'));
  if (targetKey && targetKey.length !== 32) throw new Error('Invalid target lark-cli master key');
  if (!targetKey && assertDirectory(state.keychainDir)
      && fs.readdirSync(state.keychainDir).some(filename => filename.endsWith('.enc'))) {
    throw new Error('Target lark-cli credentials have no master key');
  }
  const migrated = prepareMigration(state, appId, app, targetKey, { migrateUsers });
  if (app && targetKey && migrated.reauthorize) validateTarget(state, appId);

  // A prior process may have died before its finally block ran.
  const stagingDirectory = state.directory + '.tmp';
  if (assertDirectory(stagingDirectory)) fs.rmSync(stagingDirectory, { recursive: true });
  fs.mkdirSync(stagingDirectory, { mode: 0o700 });
  const stage = stageState(state, stagingDirectory);
  try {
    fs.mkdirSync(path.dirname(stage.configPath), { mode: 0o700 });
    fs.mkdirSync(path.dirname(stage.keychainDir), { mode: 0o700 });
    fs.mkdirSync(stage.keychainDir, { mode: 0o700 });
    if (migrated.config) writeFile(stage.configPath, JSON.stringify(migrated.config, null, 2) + '\n');
    if (migrated.files) {
      for (const [filename, data] of migrated.files) writeFile(path.join(stage.keychainDir, filename), data);
    } else if (!exists) {
      initialize(stage);
    }

    if (exists) {
      fs.mkdirSync(path.dirname(state.configPath), { recursive: true, mode: 0o700 });
      fs.mkdirSync(state.keychainDir, { recursive: true, mode: 0o700 });
      if (migrated.files) {
        for (const filename of migrated.files.keys()) {
          const target = path.join(state.keychainDir, filename);
          if (!readFile(target)) fs.linkSync(path.join(stage.keychainDir, filename), target);
        }
      }
      if (migrated.config) {
        fs.linkSync(stage.configPath, state.configPath);
      } else if (!app || !validCiphertext(readFile(path.join(state.keychainDir, secretFilename(appId))))) {
        initialize(state);
      }
      validateTarget(state, appId);
      writeFile(path.join(stage.directory, INITIALIZED_MARKER), '1\n');
      fs.renameSync(path.join(stage.directory, INITIALIZED_MARKER), path.join(state.directory, INITIALIZED_MARKER));
    } else {
      validateTarget(stage, appId);
      writeFile(path.join(stage.directory, INITIALIZED_MARKER), '1\n');
      fs.renameSync(stage.directory, state.directory);
    }
  } finally {
    fs.rmSync(stage.directory, { recursive: true, force: true });
  }

  if (migrated.reauthorize) {
    notify(state, 'Feishu lark-cli now uses the Feishu component directory. Sign in again to restore any user access that could not be migrated.');
  } else if (migrated.files) {
    notify(state, 'Feishu lark-cli migration to the Feishu component directory is complete.');
  }
  return true;
}
