import { spawnSync } from 'node:child_process';

/** WSL prints UTF-16, or UTF-8 if WSL_UTF8 is set. Only UTF-16 has a NUL in each line. */
function decode(bytes) {
  return new TextDecoder(bytes.includes(0) ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes);
}

function ask(program, args, read, understand) {
  const { status, stdout, stderr, error } = spawnSync(program, args, { timeout: 60_000 });
  if (error) throw error;
  const lines = read(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const found = understand(lines, status);
  if (found) return found.sort();
  const said = [...lines, stderr.toString('latin1').replaceAll('\0', '')].join('\n').slice(0, 1000);
  throw new Error(`${program} ${args.join(' ')} ended with ${status}, and its answer is not understood: ${said}`);
}

/**
 * The distros and saved keys of whoever uses this computer. If one of the
 * answers is not understood, this throws: nobody knows what is there then.
 */
export function others() {
  return {
    distros: ask('wsl.exe', ['--list', '--all', '--quiet'], decode, (lines, status) => {
      // Some versions fail if there is none.
      if (status !== 0) return lines[0]?.includes('has no installed distributions') && [];
      return lines.every((line) => /^[\w.-]+$/.test(line)) && lines;
    }),
    // Whatever the language: each has its kind and "target=", and if there is
    // none, the word for that is between stars.
    keys: ask(
      'cmdkey.exe',
      ['/list'],
      (bytes) => bytes.toString('latin1'),
      (lines, status) =>
        status === 0 &&
        lines.some((line) => /:\w+=/.test(line) || /^\*.+\*$/.test(line)) &&
        lines.filter((line) => /appliance/i.test(line))
    ),
  };
}
