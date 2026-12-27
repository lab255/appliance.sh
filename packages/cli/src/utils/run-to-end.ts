import { Command } from 'commander';

/*
 * A program ends when nothing is left that could wake it, also in the middle of
 * a command, and then with exit code 0.
 */

let unfinished = 0;

/** Counts `work` as a command that has to come to its end. */
export function mustFinish<T>(work: Promise<T>): Promise<T> {
  unfinished += 1;
  return work.finally(() => (unfinished -= 1));
}

/** For all commands: they run to their end, or the program says that they did not. */
export function runCommandsToTheirEnd(): void {
  keepRunningForWebCrypto();

  const { action } = Command.prototype;
  Command.prototype.action = function (run) {
    return action.call(this, function (this: Command, ...args) {
      const result = run.apply(this, args);
      return result instanceof Promise ? mustFinish(result) : result;
    });
  };

  // Not for a command that ends the program itself.
  process.on('beforeExit', () => {
    if (!unfinished) return;
    unfinished = 0;
    console.error('This command ended before it was finished.');
    process.exitCode ||= 1;
  });
}

type Compute = (...args: unknown[]) => Promise<unknown>;

/** Bun does not count what WebCrypto still works on as something that can wake the program. */
function keepRunningForWebCrypto(): void {
  const subtle = SubtleCrypto.prototype as unknown as Record<string, Compute>;
  for (const name of ['digest', 'importKey', 'sign', 'verify']) {
    const compute = subtle[name];
    subtle[name] = function (this: SubtleCrypto, ...args) {
      const isWorking = setInterval(() => {}, 1000);
      return compute.apply(this, args).finally(() => clearInterval(isWorking));
    };
  }
}
