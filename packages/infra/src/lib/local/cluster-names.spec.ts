import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { ApplianceBaseType, type ApplianceBaseConfig } from '@appliance.sh/sdk';
import { LocalContainerDeploymentService } from './LocalContainerDeploymentService';

/** A stand-in for the cluster that notes what it is asked for. */
let cluster: Server;
let asked: string[];
let service: LocalContainerDeploymentService;

beforeEach(async () => {
  asked = [];
  cluster = createServer((req, res) => {
    asked.push(req.url!);
    const log = req.url!.includes('/log');
    res.setHeader('content-type', log ? 'text/plain' : 'application/json');
    res.end(log ? 'line\n' : JSON.stringify({ items: [] }));
  });
  await new Promise<void>((done) => cluster.listen(0, '127.0.0.1', done));
  service = new LocalContainerDeploymentService({
    type: ApplianceBaseType.ApplianceKubernetes,
    name: 'test',
    kubernetes: {
      server: `http://127.0.0.1:${(cluster.address() as AddressInfo).port}`,
      token: 't',
      namespace: 'apps',
    },
  } as unknown as ApplianceBaseConfig);
});

afterEach(() => new Promise((done) => cluster.close(done)));

type LogOptions = { container?: string; namespace?: string };
const reads: [string, (pod: string, opts?: LogOptions) => Promise<unknown>][] = [
  ['getPodLogs', (pod, opts) => service.getPodLogs(pod, opts)],
  [
    'streamPodLogs',
    (pod, opts) =>
      service.streamPodLogs(pod, new PassThrough().resume(), { ...opts, signal: new AbortController().signal }),
  ],
];

describe.each(reads)('%s', (_, read) => {
  it('asks for the log of the pod, in the namespace of the apps', async () => {
    await read('web-prod-6d5f.a1');
    await read('web-prod-6d5f', { container: 'app', namespace: 'apps' });
    expect(asked.map((url) => url.split('?')[0])).toEqual([
      '/api/v1/namespaces/apps/pods/web-prod-6d5f.a1/log',
      '/api/v1/namespaces/apps/pods/web-prod-6d5f/log',
    ]);
  });

  it.each([
    '',
    '.',
    '..',
    'a/b',
    '../services/a',
    '../services/a?',
    'a?b',
    'a#b',
    'a%2fb',
    'a b',
    'A',
    '-a',
    'a..b',
    'a\n',
  ])('does not ask for a pod named %j', async (pod) => {
    await expect(read(pod)).rejects.toMatchObject({ code: 400 });
    expect(asked).toEqual([]);
  });

  it('takes names as long as the cluster does', async () => {
    await read('a'.repeat(253));
    await expect(read('a'.repeat(254))).rejects.toMatchObject({ code: 400 });
    await expect(read('a', { container: 'a'.repeat(64) })).rejects.toMatchObject({ code: 400 });
    await expect(read('a', { container: 'a/b' })).rejects.toMatchObject({ code: 400 });
  });

  it('reads no other namespace', async () => {
    await expect(read('a', { namespace: 'kube-system' })).rejects.toMatchObject({ code: 403 });
    await expect(read('a', { namespace: '../a' })).rejects.toMatchObject({ code: 400 });
    expect(asked).toEqual([]);
  });
});

describe('listWorkloads', () => {
  it('lists the namespace of the apps only', async () => {
    await service.listWorkloads();
    await service.listWorkloads({ namespace: 'apps' });
    expect(new Set(asked.map((url) => url.split('/namespaces/')[1]!.split('/')[0]))).toEqual(new Set(['apps']));
    expect(asked).toHaveLength(6);
    await expect(service.listWorkloads({ namespace: 'kube-system' })).rejects.toMatchObject({ code: 403 });
    expect(asked).toHaveLength(6);
  });
});
