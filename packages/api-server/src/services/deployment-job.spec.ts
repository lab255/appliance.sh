import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeploymentAction,
  DeploymentStatus,
  EnvironmentStatus,
  signRequest,
  type ApiKeyCreateResponse,
  type Deployment,
  type Environment,
} from '@appliance.sh/sdk';

const box = vi.hoisted(() => ({ storage: null as unknown }));
vi.mock('./storage.service', async (original) => ({
  ...(await original<object>()),
  getStorageService: () => box.storage,
}));

const infra = vi.hoisted(() => ({ deploy: vi.fn(), destroy: vi.fn(), refresh: vi.fn() }));
vi.mock('@appliance.sh/infra', () => ({ createApplianceDeploymentService: () => infra }));

import { createApp } from '../app';
import { memoryS3Store } from '../../test/s3-memory';
import { logger } from '../logger';
import { apiKeyService } from './api-key.service';
import { buildUploadService } from './build-upload.service';
import { storeDeploymentJob } from './deployment-job.service';
import type { WorkerEvent } from './deployment-executor.service';
import { environmentService } from './environment.service';
import { FilesystemObjectStore } from './filesystem-object-store';
import { projectService } from './project.service';
import { StorageService } from './storage.service';

const BASE = {
  type: 'appliance-base-aws-public',
  name: 'prod',
  stateBackendUrl: 's3://state',
  aws: { region: 'us-east-1', zoneId: 'Z1', dataBucketName: 'data' },
};

async function listen(mode: 'server' | 'worker'): Promise<{ server: Server; url: string }> {
  const server = createServer(createApp(mode));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe.each(['file store', 'S3 store'] as const)('deployment jobs with the %s', (kind) => {
  let folder: string;
  let storage: StorageService;
  let api: { server: Server; url: string };
  let worker: { server: Server; url: string };
  let admin: ApiKeyCreateResponse;
  let member: ApiKeyCreateResponse;
  let other: ApiKeyCreateResponse;
  let web: Environment;
  let system: Environment;
  let buildId: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    const done = { ok: true, idempotentNoop: false, message: 'done' };
    for (const action of [infra.deploy, infra.destroy, infra.refresh]) {
      action.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return done;
      });
    }
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
    vi.stubEnv('APPLIANCE_BASE_CONFIG', JSON.stringify(BASE));
    folder = mkdtempSync(join(tmpdir(), 'deployment-job-'));
    storage = new StorageService(kind === 'file store' ? new FilesystemObjectStore(folder) : memoryS3Store());
    box.storage = storage;
    [api, worker] = await Promise.all([listen('server'), listen('worker')]);
    vi.stubEnv('WORKER_URL', worker.url);

    admin = await apiKeyService.create('a', 'admin');
    member = await apiKeyService.create('b', 'member');
    other = await apiKeyService.create('c', 'member');
    const project = await projectService.create({ name: 'web' });
    web = await environmentService.create({ name: 'prod', projectId: project.id }, 'web');
    ({ buildId } = await buildUploadService.createRemoteImage('registry.example/web@sha256:0'));
    const own = await projectService.create({ name: 'api' });
    system = await environmentService.create({ name: 'server', projectId: own.id }, 'api');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all([api, worker].map(({ server }) => new Promise((done) => server.close(done))));
    rmSync(folder, { recursive: true, force: true });
  });

  async function send(key: ApiKeyCreateResponse, method: string, url: string, value?: unknown) {
    const body = value === undefined ? undefined : JSON.stringify(value);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const signed = await signRequest({ keyId: key.id, secret: key.secret }, { method, url, headers, body });
    const response = await fetch(url, { method, headers: { ...headers, ...signed }, body });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }
  const toWorker = (key: ApiKeyCreateResponse, job: unknown) =>
    send(key, 'POST', `${worker.url}/api/internal/jobs/deployment`, job);
  const record = (id: string) => storage.get<Deployment>('deployments', id);
  const job = (id: string) => storage.get('deployment-jobs', id);

  /** A deployment that waits for its worker, and the message for it. */
  async function waiting(action = DeploymentAction.Deploy, id = 'deployment_1'): Promise<WorkerEvent> {
    await storage.set('deployments', id, {
      id,
      environmentId: web.id,
      projectId: web.projectId,
      action,
      buildId,
      status: DeploymentStatus.Pending,
      startedAt: new Date().toISOString(),
    });
    return {
      deploymentId: id,
      input: { environmentId: web.id, action, buildId, environment: { FROM: 'job' } },
      metadata: {
        projectId: web.projectId,
        projectName: 'web',
        environmentId: web.id,
        environmentName: 'prod',
        deploymentId: id,
        stackName: 'web-prod',
      },
    };
  }

  it('run from the server through the worker, for deploy and destroy', async () => {
    await send(member, 'PUT', `${api.url}/api/v1/projects/${web.projectId}/environments/${web.id}/env`, {
      variables: { STORED: 'yes' },
    });
    for (const action of [DeploymentAction.Deploy, DeploymentAction.Destroy]) {
      const started = await send(member, 'POST', `${api.url}/api/v1/deployments`, {
        environmentId: web.id,
        action,
        ...(action === DeploymentAction.Deploy ? { buildId, environment: { SENT: 'yes' } } : {}),
      });
      expect(started.body.environment).toBeUndefined();
      expect(started.status).toBe(201);
      await vi.waitFor(async () => expect((await record(started.body.id))?.status).toBe(DeploymentStatus.Succeeded));
      expect(await job(started.body.id)).toBeNull();
    }
    expect(infra.deploy).toHaveBeenCalledTimes(1);
    expect(infra.deploy.mock.calls[0]![0]).toBe('web-prod');
    expect(infra.deploy.mock.calls[0]![2]).toMatchObject({ environment: { STORED: 'yes', SENT: 'yes' } });
    expect(infra.destroy).toHaveBeenCalledTimes(1);
    expect(infra.destroy.mock.calls[0]![0]).toBe('web-prod');
  });

  it('take what to do from storage, not from the message', async () => {
    const event = await waiting(DeploymentAction.Destroy);
    await storeDeploymentJob(event, member.id);
    const sent = {
      ...event,
      input: { ...event.input, action: DeploymentAction.Deploy, environmentId: system.id },
      metadata: { ...event.metadata, projectName: 'api', environmentName: 'server', stackName: 'api-server' },
      tenantId: 'another',
    };
    expect((await toWorker(member, sent)).status).toBe(200);
    expect(infra.deploy).not.toHaveBeenCalled();
    expect(infra.destroy).toHaveBeenCalledTimes(1);
    expect(infra.destroy.mock.calls[0]!.slice(0, 2)).toEqual(['web-prod', web.projectId]);
    expect((await environmentService.get(system.id))?.status).toBe(EnvironmentStatus.Pending);
  });

  it('belong to the key the deployment was started with', async () => {
    const event = await waiting();
    await storeDeploymentJob(event, member.id);
    for (const key of [other, admin]) expect((await toWorker(key, event)).status).toBe(403);
    expect((await record(event.deploymentId))?.status).toBe(DeploymentStatus.Pending);
    expect(infra.deploy).not.toHaveBeenCalled();
    expect((await toWorker(member, { deploymentId: event.deploymentId })).status).toBe(200);
    expect(infra.deploy).toHaveBeenCalledTimes(1);
    expect(infra.deploy.mock.calls[0]![2]).toMatchObject({ environment: { FROM: 'job' } });
  });

  it.each([DeploymentAction.Deploy, DeploymentAction.Destroy])(
    'run once when sent several times: %s',
    async (action) => {
      const event = await waiting(action);
      await storeDeploymentJob(event, admin.id);
      const answers = await Promise.all(Array.from({ length: 8 }, () => toWorker(admin, event)));
      expect(answers.map(({ status }) => status)).toEqual(Array(8).fill(200));
      expect(infra.deploy.mock.calls.length + infra.destroy.mock.calls.length).toBe(1);
      expect((await toWorker(admin, event)).status).toBe(200);
      expect(infra.deploy.mock.calls.length + infra.destroy.mock.calls.length).toBe(1);
      expect((await record(event.deploymentId))?.status).toBe(DeploymentStatus.Succeeded);
    }
  );

  it('of a server that stores none are accepted from an admin, for the stored environment', async () => {
    const event = await waiting();
    const sent = { ...event, metadata: { ...event.metadata, stackName: 'api-server' } };
    const warn = vi.spyOn(logger, 'warn');
    expect((await toWorker(admin, sent)).status).toBe(200);
    expect(infra.deploy.mock.calls[0]![0]).toBe('web-prod');
    expect(warn.mock.calls).toEqual([
      ['deployment job of an earlier server accepted from an admin', { deploymentId: event.deploymentId }],
    ]);
  });

  it('of a server that stores none end for everyone else', async () => {
    const event = await waiting();
    expect((await toWorker(member, event)).status).toBe(403);
    expect(await record(event.deploymentId)).toMatchObject({
      status: DeploymentStatus.Failed,
      message: 'The server was being updated when this started. Start it again.',
    });
    expect((await environmentService.get(web.id))?.status).toBe(EnvironmentStatus.Failed);
    expect(infra.deploy).not.toHaveBeenCalled();
  });

  it('end when the environment is gone, and need a deployment', async () => {
    const event = await waiting();
    await storeDeploymentJob(event, member.id);
    await environmentService.delete(web.id);
    expect((await toWorker(member, event)).status).toBe(409);
    expect((await record(event.deploymentId))?.status).toBe(DeploymentStatus.Failed);
    for (const deploymentId of ['deployment_2', `../environments/${system.id}`]) {
      expect((await toWorker(member, { ...event, deploymentId })).status).toBe(404);
    }
    expect(infra.deploy).not.toHaveBeenCalled();
  });

  it('for the environments of the installation need an admin', async () => {
    const path = `${api.url}/api/v1/projects/${system.projectId}`;
    const tries = (key: ApiKeyCreateResponse) => [
      ...Object.values(DeploymentAction).map((action) =>
        send(key, 'POST', `${api.url}/api/v1/deployments`, { environmentId: system.id, action })
      ),
      send(key, 'PUT', `${path}/environments/${system.id}/env`, { variables: { A: 'b' } }),
      send(key, 'DELETE', `${path}/environments/${system.id}/env/A`),
      send(key, 'DELETE', `${path}/environments/${system.id}`),
      send(key, 'DELETE', path),
    ];
    for (const { status } of await Promise.all(tries(member))) expect(status).toBe(403);
    expect(await environmentService.get(system.id)).toMatchObject({ status: EnvironmentStatus.Pending });
    expect(infra.deploy).not.toHaveBeenCalled();

    const started = await send(admin, 'POST', `${api.url}/api/v1/deployments`, {
      environmentId: system.id,
      action: DeploymentAction.Deploy,
    });
    expect(started.status).toBe(201);
    expect((await send(member, 'POST', `${api.url}/api/v1/deployments/${started.body.id}/cancel`, {})).status).toBe(
      403
    );
    await vi.waitFor(async () => expect((await record(started.body.id))?.status).toBe(DeploymentStatus.Succeeded));
  });

  describe('for the names of the installation', () => {
    const { zoneId: _zone, ...aws } = BASE.aws;
    const systemRoleArns = { apiServer: 'arn:aws:iam::1:role/server', worker: 'arn:aws:iam::1:role/worker' };
    const install = (provisioner?: string) =>
      vi.stubEnv('APPLIANCE_BASE_CONFIG', JSON.stringify({ ...BASE, provisioner, aws: { ...aws, systemRoleArns } }));
    const projects = () => `${api.url}/api/v1/projects`;
    const deploy = (key: ApiKeyCreateResponse, environmentId: string) =>
      send(key, 'POST', `${api.url}/api/v1/deployments`, {
        environmentId,
        action: DeploymentAction.Deploy,
        buildId,
      });
    const ended = (id: string) =>
      vi.waitFor(async () => expect((await record(id))?.status).toBe(DeploymentStatus.Succeeded));

    it('run with the role of the installation when its admin updates it', async () => {
      install();
      const own = await environmentService.create({ name: 'worker', projectId: system.projectId }, 'api');
      for (const { id } of [own, system]) await ended((await deploy(admin, id)).body.id);
      expect(infra.deploy.mock.calls.map(([stack, , build]) => [stack, build.lambdaRoleArn])).toEqual([
        ['api-worker', systemRoleArns.worker],
        ['api-server', systemRoleArns.apiServer],
      ]);
      const event = await waiting(DeploymentAction.Deploy, 'deployment_9');
      await storage.set('deployments', event.deploymentId, {
        ...(await record(event.deploymentId))!,
        environmentId: system.id,
      });
      expect((await toWorker(admin, event)).status).toBe(200);
      expect(infra.deploy.mock.calls[2]![2].lambdaRoleArn).toBe(systemRoleArns.apiServer);
    });

    it('are kept for its admin on a bootstrap install, but a project that exists stays usable', async () => {
      install();
      for (const name of ['api', 'appliance-system']) {
        expect((await send(member, 'POST', projects(), { name })).status).toBe(403);
        expect((await send(admin, 'POST', projects(), { name })).status).toBe(201);
      }
      const { id: projectId } = await projectService.create({ name: 'api' });
      const make = (name: string) => send(member, 'POST', `${projects()}/${projectId}/environments`, { name });
      expect((await make('server')).status).toBe(403);
      expect((await make('worker')).status).toBe(403);
      const prod = await make('prod');
      expect(prod.status).toBe(201);
      await ended((await deploy(member, prod.body.id)).body.id);
      expect(infra.deploy.mock.calls).toEqual([['api-prod', expect.anything(), expect.anything(), expect.anything()]]);
      expect(infra.deploy.mock.calls[0]![2].lambdaRoleArn).toBeUndefined();
    });

    it('are the names of the stacks, however project and environment share them', async () => {
      install();
      for (const [name, environment, stack] of [
        ['api-api', 'server', 'api-api-server'],
        ['api-server', 'prod', 'api-server-prod'],
      ] as const) {
        const { body } = await send(member, 'POST', projects(), { name });
        const made = await send(member, 'POST', `${projects()}/${body.id}/environments`, { name: environment });
        await ended((await deploy(member, made.body.id)).body.id);
        const [deployed, , build] = infra.deploy.mock.lastCall!;
        expect([deployed, build.lambdaRoleArn]).toEqual([stack, undefined]);
      }
      const { id: projectId } = await projectService.create({ name: 'other' });
      const same = await environmentService.create({ name: 'any', projectId }, 'other');
      await storage.set('environments', same.id, { ...same, stackName: 'api-worker' });
      expect((await deploy(member, same.id)).status).toBe(403);
    });

    it('are free where CloudFormation made the server', async () => {
      install('cloudformation-v1');
      expect((await send(member, 'POST', projects(), { name: 'api' })).status).toBe(201);
      expect((await send(member, 'POST', projects(), { name: 'appliance-system' })).status).toBe(403);
      for (const key of [member, admin]) await ended((await deploy(key, system.id)).body.id);
      expect(infra.deploy.mock.calls.map(([stack, , build]) => [stack, build.lambdaRoleArn])).toEqual([
        ['api-server', undefined],
        ['api-server', undefined],
      ]);
    });

    it('mean the first environment of that name', async () => {
      install();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const { id: projectId } = await projectService.create({ name: 'api' });
      const later = await environmentService.create({ name: 'server', projectId }, 'api');
      const refused = await deploy(admin, later.id);
      expect(refused).toMatchObject({
        status: 409,
        body: { error: expect.stringContaining(`${system.id} (project ${system.projectId})`) },
      });
      const event = await waiting(DeploymentAction.Deploy, 'deployment_9');
      await storage.set('deployments', event.deploymentId, {
        ...(await record(event.deploymentId))!,
        environmentId: later.id,
      });
      expect((await toWorker(admin, event)).status).toBe(409);
      expect((await record(event.deploymentId))?.status).toBe(DeploymentStatus.Failed);
      expect(infra.deploy).not.toHaveBeenCalled();
      expect((await deploy(admin, system.id)).status).toBe(201);
    });

    it('mean one environment, also when two were made at the same time', async () => {
      install();
      const { id: projectId } = await projectService.create({ name: 'api' });
      const twin = { ...system, id: `${system.id}z`, projectId };
      await storage.set('environments', twin.id, twin);
      expect((await deploy(admin, twin.id)).status).toBe(409);
      expect((await deploy(admin, system.id)).status).toBe(201);
    });
  });
});
