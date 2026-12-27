/*
 * For run-to-end.spec.ts, which loads it before `appliance`: in the place of two
 * commands, some that wait for what does not keep a program running.
 */
import { plugin } from 'bun';

const COMMANDS = `
  import * as net from 'node:net';
  const { subtle } = crypto;
  const data = new Uint8Array(32);
  const HMAC = { name: 'HMAC', hash: 'SHA-256' };
  const before = {
    timer: () => new Promise((resolve) => setTimeout(resolve, 1)),
    server: () => new Promise((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => server.close(resolve));
    }),
    input: async () => { for await (const chunk of process.stdin); },
  };
  export async function command(what) {
    if (what === 'nothing') await new Promise(() => {});
    if (what === 'failure') await before.timer().then(() => { throw new Error('it failed'); });
    if (what === 'exit') process.exit(0);
    await before[what]();
    await subtle.digest('SHA-256', data);
    const key = await subtle.importKey('raw', data, HMAC, false, ['sign', 'verify']);
    console.log('finished', await subtle.verify('HMAC', key, await subtle.sign('HMAC', key, data), data));
  }
`;
const RUNTIME = `export const runRuntimeSearch = ([what]) => command(what);`;
const OTHER = `
  import { Command } from 'commander';
  new Command().argument('<what>').action(command).parse(process.argv);
`;

plugin({
  name: 'commands',
  setup(build) {
    const replace = (filter, end) => build.onLoad({ filter }, () => ({ contents: COMMANDS + end, loader: 'js' }));
    replace(/appliance-runtime-search\.ts$/, RUNTIME);
    replace(/appliance-whoami\.ts$/, OTHER);
  },
});
