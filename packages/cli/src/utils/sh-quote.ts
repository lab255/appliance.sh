/** POSIX-single-quote a token for safe embedding in an `sh -c` command.
 *  Wraps in single quotes and rewrites any embedded single quote as the
 *  classic `'\''` sequence (close-quote, escaped quote, reopen) so the
 *  token can neither be split on whitespace nor break out of the quoting
 *  — and so a wrapper that itself single-quotes the whole line (runAgent →
 *  `tmux new-session`) nests correctly. */
export function shQuote(token: string): string {
  return `'${token.replace(/'/g, `'\\''`)}'`;
}
