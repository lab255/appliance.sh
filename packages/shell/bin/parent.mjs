/** Calls `gone` once the program `pid`, which started this one, has ended. */
export function whenGone(pid, gone) {
  const isThere = () => {
    try {
      // Another process takes over those that are left. Windows keeps the number.
      return process.ppid === pid && process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const timer = setInterval(() => {
    if (isThere()) return;
    clearInterval(timer);
    gone();
  }, 1000);
}
