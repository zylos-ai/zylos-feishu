import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureLarkCliConfigured, initializeLarkCliForCommand, syncCredentialsToLarkCli } from '../hooks/post-install-shared.js';
import { initializeLarkCliState, withLarkCliLock } from '../src/lib/lark-cli-migration.js';
import { resolveLarkCliState } from '../src/lib/lark-cli-state.js';

const linuxTest = process.platform === 'linux' ? test : test.skip;
const appId = 'fixture-feishu';
const profile = {
  name: 'feishu', appId, brand: 'feishu',
  appSecret: { source: 'keychain', id: 'appsecret:' + appId },
  users: [{ userOpenId: 'user-1' }, { userOpenId: 'user-2' }],
};
const secret = 'appsecret_' + appId + '.enc';
const userToken = appId + '_user-1.enc';
const betaHelp = { status: 0, stdout: 'Usage: zylos component exec <name> -- <command> [args...]\n' };
const oldHelp = { status: 0, stdout: 'Usage: zylos component access <name> show\n' };
const badProbe = { status: 1, stderr: 'fixture failure' };
const missing = { status: null, error: { code: 'ENOENT' } };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'feishu-cli-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const legacyConfig = path.join(root, 'legacy-config', 'openclaw');
  const legacyKeychain = path.join(root, 'legacy-data', 'lark-cli');
  const env = {
    HOME: home, PATH: '/usr/bin:/bin', ZYLOS_DIR: root, ZYLOS_DATA_DIR: path.join(root, 'different-component'),
    LARKSUITE_CLI_CONFIG_DIR: path.dirname(legacyConfig), LARKSUITE_CLI_DATA_DIR: path.dirname(legacyKeychain),
    OPENCLAW_HOME: '/fixture', HERMES_UNUSED: 'fixture', LARK_CHANNEL: '1',
  };
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, '.env'), 'FEISHU_APP_ID=fixture-feishu\nFEISHU_APP_SECRET=fixture-secret\n');
  const resolve = (result = betaHelp, options = {}) => resolveLarkCliState({ env, spawn: (file, args) => {
    assert.equal(file, 'zylos');
    assert.deepEqual(args, ['component', '--help']);
    return result;
  }, ...options });
  const state = resolve();
  const seed = () => {
    fs.mkdirSync(legacyConfig, { recursive: true });
    fs.mkdirSync(legacyKeychain, { recursive: true });
    fs.writeFileSync(path.join(legacyConfig, 'config.json'), JSON.stringify({
      currentApp: 'lark', previousApp: 'lark', riskControl: false,
      apps: [{ name: 'lark', appId: 'fixture-lark' }, profile],
    }));
    for (const filename of ['master.key', secret, userToken, appId + '_user-2.enc', 'appsecret_fixture-lark.enc']) {
      fs.writeFileSync(path.join(legacyKeychain, filename), Buffer.alloc(32, 1));
    }
  };
  return { root, env, legacyConfig, legacyKeychain, resolve, seed, state };
}

function fakeInit(target, app = { ...profile, users: [] }) {
  fs.mkdirSync(path.dirname(target.configPath), { recursive: true });
  fs.mkdirSync(target.keychainDir, { recursive: true });
  fs.writeFileSync(target.configPath, JSON.stringify({ apps: [app] }));
  fs.writeFileSync(path.join(target.keychainDir, 'master.key'), Buffer.alloc(32, 2), { flag: 'wx' });
  fs.writeFileSync(path.join(target.keychainDir, secret), Buffer.alloc(32, 2));
}

function readConfig(state) {
  return JSON.parse(fs.readFileSync(state.configPath, 'utf8'));
}

test('Core help, missing zylos and macOS select the intended CLI paths', t => {
  const f = fixture(t);
  assert.equal(f.resolve(oldHelp).directory, null);
  assert.equal(f.resolve(oldHelp).env.OPENCLAW_HOME, '/fixture');
  assert.equal(f.resolve(missing).directory, f.state.directory);
  assert.equal(f.resolve({ status: 127 }).directory, f.state.directory);
  assert.equal(f.state.directory, path.join(f.root, 'components/feishu/lark-cli'));
  assert.equal(f.state.configPath, path.join(f.state.directory, 'config/config.json'));
  assert.equal(f.state.keychainDir, path.join(f.state.directory, 'data/lark-cli'));
  for (const name of ['OPENCLAW_HOME', 'HERMES_UNUSED', 'LARK_CHANNEL']) {
    assert.equal(Object.hasOwn(f.state.env, name), false);
  }
  const mac = f.resolve(betaHelp, { platform: 'darwin' });
  assert.equal(mac.configPath, f.state.configPath);
  assert.equal(mac.env.LARKSUITE_CLI_DATA_DIR, undefined);
  assert.equal(mac.keychainDir, null);
  assert.equal(fs.existsSync(f.state.directory), false);
});

test('failed Core probe uses the shared path until the component is initialized', t => {
  const f = fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const timeout = { status: null, error: { code: 'ETIMEDOUT' } };
  for (const probe of [badProbe, timeout]) {
    assert.equal(f.resolve(probe).directory, null);
    assert.match(warnings.mock.calls.at(-1).arguments[0], /Using the shared lark-cli directory\.$/);
  }
  assert.equal(fs.existsSync(f.state.directory), false);
  fs.mkdirSync(f.state.directory, { recursive: true });
  fs.writeFileSync(path.join(f.state.directory, '.initialized'), '');
  for (const probe of [badProbe, timeout]) assert.equal(f.resolve(probe).directory, f.state.directory);
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(f.resolve(oldHelp).directory, null);
});

test('wrapper uses initialized component state without probing Core', t => {
  const f = fixture(t);
  fs.mkdirSync(f.state.directory, { recursive: true });
  fs.writeFileSync(path.join(f.state.directory, '.initialized'), '1\n');
  const state = f.resolve(oldHelp, {
    wrapper: true,
    spawn: () => assert.fail('Initialized wrapper must skip the Core probe'),
  });
  assert.equal(state.directory, f.state.directory);
});

linuxTest('wrapper on older Core uses the shared environment without initializing component state', t => {
  const f = fixture(t);
  const state = f.resolve(oldHelp, { wrapper: true });

  assert.equal(state.directory, null);
  assert.deepEqual(state.env, f.env);
  assert.doesNotThrow(() => initializeLarkCliForCommand(state));
  assert.equal(fs.existsSync(f.state.directory), false);
  assert.equal(fs.existsSync(path.join(path.dirname(f.state.directory), 'lark-cli.lock')), false);
});

linuxTest('startup and hook both use the resolved paths and environment', t => {
  const f = fixture(t);
  let calls = 0;
  const init = (_file, args, options) => {
    calls++;
    assert.equal(args[args.indexOf('--name') + 1], 'feishu');
    assert.equal(options.input, 'fixture-secret\n');
    assert.equal(options.env.OPENCLAW_HOME, undefined);
    const configPath = path.join(options.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json');
    const keychainDir = path.join(options.env.LARKSUITE_CLI_DATA_DIR, 'lark-cli');
    fakeInit({ configPath, keychainDir });
  };
  const startup = ensureLarkCliConfigured({ state: f.state, execFile: init });
  assert.equal(startup, 'filled');
  assert.equal(ensureLarkCliConfigured({ state: f.state, execFile: init }), 'present');
  const sync = syncCredentialsToLarkCli({ state: f.state, execFile: (_file, _args, options) => {
    calls++;
    assert.equal(options.env.LARKSUITE_CLI_CONFIG_DIR, path.dirname(f.state.configPath));
    assert.equal(options.env.LARKSUITE_CLI_DATA_DIR, path.dirname(f.state.keychainDir));
  } });
  assert.equal(sync.configPath, f.state.configPath);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(f.legacyConfig), false);
});

linuxTest('atomic migration copies only the Feishu profile and its exact keychain files', t => {
  const f = fixture(t);
  f.seed();
  const notices = [];
  const initialize = () => assert.fail('migration used config init');
  const notice = (_state, message) => notices.push(message);
  const options = { migrateUsers: true, notify: notice };
  const migrate = () => withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId, initialize, options));
  const originalConfig = fs.readFileSync(path.join(f.legacyConfig, 'config.json'));
  assert.equal(migrate(), 'migrated');
  assert.deepEqual(readConfig(f.state), { currentApp: 'feishu', riskControl: false, apps: [profile] });
  assert.deepEqual(fs.readFileSync(path.join(f.legacyConfig, 'config.json')), originalConfig);
  assert.deepEqual(fs.readdirSync(f.state.keychainDir).sort(),
    [secret, userToken, appId + '_user-2.enc', 'master.key'].sort());
  assert.equal(fs.statSync(f.state.directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(f.state.keychainDir, userToken)).mode & 0o777, 0o600);
  const updatedToken = Buffer.alloc(32, 3);
  fs.writeFileSync(path.join(f.state.keychainDir, userToken), updatedToken);
  assert.equal(migrate(), 'present');
  assert.deepEqual(fs.readFileSync(path.join(f.state.keychainDir, userToken)), updatedToken);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /migration.*complete/);
});

linuxTest('missing legacy login is skipped while the remaining user is migrated', t => {
  const f = fixture(t);
  f.seed();
  fs.unlinkSync(path.join(f.legacyKeychain, appId + '_user-2.enc'));
  const notices = [];
  const result = withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId,
    () => assert.fail('valid profile should migrate'), {
      notify: (_state, message) => notices.push(message),
    }));
  assert.equal(result, 'migrated');
  assert.deepEqual(readConfig(f.state).apps[0].users, [profile.users[0]]);
  assert.deepEqual(fs.readFileSync(path.join(f.state.keychainDir, userToken)), Buffer.alloc(32, 1));
  assert.equal(fs.existsSync(path.join(f.state.keychainDir, appId + '_user-2.enc')), false);
  assert.equal(fs.existsSync(path.join(f.state.directory, '.initialized')), true);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Sign in again/);
});

linuxTest('legacy login migrates through a symlinked parent directory', t => {
  const f = fixture(t);
  f.seed();
  const parent = path.dirname(path.dirname(f.legacyKeychain));
  const linkedParent = path.join(parent, 'linked-home');
  const actualParent = path.join(parent, 'actual-home');
  fs.mkdirSync(actualParent);
  fs.renameSync(path.dirname(f.legacyKeychain), path.join(actualParent, 'legacy-data'));
  fs.symlinkSync(actualParent, linkedParent, 'dir');
  f.env.LARKSUITE_CLI_DATA_DIR = path.join(linkedParent, 'legacy-data');
  const state = f.resolve();

  const result = withLarkCliLock(state, () => initializeLarkCliState(state, appId,
    () => assert.fail('valid profile should migrate'), { notify: () => {} }));
  assert.equal(result, 'migrated');
  assert.deepEqual(readConfig(state).apps[0].users, profile.users);
  assert.deepEqual(fs.readFileSync(path.join(state.keychainDir, userToken)), Buffer.alloc(32, 1));
});

linuxTest('initialization does not publish staged state without an App Secret', t => {
  const f = fixture(t);
  assert.throws(() => withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId, target => {
    fakeInit(target);
    fs.unlinkSync(path.join(target.keychainDir, secret));
  })), /App Secret are incomplete/);
  assert.equal(fs.existsSync(f.state.directory), false);
});

linuxTest('unmarked target state is left for manual inspection', t => {
  const f = fixture(t);
  fakeInit(f.state);
  const configBefore = fs.readFileSync(f.state.configPath);
  assert.throws(() => withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId,
    () => assert.fail('unmarked state must not be written'))), error => {
    assert.ok(error.userMessage.includes(f.state.directory));
    assert.match(error.userMessage, /manually/);
    return true;
  });
  assert.deepEqual(fs.readFileSync(f.state.configPath), configBefore);
  assert.equal(fs.existsSync(path.join(f.state.directory, '.initialized')), false);
});

linuxTest('symlinked legacy credential falls back to fresh app credentials', t => {
  const f = fixture(t);
  f.seed();
  const source = path.join(f.legacyKeychain, secret);
  fs.renameSync(source, source + '.backup');
  fs.symlinkSync(source + '.backup', source);
  const notices = [];
  const result = withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId, fakeInit, {
    notify: (_state, message) => notices.push(message),
  }));
  assert.equal(result, 'initialized');
  assert.deepEqual(readConfig(f.state).apps[0], { ...profile, users: [] });
  assert.deepEqual(fs.readFileSync(path.join(f.state.keychainDir, secret)), Buffer.alloc(32, 2));
  assert.equal(fs.existsSync(path.join(f.state.keychainDir, userToken)), false);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Sign in again/);
});

linuxTest('interrupted fresh initialization leaves no published tree and can be retried', t => {
  const f = fixture(t);
  const migrate = initialize => withLarkCliLock(f.state, () => initializeLarkCliState(f.state, appId, initialize));
  assert.throws(() => migrate(target => {
    fs.writeFileSync(target.configPath, '{}');
    throw new Error('fixture interruption');
  }), /fixture interruption/);
  assert.equal(fs.existsSync(f.state.directory), false);
  const abandoned = f.state.directory + '.tmp';
  fs.mkdirSync(abandoned);
  fs.writeFileSync(path.join(abandoned, 'incomplete'), '');
  assert.equal(migrate(fakeInit), 'initialized');
  assert.equal(fs.existsSync(abandoned), false);
});

linuxTest('declared wrapper fails immediately when the initialization lock is held', t => {
  const f = fixture(t);
  const wrapper = fileURLToPath(new URL('../scripts/lark-cli.js', import.meta.url));
  const run = () => spawnSync(process.execPath, [wrapper, '--profile', 'feishu', 'auth', 'status'], {
    env: { ...f.env, PATH: f.root }, encoding: 'utf8', timeout: 2000,
  });
  const result = withLarkCliLock(f.state, run);
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /initialization is in progress. Retry shortly/);
  assert.equal(fs.existsSync(f.state.directory), false);
});

linuxTest('declared CLI entry runs with the initialized component environment', t => {
  const f = fixture(t);
  f.seed();
  const component = path.join(f.root, 'code');
  fs.mkdirSync(component);
  for (const entry of ['hooks', 'scripts', 'src', 'package.json']) {
    fs.cpSync(new URL('../' + entry, import.meta.url), path.join(component, entry), { recursive: true });
  }
  const dotenv = fileURLToPath(new URL('../node_modules/dotenv', import.meta.url));
  const cli = path.join(component, 'node_modules/@larksuite/cli/scripts/run.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.symlinkSync(dotenv, path.join(component, 'node_modules/dotenv'));
  fs.writeFileSync(cli, `
    console.log(JSON.stringify({
      args: process.argv.slice(2),
      config: process.env.LARKSUITE_CLI_CONFIG_DIR,
      data: process.env.LARKSUITE_CLI_DATA_DIR,
      agentWorkspace: process.env.OPENCLAW_HOME,
    }));
  `);
  const declaration = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
    .match(/^  lark-cli: (\S+)$/m);
  assert.ok(declaration);
  const result = spawnSync(process.execPath, [path.join(component, declaration[1]), '--profile', 'feishu', 'auth', 'status'], {
    env: { ...f.env, PATH: f.root }, encoding: 'utf8', timeout: 3000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ['--profile', 'feishu', 'auth', 'status'],
    config: path.dirname(f.state.configPath),
    data: path.dirname(f.state.keychainDir),
  });
  assert.deepEqual(readConfig(f.state).apps, [profile]);
  assert.deepEqual(fs.readFileSync(path.join(f.state.keychainDir, userToken)), Buffer.alloc(32, 1));
  assert.equal(fs.existsSync(path.join(f.state.directory, '.initialized')), true);
});
