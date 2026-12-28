import { afterEach } from 'vitest';

// Some tests start many programs and wait for each without a pause. Then this
// process can't take the answers of Vitest, and after a minute Vitest fails with
// `Timeout calling "onTaskUpdate"`, although every test passed. So there is a short
// pause after each test. A test may replace the timers, so this keeps the real one.
const { setImmediate } = globalThis;
afterEach(() => new Promise((resolve) => setImmediate(resolve)));
