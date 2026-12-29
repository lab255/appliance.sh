import { words } from './words.ts';

/** What a spawn failure means to someone who has not read the code. */
export function spawnProblem(error: NodeJS.ErrnoException): string {
  return error.code === 'ENOENT' ? words.states.noCommand : error.message;
}
