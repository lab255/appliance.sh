import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundledEngine, engineMissing, engineOfApp, installEngine } from './engine-binary.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-binary-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): string {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe('bundledEngine', () => {
  // The path of a macOS app has forward slashes.
  it.skipIf(process.platform === 'win32')('finds the engine in the macOS app', () => {
    const engine = write('Appliance.app/Contents/Resources/vm-bin/appliance-vm', 'engine');
    const cli = write('Appliance.app/Contents/MacOS/appliance', 'cli');
    expect(bundledEngine(cli, 'darwin')).toBe(engine);
  });

  it('finds the engine next to the CLI on Windows', () => {
    const engine = write('Appliance/vm-bin/appliance-vm.exe', 'engine');
    const cli = write('Appliance/appliance.exe', 'cli');
    expect(bundledEngine(cli, 'win32')).toBe(engine);
  });

  it('finds none for a CLI that is not part of the app', () => {
    write('Appliance.app/Contents/Resources/vm-bin/appliance-vm', 'engine');
    expect(bundledEngine(write('bin/appliance', 'cli'), 'darwin')).toBeNull();
    expect(bundledEngine(write('npm/appliance-bin.exe', 'cli'), 'win32')).toBeNull();
    expect(bundledEngine(write('win/appliance.exe', 'cli'), 'win32')).toBeNull();
    expect(bundledEngine(write('usr/appliance', 'cli'), 'linux')).toBeNull();
  });
});

describe('installEngine', () => {
  const folder = () => fs.readdirSync(path.join(root, 'home/bin'));

  it('installs a missing engine as a program', () => {
    const source = write('app/appliance-vm', 'new');
    const destination = path.join(root, 'home/bin/appliance-vm');
    expect(installEngine(source, destination, true)).toBe(true);
    expect(fs.readFileSync(destination, 'utf8')).toBe('new');
    if (process.platform !== 'win32') expect(fs.statSync(destination).mode & 0o777).toBe(0o755);
    expect(folder()).toEqual(['appliance-vm']);
  });

  it('replaces another version with a new file, so that a running VM keeps the old one', () => {
    const source = write('app/appliance-vm', 'new');
    const destination = write('home/bin/appliance-vm', 'old');
    const running = fs.openSync(destination, 'r');
    try {
      const installed = installEngine(source, destination, true);
      expect(fs.readFileSync(running, 'utf8')).toBe('old');
      // Windows does not replace a file that is in use.
      if (process.platform !== 'win32') expect(installed).toBe(true);
      expect(fs.readFileSync(destination, 'utf8')).toBe(installed ? 'new' : 'old');
    } finally {
      fs.closeSync(running);
    }
    expect(folder()).toEqual(['appliance-vm']);
  });

  it('leaves the same version alone', () => {
    const source = write('app/appliance-vm', 'same');
    const destination = write('home/bin/appliance-vm', 'same');
    const before = fs.statSync(destination).ino;
    expect(installEngine(source, destination, true)).toBe(true);
    expect(fs.statSync(destination).ino).toBe(before);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'uses the engine of the app when there is no access to the shared folder',
    () => {
      const source = write('app/appliance-vm', 'new');
      const destination = write('home/bin/appliance-vm', 'old');
      fs.chmodSync(path.dirname(destination), 0o600);
      try {
        for (const platform of ['win32', 'darwin'] as const) {
          expect(engineOfApp(source, destination, platform)).toBe(source);
        }
      } finally {
        fs.chmodSync(path.dirname(destination), 0o700);
      }
    }
  );

  it('keeps the old engine and leaves no file behind when it cannot replace it', () => {
    const source = write('app/appliance-vm', 'new');
    // A folder in the place of the engine can't be replaced by a file.
    write('home/bin/appliance-vm/file', 'old');
    expect(installEngine(source, path.join(root, 'home/bin/appliance-vm'), true)).toBe(false);
    expect(folder()).toEqual(['appliance-vm']);
  });
});

describe('engineOfApp', () => {
  const managed = () => path.join(root, 'home/bin/appliance-vm');

  it('on macOS runs the engine of its own app, and never replaces the shared one', () => {
    const old = write('Old.app/appliance-vm', 'old');
    const newer = write('home/bin/appliance-vm', 'newer');
    expect(engineOfApp(old, newer, 'darwin')).toBe(old);
    expect(fs.readFileSync(newer, 'utf8')).toBe('newer');
    expect(fs.readdirSync(path.dirname(newer))).toEqual(['appliance-vm']);
  });

  it('on macOS adds the shared engine when there is none, for the app', () => {
    const engine = write('Appliance.app/appliance-vm', 'engine');
    expect(engineOfApp(engine, managed(), 'darwin')).toBe(engine);
    expect(fs.readFileSync(managed(), 'utf8')).toBe('engine');
    expect(fs.readdirSync(path.dirname(managed()))).toEqual(['appliance-vm']);
  });

  it('on Windows runs the shared engine after it was updated', () => {
    const engine = write('Appliance/appliance-vm', 'new');
    write('home/bin/appliance-vm', 'old');
    expect(engineOfApp(engine, managed(), 'win32')).toBe(managed());
    expect(fs.readFileSync(managed(), 'utf8')).toBe('new');
  });

  it('on Windows runs the engine of the app while the shared one is in use, and tries again', () => {
    const engine = write('Appliance/appliance-vm', 'new');
    write('home/bin/appliance-vm/in-use', 'old');
    expect(engineOfApp(engine, managed(), 'win32')).toBe(engine);
    fs.rmSync(managed(), { recursive: true });
    expect(engineOfApp(engine, managed(), 'win32')).toBe(managed());
  });
});

describe('engineMissing', () => {
  it('names the desktop app where it has the engine', () => {
    expect(engineMissing('darwin')).toContain('desktop app');
    expect(engineMissing('win32')).toContain('desktop app');
    expect(engineMissing('linux')).toMatch(/^VMs do not run on Linux yet/);
  });
});
