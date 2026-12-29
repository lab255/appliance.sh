// Writes down the free memory and disk and the load of a Windows CI machine
// every three seconds, until the job ends. Now and then such a machine freezes
// while VMs run, and its log is gone then. What the workflow has uploaded stays.
//
//   node windows-machine-data.mjs <file>
import { spawn } from 'node:child_process';
import { appendFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';

const [file, stay] = process.argv.slice(2);
if (!stay) {
  // The step ends, and this goes on beside the next ones.
  spawn(process.execPath, [import.meta.filename, file, 'stay'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
} else {
  const gigabytes = (bytes) => (bytes / 1e9).toFixed(1);
  const free = (drive) => {
    try {
      const { bavail, bsize } = statfsSync(drive);
      return gigabytes(bavail * bsize);
    } catch {
      return '-';
    }
  };
  const times = () =>
    cpus().reduce(
      ([idle, all], { times: each }) => [
        idle + each.idle,
        all + Object.values(each).reduce((sum, time) => sum + time, 0),
      ],
      [0, 0]
    );
  let before = times();
  const line = () => {
    const now = times();
    const busy = Math.round(100 * (1 - (now[0] - before[0]) / (now[1] - before[1] || 1)));
    before = now;
    const words = [new Date().toISOString(), gigabytes(freemem()), free('C:\\'), free('D:\\'), busy];
    appendFileSync(file, `${words.join('\t')}\n`);
  };
  appendFileSync(file, `time\tfree memory of ${gigabytes(totalmem())} GB\tfree on C:\tfree on D:\tCPU busy %\n`);
  setInterval(line, 3000);
}
