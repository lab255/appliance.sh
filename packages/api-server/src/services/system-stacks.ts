import { type Environment, isKubernetesBase } from '@appliance.sh/sdk';
import { readBaseConfig } from './deployment-backend';
import { projectService } from './project.service';
import { getStorageService } from './storage.service';
import { DEFAULT_TENANT } from './tenant-context';

/** Who asks for a change, from the key that the server or worker verified. */
export interface StackCaller {
  apiKeyRole?: string;
  tenantId?: string;
}

/** The projects an installation makes for itself, and their environments. A
 *  bootstrap install deploys its server and worker through its own API. */
const EDGE = { 'appliance-system': ['edge'] };
const BOOTSTRAP = { ...EDGE, api: ['server', 'worker'] };

/** None on Kubernetes, and no server and worker where CloudFormation made them:
 *  the names are free there. */
function systemProjects(): Record<string, string[]> {
  const base = readBaseConfig();
  if (base && isKubernetesBase(base)) return {};
  return base?.provisioner === 'cloudformation-v1' ? EDGE : BOOTSTRAP;
}

/**
 * Whether the installation itself runs on this stack. The name decides,
 * because it is all that identifies a stack: any project and environment
 * that give the same name lead to the same one.
 */
export function isSystemStack(stackName: string): boolean {
  return Object.entries(systemProjects()).some(([project, environments]) =>
    environments.some((environment) => stackName === `${project}-${environment}`)
  );
}

export function isOwnerAdmin(caller: StackCaller): boolean {
  return caller.apiKeyRole === 'admin' && caller.tenantId === DEFAULT_TENANT;
}

/** Whether a request may configure or remove this stack's environment. */
export function mayChangeStack(caller: StackCaller, stackName: string): boolean {
  return !isSystemStack(stackName) || isOwnerAdmin(caller);
}

/** Whether a request may make a project of this name. One that exists stays usable. */
export function mayCreateProject(caller: StackCaller, name: string): boolean {
  return !Object.keys(systemProjects()).includes(name) || isOwnerAdmin(caller);
}

/** The environment is one the installation runs on, and the caller may not change it. */
export class SystemStackError extends Error {
  constructor(
    message = 'Only an admin of this server can change its own environments',
    readonly status: 403 | 409 = 403
  ) {
    super(message);
    this.name = 'SystemStackError';
  }
}

/**
 * Before a run on an environment's stack. The installation's own
 * environment has no mark, but it is the first of its name: the install
 * makes it before anyone else has a key. A later one leads to the same
 * stack with other variables, so it is refused for admins too.
 */
export async function checkStackRun(caller: StackCaller, environment: Environment): Promise<void> {
  const { id, stackName, createdAt } = environment;
  if (!isSystemStack(stackName)) return;
  if (!isOwnerAdmin(caller)) throw new SystemStackError();
  const isOlder = (other: Environment) =>
    other.createdAt < createdAt || (other.createdAt === createdAt && other.id < id);
  const older = await getStorageService().filter<Environment>(
    'environments',
    (other) => other.stackName === stackName && isOlder(other)
  );
  for (const other of older) {
    if (await projectService.get(other.projectId)) {
      throw new SystemStackError(
        `The older environment ${other.id} (project ${other.projectId}) has the same name, ${stackName}. ` +
          'Delete the one of the two that this server does not run on.',
        409
      );
    }
  }
}
