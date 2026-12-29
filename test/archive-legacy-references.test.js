import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveLegacyReferences } from '../hooks/archive-legacy-references.js';

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-legacy-references-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zylosDir = path.join(root, 'zylos');
  const referencesDir = path.join(root, 'skill', 'references');
  const dataDir = path.join(zylosDir, 'components', 'feishu');
  const archiveDir = path.join(dataDir, 'legacy-references');
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  return {
    root, zylosDir, referencesDir, dataDir, archiveDir, warnings,
    run: (rootOverride = zylosDir) => archiveLegacyReferences({
      referencesDir, dataDir, zylosDir: rootOverride,
    }),
  };
}

const read = (file) => fs.readFileSync(file, 'utf8');

test('archives whole modules and the marker and removes an empty references directory', (t) => {
  const { referencesDir, archiveDir, run, warnings } = fixture(t);
  const files = {
    'lark-apps/references/original.md': 'bundled reference',
    'lark-apps/SKILL.md': 'locally edited skill',
    'lark-apps/custom.bin': Buffer.from([0, 0xff, 0x80]),
    '.lark-cli-version': '1.0.81\n',
  };
  for (const [name, content] of Object.entries(files)) {
    write(path.join(referencesDir, name), content);
  }

  run();

  assert.equal(fs.existsSync(referencesDir), false);
  for (const [name, content] of Object.entries(files)) {
    assert.deepEqual(fs.readFileSync(path.join(archiveDir, name)), Buffer.from(content));
  }
  assert.deepEqual(warnings, []);
});

test('preserves names outside the allowlist', (t) => {
  const { referencesDir, archiveDir, run } = fixture(t);
  write(path.join(referencesDir, 'lark-im', 'SKILL.md'), 'legacy');
  const userFile = path.join(referencesDir, 'lark-custom', 'notes.md');
  write(userFile, 'custom reference');

  run();

  assert.equal(read(userFile), 'custom reference');
  assert.deepEqual(fs.readdirSync(referencesDir), ['lark-custom']);
  assert.deepEqual(fs.readdirSync(archiveDir), ['lark-im']);
});

test('leaves a populated sandbox fixture untouched', (t) => {
  const { referencesDir, archiveDir, run, warnings } = fixture(t);
  const legacyFile = path.join(referencesDir, 'lark-im', 'SKILL.md');
  write(legacyFile, 'sandbox legacy reference');

  run('/zylos');

  assert.equal(read(legacyFile), 'sandbox legacy reference');
  assert.equal(fs.existsSync(archiveDir), false);
  assert.deepEqual(warnings, []);
});

test('skips a symlinked references directory and preserves its target', (t) => {
  const { root, referencesDir, archiveDir, run, warnings } = fixture(t);
  const target = path.join(root, 'external-references');
  const targetFile = path.join(target, 'lark-im', 'SKILL.md');
  write(targetFile, 'outside the skill');
  fs.mkdirSync(path.dirname(referencesDir));
  fs.symlinkSync(target, referencesDir);

  run();

  assert.equal(fs.readlinkSync(referencesDir), target);
  assert.equal(read(targetFile), 'outside the skill');
  assert.equal(fs.existsSync(archiveDir), false);
  assert.ok(warnings.some((warning) => warning.includes(referencesDir)));
});

test('skips a symlinked candidate and archives the next module', (t) => {
  const { root, referencesDir, archiveDir, run, warnings } = fixture(t);
  const target = path.join(root, 'external-module');
  const targetFile = path.join(target, 'SKILL.md');
  write(targetFile, 'outside the skill');
  write(path.join(referencesDir, 'lark-im', 'SKILL.md'), 'legacy');
  const linkedModule = path.join(referencesDir, 'lark-apps');
  fs.symlinkSync(target, linkedModule);

  run();

  assert.equal(fs.readlinkSync(linkedModule), target);
  assert.equal(read(targetFile), 'outside the skill');
  assert.equal(read(path.join(archiveDir, 'lark-im', 'SKILL.md')), 'legacy');
  assert.deepEqual(fs.readdirSync(archiveDir), ['lark-im']);
  assert.ok(warnings.some((warning) => warning.includes(linkedModule)));
});

test('a repeated run has no changes or warnings after a successful archive', (t) => {
  const { referencesDir, archiveDir, run, warnings } = fixture(t);
  write(path.join(referencesDir, 'lark-im', 'SKILL.md'), 'legacy');
  run();
  const rename = t.mock.method(fs, 'renameSync');
  const mkdir = t.mock.method(fs, 'mkdirSync');
  const rmdir = t.mock.method(fs, 'rmdirSync');

  run();

  assert.equal(rename.mock.callCount(), 0);
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(rmdir.mock.callCount(), 0);
  assert.deepEqual(warnings, []);
  assert.deepEqual(fs.readdirSync(archiveDir), ['lark-im']);
  assert.equal(read(path.join(archiveDir, 'lark-im', 'SKILL.md')), 'legacy');
});

test('continues after EACCES on the first rename and retries it on the next run', (t) => {
  const { referencesDir, archiveDir, run, warnings } = fixture(t);
  const first = path.join(referencesDir, 'lark-apps');
  const second = path.join(referencesDir, 'lark-approval');
  write(path.join(first, 'SKILL.md'), 'first');
  write(path.join(second, 'SKILL.md'), 'second');
  const rename = fs.renameSync;
  const injectedFailure = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (source === first) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    rename(source, destination);
  });

  run();

  assert.equal(read(path.join(first, 'SKILL.md')), 'first');
  assert.deepEqual(fs.readdirSync(archiveDir), ['lark-approval']);
  const secondArchive = path.join(archiveDir, 'lark-approval', 'SKILL.md');
  assert.equal(read(secondArchive), 'second');
  assert.equal(fs.existsSync(second), false);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(first));

  injectedFailure.mock.restore();
  run();

  assert.equal(fs.existsSync(referencesDir), false);
  assert.equal(read(path.join(archiveDir, 'lark-apps', 'SKILL.md')), 'first');
  assert.equal(read(secondArchive), 'second');
  assert.equal(warnings.length, 1);
});

test('preserves same-name and timestamp archives and chooses the next free name', (t) => {
  const { referencesDir, archiveDir, run, warnings } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-02T03:04:05.678Z') });
  const files = {
    '.lark-cli-version': 'old',
    '.lark-cli-version.2025-01-02T03-04-05-678Z': 'older',
    '.lark-cli-version.2025-01-02T03-04-05-678Z.1': 'oldest',
  };
  for (const [name, value] of Object.entries(files)) write(path.join(archiveDir, name), value);
  write(path.join(referencesDir, '.lark-cli-version'), 'new');

  run();

  for (const [name, value] of Object.entries(files)) assert.equal(read(path.join(archiveDir, name)), value);
  assert.equal(read(path.join(archiveDir, '.lark-cli-version.2025-01-02T03-04-05-678Z.2')), 'new');
  assert.equal(fs.existsSync(referencesDir), false);
  assert.deepEqual(warnings, []);
});

for (const kind of ['symlink', 'regular file']) {
  test(`preserves all sources when the archive root is a ${kind}`, (t) => {
    const { root, referencesDir, archiveDir, run, warnings } = fixture(t);
    const first = path.join(referencesDir, 'lark-im', 'SKILL.md');
    const second = path.join(referencesDir, '.lark-cli-version');
    write(first, 'legacy skill');
    write(second, 'old version');
    const target = path.join(root, 'external-archive');
    if (kind === 'symlink') {
      write(path.join(target, 'keep.md'), 'existing archive');
      fs.mkdirSync(path.dirname(archiveDir), { recursive: true });
      fs.symlinkSync(target, archiveDir);
    } else {
      write(archiveDir, 'existing file');
    }

    run();

    assert.equal(read(first), 'legacy skill');
    assert.equal(read(second), 'old version');
    if (kind === 'symlink') {
      assert.equal(fs.readlinkSync(archiveDir), target);
      assert.deepEqual(fs.readdirSync(target), ['keep.md']);
      assert.equal(read(path.join(target, 'keep.md')), 'existing archive');
    } else {
      assert.equal(read(archiveDir), 'existing file');
    }
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(archiveDir));
  });
}

test('post-upgrade archives references through its normal entry point', (t) => {
  const { root, zylosDir, referencesDir, archiveDir } = fixture(t);
  const skillDir = path.dirname(referencesDir);
  const bin = path.join(root, 'bin');
  const require = createRequire(import.meta.url);
  for (const file of [
    'package.json',
    'hooks/archive-legacy-references.js',
    'hooks/post-upgrade.js',
    'hooks/legacy-lark-cli.js',
    'hooks/post-install-shared.js',
    'src/lib/config.js',
  ]) {
    write(path.join(skillDir, file), fs.readFileSync(new URL(`../${file}`, import.meta.url)));
  }
  // Run the real hook with local version probes and no application credentials.
  write(path.join(bin, 'zylos'), "#!/bin/sh\necho 1.3.3\n");
  write(path.join(bin, 'lark-cli'), "#!/bin/sh\necho 'lark-cli version 9.0.0'\n");
  fs.chmodSync(path.join(bin, 'zylos'), 0o755);
  fs.chmodSync(path.join(bin, 'lark-cli'), 0o755);
  write(path.join(skillDir, 'node_modules/@larksuite/cli/scripts/run.js'), "console.log('9.0.0');\n");
  fs.symlinkSync(path.dirname(require.resolve('dotenv/package.json')), path.join(skillDir, 'node_modules/dotenv'));
  write(path.join(referencesDir, 'lark-im', 'SKILL.md'), 'through post-upgrade');

  const result = spawnSync(process.execPath, [path.join(skillDir, 'hooks/post-upgrade.js')], {
    env: { ZYLOS_DIR: zylosDir, PATH: bin },
    encoding: 'utf8',
    timeout: 5000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(read(path.join(archiveDir, 'lark-im', 'SKILL.md')), 'through post-upgrade');
  assert.equal(fs.existsSync(referencesDir), false);
});
