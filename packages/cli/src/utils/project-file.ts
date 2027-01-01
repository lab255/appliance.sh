import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  jsonMistake,
  manifestProblem,
  type FolderEntry,
  type ManifestProblem,
  type ProjectFolder,
} from '@appliance.sh/sdk';
import { isPathContained } from './bundle-read.js';
import { ManifestError } from './manifest-error.js';
import { fileBehind, TEMP_PREFIX } from './temp-folder.js';

/** Whether a path is in a folder only by its name: a link on the way leads out. */
export function leadsOut(folder: string, file: string): boolean {
  let real: string;
  try {
    // Also where there is nothing yet: what counts is where it would be.
    real = fs.existsSync(file) ? fs.realpathSync.native(file) : fileBehind(file);
  } catch {
    return true; // links in a circle lead nowhere
  }
  return !isPathContained(fs.realpathSync.native(folder), real);
}

/** Write a file of the project itself: never through a link, and never half of it. */
export function writeProjectFile(file: string, text: string, isNew = false): void {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error(`${file} is a link. Nothing was written.`);
  if (isNew || !existing) return fs.writeFileSync(file, text, { flag: 'wx' });
  fs.accessSync(file, fs.constants.W_OK);
  const written = path.join(path.dirname(file), TEMP_PREFIX + randomBytes(6).toString('hex'));
  try {
    fs.writeFileSync(written, text, { flag: 'wx', mode: existing.mode });
    fs.renameSync(written, file);
  } finally {
    fs.rmSync(written, { force: true });
  }
}

const MOST_BYTES = 256 * 1024;

const refuse = (problem: ManifestProblem) => new ManifestError('appliance.json', [problem]);

/** The `appliance.json` of a project, as it stands there. It is read once, and only as data. */
export function readManifestFile(file: string): unknown {
  const name = path.basename(file);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) throw refuse(manifestProblem('file.not-found', [], file));
  if (leadsOut(path.dirname(file), file)) throw refuse(manifestProblem('file.link', [], name));
  // A pipe or a device would wait, or never end.
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw refuse(manifestProblem('file.not-found', [], file));
  if (stat.size > MOST_BYTES) throw refuse(manifestProblem('file.large', [], name));
  return parseManifestText(fs.readFileSync(file, 'utf8'), name);
}

export function parseManifestText(text: string, name = 'appliance.json'): unknown {
  if (Buffer.byteLength(text) > MOST_BYTES) throw refuse(manifestProblem('file.large', [], name));
  try {
    return JSON.parse(text);
  } catch {
    throw refuse(manifestProblem('file.not-json', [], name, jsonMistake(text)));
  }
}

/** The folder of a project for `checkFolder`. It is only looked at. */
export function projectFolder(root: string): ProjectFolder {
  const at = (file: string) => path.join(root, ...file.split('/'));
  const look: ProjectFolder['look'] = (file) => {
    if (leadsOut(root, at(file))) return 'outside';
    const itself = fs.lstatSync(at(file), { throwIfNoEntry: false });
    if (!itself) return undefined;
    if (itself.isSymbolicLink()) return fs.existsSync(at(file)) ? 'link' : undefined;
    return kindOf(itself) as 'file' | 'folder' | 'other';
  };
  return {
    look,
    entries: (folder) => {
      if (folder && look(folder) !== 'folder') return [];
      try {
        return fs.readdirSync(at(folder), { withFileTypes: true }).map((entry): FolderEntry => {
          const kind = kindOf(entry);
          const size = kind === 'file' ? (fs.lstatSync(path.join(at(folder), entry.name)).size ?? 0) : 0;
          return { name: entry.name, kind, size };
        });
      } catch {
        return []; // not allowed to read it, or gone since
      }
    },
    text: (file, bytes) => {
      if (!['file', 'link'].includes(look(file) ?? '') || !fs.statSync(at(file)).isFile()) return undefined;
      let descriptor: number | undefined;
      try {
        descriptor = fs.openSync(at(file), 'r');
        const buffer = Buffer.alloc(bytes);
        return buffer.toString('utf8', 0, fs.readSync(descriptor, buffer, 0, bytes, 0));
      } catch {
        return undefined;
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
    },
  };
}

function kindOf(entry: fs.Dirent | fs.Stats): FolderEntry['kind'] {
  if (entry.isSymbolicLink()) return 'link';
  if (entry.isDirectory()) return 'folder';
  return entry.isFile() ? 'file' : 'other';
}
