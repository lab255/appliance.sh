// Loads the Vite page the way a browser does (index, then every module over at
// most 6 kept-alive connections), then checks that an edit inside the VM
// arrives over the live-reload WebSocket.
// Usage: node preview.mjs <port> <label> [command that edits src/m7.js ...]
import { spawn } from 'node:child_process';
import http from 'node:http';

const [port, , ...edit] = process.argv.slice(2);
const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
const get = (path) =>
  new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path, agent }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.on('end', () => {
        const body = Buffer.concat(parts).toString();
        if (response.statusCode === 200) resolve(body);
        else reject(new Error(`${path}: ${response.statusCode}`));
      });
    });
    request.setTimeout(20_000, () => request.destroy(new Error(`${path}: no answer in 20 s`)));
    request.on('error', reject);
  });

const begun = performance.now();
const page = await get('/');
if (!page.includes('/src/main.js')) throw new Error('not our page');
const client = await get('/@vite/client');
const main = await get('/src/main.js');
const first = performance.now() - begun;
const modules = [...main.matchAll(/"(\/src\/m\d+\.js[^"]*)"/g)].map((match) => match[1]);
if (modules.length !== 300) throw new Error(`expected 300 modules, found ${modules.length}`);
const bodies = await Promise.all(modules.map(get));
const wrong = bodies.filter((body, i) => !body.includes(`export const id = ${i + 1};`)).length;
if (wrong) throw new Error(`${wrong} modules have the wrong content`);
const loaded = performance.now() - begun;

console.log(`page and 300 modules in ${Math.round(loaded)} ms (first 3 files ${Math.round(first)} ms)`);

let live = 'not tested';
if (edit.length) {
  const token = client.match(/wsToken = "([^"]+)"/)?.[1] ?? '';
  const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, 'vite-hmr');
  live = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no live-reload message in 20 s')), 20_000);
    let edited = 0;
    socket.onerror = () => reject(new Error('WebSocket failed'));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'connected') {
        edited = performance.now();
        spawn(edit[0], edit.slice(1), { stdio: 'ignore' });
      } else if (message.type === 'update' && message.updates.some((update) => update.path.includes('m7.js'))) {
        clearTimeout(timer);
        resolve(`${Math.round(performance.now() - edited)} ms after starting the edit command`);
      }
    };
  });
  socket.close();
}
console.log(
  `page and 300 modules in ${Math.round(loaded)} ms (first 3 files ${Math.round(first)} ms); live reload ${live}`
);
process.exit(0);
