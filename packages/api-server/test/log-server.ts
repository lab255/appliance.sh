import express from 'express';
import type { AddressInfo } from 'node:net';
import { podLogsRoutes } from '../src/routes/workloads';

// The route for logs as a server of its own, for `log-follow.spec.ts`. Run as
// a program, it prints its port.
export function logServer() {
  const app = express();
  // In the real server, checking the key takes a moment.
  app.use((_req, _res, next) => void setTimeout(next, 5));
  app.use('/pods', podLogsRoutes);
  return app.listen(0, '127.0.0.1');
}

if (process.env.LOG_SERVER) {
  const server = logServer();
  server.on('listening', () => console.log(`port ${(server.address() as AddressInfo).port}`));
}
