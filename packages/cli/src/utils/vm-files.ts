import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { vmDir } from './sandbox.js';

// Files in and out of a development VM. The shell cannot carry them (it
// is a terminal, and rewrites what passes through), so they go over the
// VM's port agent, by way of one folder in the VM: `/persist/transfer`.

export const TRANSFER_DIR = '/persist/transfer';

const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Copy a file into the VM's transfer folder as `name`. */
export async function putFile(vm: string, source: string, name: string, socket = agentSocket(vm)): Promise<void> {
  const size = fs.statSync(source).size;
  const agent = await dial(vm, socket, `put ${checked(name)} ${size}`);
  try {
    const answer = firstLine(agent);
    // The agent replies once it has every byte. `end: false` keeps the
    // connection open to hear it.
    await Promise.all([pipeline(fs.createReadStream(source), agent, { end: false }), answer]);
    if ((await answer).line !== `ok ${size}`) throw new Error(`VM '${vm}' did not accept the file.`);
  } finally {
    agent.destroy();
  }
}

/** Copy `name` out of the VM's transfer folder. */
export async function getFile(vm: string, name: string, destination: string, socket = agentSocket(vm)): Promise<void> {
  const agent = await dial(vm, socket, `get ${checked(name)}`);
  const { line, rest } = await firstLine(agent);
  const size = Number(/^ok (\d+)$/.exec(line)?.[1] ?? Number.NaN);
  if (!Number.isSafeInteger(size)) {
    agent.destroy();
    throw new Error(`VM '${vm}' has no file '${name}' to copy out.`);
  }
  if (rest.length) agent.unshift(rest);
  const file = fs.createWriteStream(destination);
  // `untilSize` can wait for the VM just then, and nothing else would end that.
  file.once('error', () => agent.destroy());
  await pipeline(untilSize(agent, size), file);
  const received = fs.statSync(destination).size;
  if (received !== size) {
    fs.rmSync(destination, { force: true });
    throw new Error(`Copying '${name}' out of VM '${vm}' stopped early (${received} of ${size} bytes).`);
  }
}

/** What comes until there is all of it. The VM can take half a minute to close
 *  the connection after the last byte. Leaving the loop closes it. */
async function* untilSize(agent: net.Socket, size: number): AsyncGenerator<Buffer> {
  let received = 0;
  if (size === 0) agent.destroy();
  else
    for await (const chunk of agent) {
      yield chunk;
      received += chunk.length;
      if (received >= size) return;
    }
}

const agentSocket = (vm: string): string => path.join(vmDir(vm), 'ports.sock');

function checked(name: string): string {
  if (!NAME.test(name)) throw new Error(`'${name}' cannot name a file to copy.`);
  return name;
}

function dial(vm: string, socket: string, request: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const agent = net.connect(socket);
    agent.once('error', () =>
      reject(new Error(`VM '${vm}' cannot copy files. Start it with an up-to-date engine and development tools on.`))
    );
    agent.once('connect', () => {
      agent.removeAllListeners('error');
      agent.write(`${request}\n`);
      resolve(agent);
    });
  });
}

function firstLine(agent: net.Socket): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let seen = Buffer.alloc(0);
    const settle = (finish: () => void): void => {
      agent.off('data', read);
      agent.off('error', failed);
      agent.off('close', closed);
      finish();
    };
    const failed = (error: Error): void => settle(() => reject(error));
    const closed = (): void => settle(() => reject(new Error('The VM closed the connection before answering.')));
    const read = (chunk: Buffer): void => {
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf(10);
      if (end < 0 && seen.length < 4096) return;
      agent.pause();
      settle(() =>
        resolve({ line: seen.subarray(0, Math.max(end, 0)).toString('utf8'), rest: seen.subarray(end + 1) })
      );
    };
    agent.on('data', read);
    agent.on('error', failed);
    agent.on('close', closed);
  });
}
