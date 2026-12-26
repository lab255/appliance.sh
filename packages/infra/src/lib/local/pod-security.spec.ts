import { readFileSync } from 'node:fs';
import * as k8s from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { renderManifest } from './LocalContainerDeploymentService';

// The VM engine sets the level that the cluster enforces on app pods, and this
// package writes the pods. Neither side's tests would see the other change.
const engine = readFileSync(new URL('../../../../vm/src/guest.rs', import.meta.url), 'utf8');
const enforced = engine.match(/^ +pod-security\.kubernetes\.io\/enforce: (\S+)$/m)?.[1];

const DOCKER_CAPABILITIES =
  'AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE SETFCAP SETGID SETPCAP SETUID SYS_CHROOT';

/** The parts of the Pod Security Standards that a Linux pod of ours could break. */
function violations(level: string | undefined, spec: k8s.V1PodSpec): string[] {
  const containers = [...spec.containers, ...(spec.initContainers ?? [])];
  const contexts = containers.map((c) => c.securityContext);
  const profiles = [spec.securityContext, ...contexts].map((context) => context?.seccompProfile?.type);
  const baseline = {
    'host namespaces': spec.hostNetwork || spec.hostPID || spec.hostIPC,
    hostPath: spec.volumes?.some((v) => v.hostPath),
    hostPort: containers.some((c) => c.ports?.some((p) => p.hostPort)),
    privileged: contexts.some((c) => c?.privileged),
    capabilities: contexts.some((c) => c?.capabilities?.add?.some((x) => !DOCKER_CAPABILITIES.split(' ').includes(x))),
    'seccomp off': profiles.includes('Unconfined'),
    procMount: contexts.some((c) => c?.procMount && c.procMount !== 'Default'),
    sysctls: spec.securityContext?.sysctls?.length,
  };
  const restricted = {
    allowPrivilegeEscalation: contexts.some((c) => c?.allowPrivilegeEscalation !== false),
    'capabilities kept': contexts.some((c) => !c?.capabilities?.drop?.includes('ALL')),
    runAsNonRoot: contexts.some((c) => !(c?.runAsNonRoot ?? spec.securityContext?.runAsNonRoot)),
    seccomp: contexts.some((c) => !(c?.seccompProfile ?? spec.securityContext?.seccompProfile)),
  };
  const rules = { privileged: {}, baseline, restricted: { ...baseline, ...restricted } }[level ?? ''];
  if (!rules) throw new Error(`the engine enforces an unknown level: ${level}`);
  return Object.entries(rules).flatMap(([rule, broken]) => (broken ? [rule] : []));
}

function podSpec(egress?: { proxyUrl: string; noProxy: string; caConfigMap?: string }): k8s.V1PodSpec {
  const manifest = renderManifest({
    name: 'demo-prod',
    namespace: 'appliance',
    image: 'demo:1',
    port: 8080,
    nodePort: 30001,
    env: { PORT: '8080' },
    metadata: {
      projectId: 'p',
      projectName: 'demo',
      environmentId: 'e',
      environmentName: 'prod',
      deploymentId: 'd',
      stackName: 'demo-prod',
    },
    hostname: 'demo-prod.appliance.localhost',
    ingressClassName: 'traefik',
    egress,
  });
  const objects = k8s.loadAllYaml(manifest) as k8s.KubernetesObject[];
  return (objects.find((o) => o.kind === 'Deployment') as k8s.V1Deployment).spec!.template.spec!;
}

describe('the pods we create and the level the VM enforces', () => {
  it.each([
    ['plain', undefined],
    ['with an outbound proxy and its CA', { proxyUrl: 'http://10.0.0.1:5053', noProxy: '.svc', caConfigMap: 'ca' }],
  ])('the cluster accepts a pod %s', (_, egress) => {
    expect(violations(enforced, podSpec(egress))).toEqual([]);
  });

  it('would notice a level that refuses them, and a pod that reaches the host', () => {
    expect(violations('restricted', podSpec())).toContain('runAsNonRoot');
    const spec = { ...podSpec(), hostNetwork: true, volumes: [{ name: 'x', hostPath: { path: '/' } }] };
    expect(violations('baseline', spec)).toEqual(['host namespaces', 'hostPath']);
  });

  it('runs them under the default seccomp profile', () => {
    expect(podSpec().securityContext?.seccompProfile?.type).toBe('RuntimeDefault');
  });
});
