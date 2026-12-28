import {
  type Deployment,
  DeploymentStatus,
  deploymentInput,
  EnvironmentStatus,
  z,
  type EnvironmentStatus as EnvironmentStatusType,
} from '@appliance.sh/sdk';
import { logger } from '../logger';
import type { WorkerEvent } from './deployment-executor.service';
import { environmentService } from './environment.service';
import { projectService } from './project.service';
import { getStorageService } from './storage.service';
import { checkStackRun, isOwnerAdmin, type StackCaller, SystemStackError } from './system-stacks';

const DEPLOYMENTS = 'deployments';
const JOBS = 'deployment-jobs';

/**
 * What a worker needs besides the deployment record: who asked for it,
 * and the variables, which the deployment record must not carry because
 * it can be read back. Written before a dispatch, removed when the
 * worker has taken the deployment.
 */
interface DeploymentJob {
  id: string;
  callerKeyId: string;
  environment?: Record<string, string>;
  priorEnvStatus?: EnvironmentStatusType;
}

/**
 * What the worker reads from a dispatch. The rest of the message is for
 * workers of earlier releases. `input.environment` and `priorEnvStatus`
 * are only used for a server that doesn't store jobs yet.
 */
export const dispatchedJobSchema = z.object({
  deploymentId: z.string().min(1),
  edgeAttempt: z.number().int().positive().optional(),
  input: z.object({ environment: z.record(z.string(), z.string()).optional() }).optional(),
  priorEnvStatus: z.nativeEnum(EnvironmentStatus).optional(),
});

export type DispatchedJob = z.infer<typeof dispatchedJobSchema>;

export class JobRefusedError extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = 'JobRefusedError';
  }
}

export async function storeDeploymentJob(event: WorkerEvent, callerKeyId: string): Promise<void> {
  const job: DeploymentJob = {
    id: event.deploymentId,
    callerKeyId,
    environment: event.input.environment,
    priorEnvStatus: event.priorEnvStatus,
  };
  await getStorageService().set(JOBS, job.id, job);
}

export async function removeDeploymentJob(deploymentId: string): Promise<void> {
  await getStorageService().delete(JOBS, deploymentId);
}

/** End a deployment that no worker has started, so nothing waits for it. */
async function endUnstarted(deploymentId: string, message: string): Promise<void> {
  const storage = getStorageService();
  const found = await storage.getVersioned<Deployment>(DEPLOYMENTS, deploymentId);
  if (found?.value.status !== DeploymentStatus.Pending) return;
  const ended = {
    ...found.value,
    status: DeploymentStatus.Failed,
    completedAt: new Date().toISOString(),
    message,
  };
  if (await storage.setIfVersion(DEPLOYMENTS, deploymentId, ended, found.version)) {
    await environmentService.updateStatus(found.value.environmentId, EnvironmentStatus.Failed);
    logger.warn('deployment ended before it started', { deploymentId, reason: message });
  }
}

/**
 * Turn a dispatch into the work to do. What is deployed, and where, comes
 * from the stored deployment, environment and project, never from the
 * message. The key that signed it must be the one the deployment was
 * started with.
 *
 * A server of an earlier release, during an update, stores no job. Its
 * dispatches are accepted from admins only, which is what an update
 * needs; another caller's deployment ends with a message.
 */
export async function loadDeploymentJob(
  sent: DispatchedJob,
  caller: StackCaller & { keyId?: string }
): Promise<WorkerEvent> {
  const storage = getStorageService();
  const { deploymentId } = sent;
  const deployment = await storage.get<Deployment>(DEPLOYMENTS, deploymentId);
  if (!deployment) throw new JobRefusedError(404, 'Deployment not found');

  const job = await storage.get<DeploymentJob>(JOBS, deploymentId);
  if (job && job.callerKeyId !== caller.keyId) {
    throw new JobRefusedError(403, 'Deployment does not belong to this caller');
  }
  if (!job && caller.apiKeyRole !== 'admin') {
    await endUnstarted(deploymentId, 'The server was being updated when this started. Start it again.');
    throw new JobRefusedError(403, 'Deployment does not belong to this caller');
  }
  if (!job) logger.warn('deployment job of an earlier server accepted from an admin', { deploymentId });

  const environment = await environmentService.get(deployment.environmentId);
  const project = environment && (await projectService.get(environment.projectId));
  if (!environment || !project) {
    await endUnstarted(deploymentId, 'The environment no longer exists.');
    throw new JobRefusedError(409, 'Environment not found');
  }
  try {
    await checkStackRun(caller, environment);
  } catch (error) {
    if (!(error instanceof SystemStackError)) throw error;
    await endUnstarted(deploymentId, error.message);
    throw new JobRefusedError(error.status, error.message);
  }

  return {
    deploymentId,
    input: deploymentInput.parse({
      ...deployment,
      environment: job ? job.environment : sent.input?.environment,
    }),
    metadata: {
      projectId: project.id,
      projectName: project.name,
      environmentId: environment.id,
      environmentName: environment.name,
      deploymentId,
      stackName: environment.stackName,
    },
    priorEnvStatus: job ? job.priorEnvStatus : sent.priorEnvStatus,
    edgeAttempt: sent.edgeAttempt,
    ownerAdmin: isOwnerAdmin(caller),
  };
}
