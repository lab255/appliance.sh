import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { getFile, putFile } from './vm-files.js';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));

/** A stand-in for the VM's port agent, with the same replies. */
async function agent(files: Map<string, Buffer>, cut = 0): Promise<{ dir: string; socket: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmf-'));
  // Windows has named pipes where others have socket files.
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 's');
  const server = net.createServer((client) => {
    let seen = Buffer.alloc(0);
    let done = false;
    client.on('data', (chunk) => {
      if (done) return;
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf(10);
      if (end < 0) return;
      const [verb, name, size] = seen.subarray(0, end).toString().split(' ');
      const body = seen.subarray(end + 1);
      if (verb === 'put' && body.length >= Number(size)) {
        done = true;
        files.set(name!, body);
        client.end(`ok ${size}\n`);
      }
      if (verb === 'get') {
        done = true;
        const file = files.get(name!);
        if (!file) return void client.end('no\n');
        client.write(`ok ${file.length}\n`);
        client.end(file.subarray(0, file.length - cut));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(() => (server.close(), fs.rmSync(dir, { recursive: true, force: true })));
  return { dir, socket };
}

it('copies files both ways byte for byte, empty ones included', async () => {
  const files = new Map<string, Buffer>();
  const { dir, socket } = await agent(files);
  for (const size of [0, 300_001]) {
    // Every byte value, newlines among them.
    const data = Buffer.from(Array.from({ length: size }, (_, i) => i % 256));
    fs.writeFileSync(path.join(dir, 'in'), data);
    await putFile('vm', path.join(dir, 'in'), 'a.tar', socket);
    expect(files.get('a.tar')!.equals(data)).toBe(true);
    await getFile('vm', 'a.tar', path.join(dir, 'out'), socket);
    expect(fs.readFileSync(path.join(dir, 'out')).equals(data)).toBe(true);
  }
});

it('says so when a file is missing, cut short, or badly named', async () => {
  const { dir, socket } = await agent(new Map([['a', Buffer.alloc(50_000)]]), 10);
  const out = path.join(dir, 'out');
  await expect(getFile('vm', 'b', out, socket)).rejects.toThrow("no file 'b'");
  await expect(getFile('vm', 'a', out, socket)).rejects.toThrow('stopped early (49990 of 50000 bytes)');
  expect(fs.existsSync(out)).toBe(false);
  await expect(getFile('vm', '../a', out, socket)).rejects.toThrow('cannot name a file');
  await expect(getFile('vm', 'a', out, path.join(dir, 'none'))).rejects.toThrow('cannot copy files');
});
