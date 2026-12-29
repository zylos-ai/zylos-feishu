import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../src/lib/config.js';

const REFERENCES_DIR = fileURLToPath(new URL('../references', import.meta.url));
const VERSION_MARKER = '.lark-cli-version';
// Names written by the old install and upgrade hooks. Keep this list for migration only.
const LEGACY_MODULES = [
  'lark-apps',
  'lark-approval',
  'lark-attendance',
  'lark-base',
  'lark-calendar',
  'lark-contact',
  'lark-doc',
  'lark-drive',
  'lark-event',
  'lark-im',
  'lark-mail',
  'lark-markdown',
  'lark-minutes',
  'lark-note',
  'lark-okr',
  'lark-openapi-explorer',
  'lark-shared',
  'lark-sheets',
  'lark-skill-maker',
  'lark-slides',
  'lark-task',
  'lark-vc',
  'lark-vc-agent',
  'lark-whiteboard',
  'lark-wiki',
  'lark-workflow-meeting-summary',
  'lark-workflow-standup-report',
];

function findArchivePath(archiveDir, name) {
  let destination = path.join(archiveDir, name);
  if (!fs.lstatSync(destination, { throwIfNoEntry: false })) return destination;

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = `${destination}.${timestamp}`;
  destination = prefix;
  let counter = 0;
  while (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    destination = `${prefix}.${++counter}`;
  }
  return destination;
}

export function archiveLegacyReferences({
  referencesDir = REFERENCES_DIR,
  dataDir = DATA_DIR,
  zylosDir = process.env.ZYLOS_DIR,
} = {}) {
  if (zylosDir === '/zylos') return;

  const archiveDir = path.join(dataDir, 'legacy-references');
  const warn = (location, message) => {
    console.warn(`[post-upgrade] Legacy references: ${location}: ${message}`);
  };

  let archive;
  try {
    const references = fs.lstatSync(referencesDir, { throwIfNoEntry: false });
    if (!references) return;
    if (!references.isDirectory()) {
      warn(referencesDir, 'expected a directory, skipping');
      return;
    }

    archive = fs.lstatSync(archiveDir, { throwIfNoEntry: false });
    if (archive && !archive.isDirectory()) {
      warn(archiveDir, 'expected a directory, keeping legacy references in place');
      return;
    }
  } catch (err) {
    warn(err.path ?? referencesDir, err.message);
    return;
  }

  for (const name of [...LEGACY_MODULES, VERSION_MARKER]) {
    const source = path.join(referencesDir, name);
    try {
      const entry = fs.lstatSync(source, { throwIfNoEntry: false });
      if (!entry) continue;
      const expectedType = name === VERSION_MARKER ? entry.isFile() : entry.isDirectory();
      if (!expectedType) {
        warn(source, 'unexpected file type, skipping');
        continue;
      }

      if (!archive) {
        fs.mkdirSync(archiveDir, { recursive: true });
        archive = fs.lstatSync(archiveDir);
        if (!archive.isDirectory()) {
          warn(archiveDir, 'expected a directory, keeping remaining legacy references in place');
          return;
        }
      }
      fs.renameSync(source, findArchivePath(archiveDir, name));
    } catch (err) {
      warn(source, err.message);
    }
  }

  try {
    if (fs.readdirSync(referencesDir).length === 0) {
      fs.rmdirSync(referencesDir);
    }
  } catch (err) {
    warn(referencesDir, err.message);
  }
}
