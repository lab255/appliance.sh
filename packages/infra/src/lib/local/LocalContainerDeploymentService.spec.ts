import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApplianceBaseType } from '@appliance.sh/sdk';
import {
  DEFAULT_LOCAL_CLUSTER_NAME,
  DEFAULT_LOCAL_HOST_PORT,
  DEFAULT_LOCAL_NAMESPACE,
  DEFAULT_LOCAL_NODEPORT_MAX,
  DEFAULT_LOCAL_NODEPORT_MIN,
  LocalContainerDeploymentService,
  applianceHostname,
  applianceHostnameUrl,
  deterministicNodePort,
  isNodePortCollision,
  parseCpuToMillicores,
  parseMemoryToBytes,
  podRefusal,
  podsProblem,
  renderManifest,
  summarizePod,
} from './LocalContainerDeploymentService';

describe('LocalContainerDeploymentService', () => {
  it('refuses non-Kubernetes base configs', () => {
    expect(
      () =>
        new LocalContainerDeploymentService({
          type: ApplianceBaseType.ApplianceAwsPublic,
          name: 'prod',
          stateBackendUrl: 's3://x',
          aws: { region: 'us-east-1', zoneId: 'Z1' },
        })
    ).toThrow(/requires a Kubernetes-driven base/);
  });

  it('accepts appliance-base-kubernetes configs', () => {
    const service = new LocalContainerDeploymentService({
      type: ApplianceBaseType.ApplianceKubernetes,
      name: 'remote',
      kubernetes: {
        server: 'https://kube.example.com:6443',
        token: 'sha256~abc',
        dataDir: '/data',
        namespace: 'apps',
        hostnameSuffix: 'apps.example.com',
        ingressClassName: 'nginx',
      },
    });
    expect(service).toBeInstanceOf(LocalContainerDeploymentService);
  });

  it('applies defaults when cluster fields are omitted', () => {
    const service = new LocalContainerDeploymentService({
      type: ApplianceBaseType.ApplianceLocal,
      name: 'dev',
      local: { dataDir: '/tmp/dev' },
    });
    // Internal config is not exposed; use refresh's response shape to
    // assert the service constructed without throwing — defaults are
    // covered by the constants test below.
    expect(service).toBeInstanceOf(LocalContainerDeploymentService);
  });

  it('exports stable defaults shared with the Tauri side', () => {
    expect(DEFAULT_LOCAL_CLUSTER_NAME).toBe('appliance-local');
    expect(DEFAULT_LOCAL_NAMESPACE).toBe('appliance');
    expect(DEFAULT_LOCAL_HOST_PORT).toBe(8081);
  });
});

describe('renderManifest', () => {
  const baseParams = {
    name: 'demo-prod',
    namespace: 'appliance',
    image: 'demo-node-container:latest',
    port: 3000,
    env: {},
    metadata: {
      projectId: 'project_1',
      projectName: 'demo',
      environmentId: 'environment_1',
      environmentName: 'prod',
      deploymentId: 'deployment_1',
      stackName: 'demo-prod',
    },
    hostname: 'demo-prod.appliance.localhost',
    ingressClassName: 'traefik',
  };

  it('lets a new version run for a moment before it replaces the old one', () => {
    expect(renderManifest(baseParams)).toMatch(/^ {2}minReadySeconds: 5$/m);
  });

  it('renders a Deployment + Service + Ingress trio under one document stream', () => {
    const yaml = renderManifest(baseParams);
    expect(yaml).toContain('kind: Deployment');
    expect(yaml).toContain('kind: Service');
    expect(yaml).toContain('kind: Ingress');
    // Two document separators between the three resources.
    expect(yaml.split('---').length).toBe(3);
  });

  it('defaults to a single replica when none is supplied', () => {
    const yaml = renderManifest(baseParams);
    expect(yaml).toContain('replicas: 1');
  });

  it('renders the requested replica count', () => {
    const yaml = renderManifest({ ...baseParams, replicas: 3 });
    expect(yaml).toContain('replicas: 3');
    expect(yaml).not.toContain('replicas: 1');
  });

  it('routes the Ingress to the appliance hostname via the configured ingress class', () => {
    const yaml = renderManifest({
      ...baseParams,
      hostname: 'my-app-prod.appliance.localhost',
      ingressClassName: 'traefik',
    });
    expect(yaml).toContain('ingressClassName: "traefik"');
    expect(yaml).toContain('- host: "my-app-prod.appliance.localhost"');
    // Ingress backend points at the same Service we just rendered.
    expect(yaml).toContain('name: "demo-prod"');
    expect(yaml).toContain('number: 3000');
  });

  it('annotates the Deployment with appliance ids', () => {
    const yaml = renderManifest(baseParams);
    expect(yaml).toContain('appliance.sh/deployment-id: "deployment_1"');
    expect(yaml).toContain('appliance.sh/project-id: "project_1"');
    expect(yaml).toContain('appliance.sh/environment-id: "environment_1"');
  });

  it('uses ifNotPresent pull policy so host-built images are not re-pulled', () => {
    const yaml = renderManifest(baseParams);
    expect(yaml).toContain('imagePullPolicy: IfNotPresent');
  });

  it('emits an env block when env vars are present', () => {
    const yaml = renderManifest({ ...baseParams, env: { FOO: 'bar', BAZ: 'qux' } });
    expect(yaml).toContain('- name: "FOO"');
    expect(yaml).toContain('value: "bar"');
    expect(yaml).toContain('- name: "BAZ"');
  });

  it('omits the env section entirely when env is empty', () => {
    const yaml = renderManifest({ ...baseParams, env: {} });
    expect(yaml).not.toContain('        env:');
  });

  it('quotes container port number unchanged (raw int allowed in YAML)', () => {
    const yaml = renderManifest({ ...baseParams, port: 8080 });
    expect(yaml).toContain('containerPort: 8080');
    expect(yaml).toContain('port: 8080');
    expect(yaml).toContain('targetPort: 8080');
  });

  it('emits an explicit nodePort when supplied', () => {
    const yaml = renderManifest({ ...baseParams, nodePort: 30005 });
    expect(yaml).toContain('nodePort: 30005');
  });

  it('omits the nodePort line when none is supplied (k8s picks one)', () => {
    const yaml = renderManifest({ ...baseParams });
    expect(yaml).not.toContain('nodePort:');
  });

  describe('egress injection', () => {
    const egress = { proxyUrl: 'http://192.168.64.1:5053', noProxy: '.svc,10.42.0.0/16' };

    it('injects proxy env (both casings) and NO_PROXY when egress is set', () => {
      const yaml = renderManifest({ ...baseParams, egress });
      expect(yaml).toContain('- name: "HTTP_PROXY"');
      expect(yaml).toContain('- name: "HTTPS_PROXY"');
      expect(yaml).toContain('- name: "http_proxy"');
      expect(yaml).toContain('value: "http://192.168.64.1:5053"');
      expect(yaml).toContain('- name: "NO_PROXY"');
      expect(yaml).toContain('value: ".svc,10.42.0.0/16"');
    });

    it('does not mount a CA when interception is off (blind tunnel)', () => {
      const yaml = renderManifest({ ...baseParams, egress });
      expect(yaml).not.toContain('volumeMounts:');
      expect(yaml).not.toContain('appliance-egress-ca');
      expect(yaml).not.toContain('NODE_EXTRA_CA_CERTS');
    });

    it('mounts the CA configmap and sets CA-trust env when intercepting', () => {
      const yaml = renderManifest({
        ...baseParams,
        egress: { ...egress, caConfigMap: 'appliance-egress-ca-bundle' },
      });
      // CA-trust env: additive for Node, combined bundle for OpenSSL.
      expect(yaml).toContain('- name: "NODE_EXTRA_CA_CERTS"');
      expect(yaml).toContain('value: "/etc/appliance-egress/ca.crt"');
      expect(yaml).toContain('- name: "SSL_CERT_FILE"');
      expect(yaml).toContain('- name: "REQUESTS_CA_BUNDLE"');
      expect(yaml).toContain('value: "/etc/appliance-egress/ca-bundle.crt"');
      // Volume + mount wired to the configmap.
      expect(yaml).toContain('volumeMounts:');
      expect(yaml).toContain('mountPath: "/etc/appliance-egress"');
      expect(yaml).toContain('volumes:');
      expect(yaml).toContain('name: "appliance-egress-ca-bundle"');
    });

    it('egress proxy vars win over user-supplied env', () => {
      const yaml = renderManifest({
        ...baseParams,
        env: { HTTP_PROXY: 'http://evil:9999', PORT: '3000' },
        egress,
      });
      expect(yaml).toContain('value: "http://192.168.64.1:5053"');
      expect(yaml).not.toContain('http://evil:9999');
      // User's non-conflicting env is preserved.
      expect(yaml).toContain('- name: "PORT"');
    });

    it('renders no proxy env or volumes when egress is absent', () => {
      const yaml = renderManifest(baseParams);
      expect(yaml).not.toContain('HTTP_PROXY');
      expect(yaml).not.toContain('volumes:');
    });
  });
});

describe('applianceHostname / applianceHostnameUrl', () => {
  it('combines stack name + suffix into a `<stack>.<suffix>` hostname', () => {
    expect(applianceHostname('demo-prod', 'appliance.localhost')).toBe('demo-prod.appliance.localhost');
  });

  it('omits the port from the URL when the host port is 80', () => {
    expect(applianceHostnameUrl('demo-prod.appliance.localhost', 80)).toBe('http://demo-prod.appliance.localhost');
  });

  it('includes the port for non-default ports', () => {
    expect(applianceHostnameUrl('demo-prod.appliance.localhost', 8081)).toBe(
      'http://demo-prod.appliance.localhost:8081'
    );
  });
});

describe('summarizePod', () => {
  it('reports ready when every container is Ready and sums restart counts', () => {
    const health = summarizePod({
      metadata: { name: 'demo-prod-abc' },
      status: {
        phase: 'Running',
        containerStatuses: [
          { name: 'app', ready: true, restartCount: 2, image: 'x', imageID: 'x', state: {} },
          { name: 'sidecar', ready: true, restartCount: 1, image: 'x', imageID: 'x', state: {} },
        ],
      },
    } as never);
    expect(health).toEqual({ name: 'demo-prod-abc', phase: 'Running', ready: true, restarts: 3 });
  });

  it('reports not-ready and lifts the waiting reason of the first unready container', () => {
    const health = summarizePod({
      metadata: { name: 'demo-prod-xyz' },
      status: {
        phase: 'Running',
        containerStatuses: [
          {
            name: 'app',
            ready: false,
            restartCount: 5,
            image: 'x',
            imageID: 'x',
            state: { waiting: { reason: 'CrashLoopBackOff' } },
          },
        ],
      },
    } as never);
    expect(health.ready).toBe(false);
    expect(health.reason).toBe('CrashLoopBackOff');
    expect(health.restarts).toBe(5);
  });

  it('treats a just-scheduled pod with no container statuses as not ready', () => {
    const health = summarizePod({
      metadata: { name: 'demo-prod-new' },
      status: { phase: 'Pending' },
    } as never);
    expect(health).toEqual({ name: 'demo-prod-new', phase: 'Pending', ready: false, restarts: 0 });
  });
});

const REFUSED =
  'pods "demo-prod-7d4b9-" is forbidden: violates PodSecurity "restricted:latest": runAsNonRoot != true (pod or container "app" must set securityContext.runAsNonRoot=true)';
const refusedBy = (message: string) =>
  ({
    status: {
      observedGeneration: 1,
      conditions: [{ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message }],
    },
  }) as never;

describe('why a rollout is stuck', () => {
  it('tells a refusal by policy from one that can still pass', () => {
    const refusal = podRefusal(refusedBy(REFUSED));
    expect(refusal?.byPolicy).toBe(true);
    expect(refusal?.reason).toMatch(/^the cluster refused to create the app's pods: violates PodSecurity/);
    const rule =
      "pods \"x-\" is forbidden: ValidatingAdmissionPolicy 'appliance-workloads-no-hostpath' with binding 'b' denied request: no host folders";
    expect(podRefusal(refusedBy(rule))?.byPolicy).toBe(true);
    for (const passing of [
      'pods "x-" is forbidden: exceeded quota: small',
      'admission webhook "capacity.example.test" denied the request: no room at the moment',
      "pods \"x-\" is forbidden: ValidatingAdmissionPolicy 'theirs' with binding 'b' denied request: not now",
    ]) {
      expect(podRefusal(refusedBy(passing))?.byPolicy).toBe(false);
    }
    expect(podRefusal({ status: { conditions: [{ type: 'Available', status: 'True' }] } } as never)).toBeUndefined();
  });

  const pod = (created: string, container: object, rest: object = {}) =>
    ({
      metadata: { name: created, creationTimestamp: new Date(created) },
      status: { containerStatuses: [{ image: 'demo:1', ready: false, ...container }], ...rest },
    }) as never;

  it.each([
    [
      { state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "demo:1"' } } },
      'the image demo:1 could not be pulled',
    ],
    [
      { state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "demo:1": not\nfound' } } },
      'the image demo:1 could not be pulled: not found',
    ],
    [
      { state: { terminated: { exitCode: 128, reason: 'StartError', message: 'exec: "/x": no such file' } } },
      'the container could not start: exec: "/x": no such file',
    ],
    [
      { state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 3 } } },
      'the app starts and then ends with exit code 3',
    ],
    [
      { state: { terminated: { exitCode: 137, reason: 'OOMKilled' } } },
      'the app was stopped because it ran out of memory',
    ],
    [
      { state: { waiting: { reason: 'CreateContainerError', message: 'no command specified' } } },
      'the container could not start: no command specified',
    ],
    [{ state: { waiting: { reason: 'ContainerCreating' } } }, undefined],
  ])('explains %j', (container, reason) => {
    expect(podsProblem([pod('2026-01-02T00:00:00Z', container)])).toBe(reason);
  });

  it('explains an init container, and a container beside one that is still being created', () => {
    const creating = { name: 'app', ready: false, state: { waiting: { reason: 'ContainerCreating' } } };
    const starting = { name: 'app', ready: false, state: { waiting: { reason: 'PodInitializing' } } };
    const ended = { ready: false, state: { terminated: { exitCode: 2 } } };
    const pulling = { image: 'setup:1', ready: false, state: { waiting: { reason: 'ErrImagePull', message: 'no' } } };
    const podWith = (status: object) => pod('2026-01-02T00:00:00Z', {}, status);
    expect(podsProblem([podWith({ initContainerStatuses: [pulling], containerStatuses: [starting] })])).toBe(
      'the image setup:1 could not be pulled: no'
    );
    expect(
      podsProblem([
        podWith({
          initContainerStatuses: [
            { name: 'first', ready: true, state: { terminated: { exitCode: 0 } } },
            { name: 'setup', ...ended },
          ],
          containerStatuses: [starting],
        }),
      ])
    ).toBe('the init container setup starts and then ends with exit code 2');
    expect(podsProblem([podWith({ containerStatuses: [creating, { name: 'proxy', ...ended }] })])).toBe(
      'the container proxy starts and then ends with exit code 2'
    );
  });

  it('explains a pod that fits nowhere, and looks at the newest pod that is not ready', () => {
    const conditions = [{ type: 'PodScheduled', status: 'False', message: '0/1 nodes: Insufficient memory.' }];
    const old = pod('2026-01-01T00:00:00Z', { state: { terminated: { exitCode: 1 } } });
    const ready = pod('2026-01-03T00:00:00Z', { ready: true });
    const newest = pod('2026-01-02T00:00:00Z', {}, { conditions, containerStatuses: undefined });
    expect(podsProblem([old, ready, newest])).toBe(
      'the cluster has no place for the app: 0/1 nodes: Insufficient memory.'
    );
    expect(podsProblem([ready])).toBeUndefined();
  });
});

describe('waiting for a rollout', () => {
  afterEach(() => void vi.useRealTimers());

  /** Waits while the cluster gives these answers, one a second. */
  async function rollout(
    answer: (second: number) => object,
    { pods = [], sets = async () => [] }: { pods?: object[]; sets?: () => Promise<object[]> } = {}
  ) {
    vi.useFakeTimers();
    const started = Date.now();
    const seconds = () => Math.round((Date.now() - started) / 1000);
    const service = new LocalContainerDeploymentService({
      type: ApplianceBaseType.ApplianceLocal,
      name: 'dev',
      local: { dataDir: '/tmp/dev' },
    });
    Object.assign(service, {
      apps: {
        readNamespacedDeployment: async () => ({ metadata: { uid: 'd' }, ...answer(seconds()) }),
        listNamespacedReplicaSet: async () => ({ items: await sets() }),
      },
      core: { listNamespacedPod: async () => ({ items: pods }) },
    });
    const waiting = (service as unknown as { waitForRollout(name: string): Promise<void> })
      .waitForRollout('demo-prod')
      .then(
        () => 'ready',
        (err: Error) => err.message
      )
      .then((outcome) => ({ outcome, after: seconds() }));
    await vi.advanceTimersByTimeAsync(130_000);
    return waiting;
  }
  const READY = {
    status: { replicas: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1, observedGeneration: 1 },
  };
  const set = (revision: number, from: object = {}, owner = 'd') => ({
    metadata: {
      annotations: { 'deployment.kubernetes.io/revision': String(revision) },
      ownerReferences: [{ uid: owner }],
    },
    ...from,
  });

  it('stops early when a policy keeps refusing the new pods', async () => {
    const { outcome, after } = await rollout(() => refusedBy(REFUSED), {
      sets: async () => [set(9), set(10, refusedBy(REFUSED)), set(11, {}, 'another deployment')],
    });
    expect(outcome).toMatch(/^Rollout stopped: the cluster refused to create the app's pods: violates PodSecurity/);
    expect(after).toBeLessThan(15);
  });

  it('goes on when only an older version is refused, however long that is shown', async () => {
    const { outcome } = await rollout((second) => (second < 40 ? refusedBy(REFUSED) : READY), {
      sets: async () => [set(2), set(1, refusedBy(REFUSED))],
    });
    expect(outcome).toBe('ready');
  });

  it('waits when it may not see whose refusal it is, and still gives the reason', async () => {
    const { outcome, after } = await rollout(() => refusedBy(REFUSED), {
      sets: () => Promise.reject(new Error('replicasets is forbidden')),
    });
    expect(outcome).toMatch(/^Rollout did not complete within 120s: the cluster refused .* violates PodSecurity/);
    expect(after).toBe(120);
  });

  it('fails an upgrade that cannot start, although the old version is ready', async () => {
    const pulling = { state: { waiting: { reason: 'ImagePullBackOff', message: 'not found' } } };
    const pods = [
      { metadata: { creationTimestamp: new Date(1) }, status: { containerStatuses: [{ ready: true }] } },
      {
        metadata: { creationTimestamp: new Date(2) },
        status: { containerStatuses: [{ image: 'demo:2', ready: false, ...pulling }] },
      },
    ];
    // One old pod and one new pod: ready and updated are both 1, as wanted.
    const both = { status: { ...READY.status, replicas: 2 } };
    expect(await rollout(() => both, { pods })).toEqual({
      outcome: 'Rollout did not complete within 120s: the image demo:2 could not be pulled: not found',
      after: 120,
    });
    const alone = { status: { ...READY.status, readyReplicas: 0, availableReplicas: 0 } };
    expect((await rollout((second) => (second < 9 ? both : second < 15 ? alone : READY))).after).toBe(15);
  });

  it('gives the reason of the cluster after the full wait', async () => {
    const crashed = { status: { containerStatuses: [{ ready: false, state: { terminated: { exitCode: 1 } } }] } };
    expect(await rollout(() => ({}), { pods: [crashed] })).toEqual({
      outcome: 'Rollout did not complete within 120s: the app starts and then ends with exit code 1',
      after: 120,
    });
  });
});

describe('isNodePortCollision', () => {
  it('matches the apiserver 422 whether the message rides .message or a JSON body', () => {
    expect(
      isNodePortCollision(
        new Error(
          'Service "x" is invalid: spec.ports[0].nodePort: Invalid value: 30009: provided port is already allocated'
        )
      )
    ).toBe(true);
    const apiException = Object.assign(new Error('Unsuccessful HTTP Request'), {
      body: '{"kind":"Status","message":"Service \\"x\\" is invalid: spec.ports[0].nodePort: Invalid value: 30009: provided port is already allocated"}',
    });
    expect(isNodePortCollision(apiException)).toBe(true);
  });

  it('rejects other errors', () => {
    expect(isNodePortCollision(new Error('connection refused'))).toBe(false);
    expect(isNodePortCollision(null)).toBe(false);
    expect(isNodePortCollision('provided port is already allocated')).toBe(false);
  });
});

describe('parseCpuToMillicores', () => {
  it('parses nanocores, microcores, millicores, and whole cores', () => {
    expect(parseCpuToMillicores('123456789n')).toBeCloseTo(123.456789);
    expect(parseCpuToMillicores('500u')).toBe(0.5);
    expect(parseCpuToMillicores('250m')).toBe(250);
    expect(parseCpuToMillicores('2')).toBe(2000);
    expect(parseCpuToMillicores('0.5')).toBe(500);
  });

  it('returns 0 for missing or unparseable values', () => {
    expect(parseCpuToMillicores(undefined)).toBe(0);
    expect(parseCpuToMillicores('')).toBe(0);
    expect(parseCpuToMillicores('garbage')).toBe(0);
  });
});

describe('parseMemoryToBytes', () => {
  it('parses binary SI suffixes', () => {
    expect(parseMemoryToBytes('64Mi')).toBe(64 * 1024 * 1024);
    expect(parseMemoryToBytes('1Gi')).toBe(1024 ** 3);
    expect(parseMemoryToBytes('512Ki')).toBe(512 * 1024);
  });

  it('parses decimal SI suffixes and bare byte counts', () => {
    expect(parseMemoryToBytes('100M')).toBe(100e6);
    expect(parseMemoryToBytes('1048576')).toBe(1048576);
  });

  it('returns 0 for missing or unparseable values', () => {
    expect(parseMemoryToBytes(undefined)).toBe(0);
    expect(parseMemoryToBytes('garbage')).toBe(0);
  });
});

describe('deterministicNodePort', () => {
  it('returns the same port for the same stack name', () => {
    expect(deterministicNodePort('demo-node-prod')).toBe(deterministicNodePort('demo-node-prod'));
  });

  it('stays within the configured NodePort range', () => {
    for (const name of ['a', 'demo-node-prod', 'demo-python-prod', 'x'.repeat(200)]) {
      const port = deterministicNodePort(name);
      expect(port).toBeGreaterThanOrEqual(DEFAULT_LOCAL_NODEPORT_MIN);
      expect(port).toBeLessThanOrEqual(DEFAULT_LOCAL_NODEPORT_MAX);
    }
  });
});
