import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ensureHelperBinOnPath } from '@appliance.sh/helper';
import { applianceV2Input } from '@appliance.sh/sdk';
import { adapterForType, connectAgent, installCommandFor, readAgentKey, supportedAgentTypes } from './utils/agent.js';
import { packageRunnableAppliance } from './utils/build-package.js';
import { type EngineCapability, engineCapabilities } from './utils/engine-capabilities.js';
import { guestContext, vmImages } from './utils/image-build.js';
import {
  DEFAULT_SANDBOX_VM,
  readVmSpec,
  runVm,
  runVmCapture,
  vmRunScript,
  vmStatus,
  waitForAgentRuntime,
  waitForDocker,
} from './utils/sandbox.js';
import {
  type Recipe,
  type Project,
  answersScript,
  cloneScript,
  enter,
  needsDocker,
  openPort,
  packagesScript,
  parseFiles,
  parseRecipe,
  parseSource,
  projectDir,
  readFilesScript,
  readProject,
  runScript,
  sessionId,
  setupScript,
  stopScript,
  toolsScript,
} from './utils/workspace.js';

// `appliance workspace` — take a project that already exists and get it
// running inside the VM, the way its own README would have you do it on
// your machine: clone, install its tools, start its services and dev
// server, open it at the localhost address it expects.

ensureHelperBinOnPath();

const program = new Command();
program.name('appliance workspace').description('open an existing project inside the VM and work on it there');

const wholeNumber = (value: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('expected a whole number');
  return n;
};

interface OpenOpts {
  vm: string;
  branch?: string;
  recipe?: string;
  agent?: string;
  setup: boolean;
  cpus?: number;
  memory?: number;
  disk?: number;
  run: boolean;
}

program
  .command('open <project>')
  .description('clone (or reopen) a project, set it up, and start it')
  .option('--vm <name>', 'VM to run in', DEFAULT_SANDBOX_VM)
  .option('--branch <name>', 'branch to clone; give each branch its own --vm to run them side by side')
  .option('--recipe <file>', 'how to set it up and run it, when the project has no .appliance/workspace.json')
  .option('--agent <type>', `also install a coding agent for it (${supportedAgentTypes().join(', ')})`)
  .option('--setup', 'run the setup again even if nothing changed', false)
  .option('--no-run', 'set it up without starting it')
  .option('--cpus <n>', 'virtual CPUs, when the VM is new', wholeNumber)
  .option('--memory <MiB>', 'memory, when the VM is new', wholeNumber)
  .option('--disk <GiB>', 'disk size, when the VM is new', wholeNumber)
  .action((project: string, opts: OpenOpts) => act(() => open(project, opts)));

program
  .command('shell <name>')
  .description('open a terminal in the project with its own tools on the PATH')
  .option('--vm <name>', 'VM it is in', DEFAULT_SANDBOX_VM)
  .option('--session <command>', 'attach to one of its running commands instead, such as `app` or `services`')
  .action((name: string, opts: { vm: string; session?: string }) =>
    act(() => {
      parseName(name);
      if (opts.session) return attach(opts.vm, sessionId(name, opts.session));
      guest(opts.vm, runScript(name, { shell: 'exec bash' }), 'open the terminal', true);
      return attach(opts.vm, sessionId(name, 'shell'));
    })
  );

program
  .command('agent <name>')
  .description('talk to a coding agent inside the project')
  .option('--vm <name>', 'VM it is in', DEFAULT_SANDBOX_VM)
  .option('--type <type>', 'which agent', 'claude-code')
  .action((name: string, opts: { vm: string; type: string }) =>
    act(() => {
      parseName(name);
      const adapter = agentOf(opts.type);
      const command = connectAgent(opts.vm, adapter, { mode: 'interactive' });
      guest(opts.vm, runScript(name, { [adapter.type]: command }), 'start the agent', true);
      return attach(opts.vm, sessionId(name, adapter.type));
    })
  );

program
  .command('stop <name>')
  .description("stop a project's commands and services (its files stay in the VM)")
  .option('--vm <name>', 'VM it is in', DEFAULT_SANDBOX_VM)
  .action((name: string, opts: { vm: string }) =>
    act(() => {
      parseName(name);
      const project = inspect(opts.vm, name);
      guest(opts.vm, stopScript(name, project.recipe.run ?? {}, project.compose), 'stop it', true);
      console.log(`Stopped ${name}.`);
    })
  );

program
  .command('package <name>')
  .description('turn a project into an app others can install: a .appliance.zip built in the VM')
  .option('--vm <name>', 'VM it is in', DEFAULT_SANDBOX_VM)
  .option('--manifest <file>', 'app manifest on this computer, when the project has no appliance.json of its own')
  .option(
    '--build <service=folder[#Dockerfile]>',
    'build an image from a folder in the project (repeatable)',
    collect,
    []
  )
  .option('--image <service=ref>', 'use a published image (repeatable)', collect, [])
  .option('-o, --out <file>', 'output file (defaults to <app>.appliance.zip)')
  .option('--sign <dev-key-file>', 'sign with a local development Ed25519 key file')
  .action((name: string, opts: PackageOpts) => act(() => packageProject(name, opts)));

interface PackageOpts {
  vm: string;
  manifest?: string;
  build: string[];
  image: string[];
  out?: string;
  sign?: string;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function packageProject(name: string, opts: PackageOpts): Promise<void> {
  parseName(name);
  const text = opts.manifest
    ? fs.readFileSync(path.resolve(opts.manifest), 'utf8')
    : guest(opts.vm, `cat ${projectDir(name)}/appliance.json`, `read ${name}'s appliance.json`, true);
  const parsed = applianceV2Input.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new Error(`The app manifest is not valid:\n  ${issues.join('\n  ')}`);
  }
  const result = await packageRunnableAppliance({
    manifest: parsed.data,
    // Files the manifest names besides images, such as an icon, sit
    // beside it on this computer.
    projectDir: opts.manifest ? path.dirname(path.resolve(opts.manifest)) : process.cwd(),
    outputPath: path.resolve(opts.out ?? `${parsed.data.name}.appliance.zip`),
    signingKeyPath: opts.sign ? path.resolve(opts.sign) : undefined,
    images: opts.image,
    builds: opts.build,
    buildImage: vmImages(opts.vm, guestContext(`/persist/workspace/${name}`)),
    onStage: step,
  });
  console.log(chalk.green(`Packaged ${result.outputPath} (${(result.sizeBytes / 1024 / 1024).toFixed(0)} MB)`));
  console.log(`  Install   appliance runtime install ${result.outputPath}`);
}

async function open(text: string, opts: OpenOpts): Promise<void> {
  const source = { ...parseSource(text), branch: opts.branch };
  const clone = cloneScript(source);
  const adapter = opts.agent ? agentOf(opts.agent) : undefined;
  const given = opts.recipe ? parseRecipe(fs.readFileSync(path.resolve(opts.recipe), 'utf8')) : undefined;
  const { vm } = opts;
  // Only a clear no leaves something out: an older engine cannot say, and a
  // newer one may not know.
  const capability = engineCapabilities();
  const opensPorts = capability('dev-ports')?.status !== 'unavailable';

  await ensureVm(vm, opts, capability('vm-size'));
  // An older engine has no `ports`; everything but localhost still works.
  if (opensPorts && runVmCapture(['ports', vm, '--on']).status !== 0) {
    console.log(chalk.yellow('This engine cannot open the project at localhost. Update Appliance to get that.'));
  }

  step('Getting the project');
  guest(vm, clone, 'get the project');
  if (given) guest(vm, saveRecipeScript(source.name, given), 'save the recipe', true);
  const project = inspect(vm, source.name);
  if (needsDocker(project) && !readVmSpec(vm)?.docker) {
    throw new Error(
      `${source.name} runs services with Docker, and VM '${vm}' was started without it.\n${restartHint(vm)}`
    );
  }

  const packages = project.recipe.packages ?? [];
  if (packages.length) {
    step(`Installing ${packages.join(', ')}`);
    guest(vm, packagesScript(packages), 'install the system packages', false, true);
  }
  // What the VM's address opens without a port number. Older engines have
  // no such setting, and still open the project on its own port.
  const web = project.recipe.open && openPort(project.recipe.open);
  if (web && opensPorts) runVmCapture(['ports', vm, '--web', String(web)]);

  step('Getting its tools');
  guest(vm, toolsScript(source.name, project), 'install its tools');
  if (adapter) guest(vm, `${enter(source.name)}; ${installCommandFor(adapter.install)}`, `install ${adapter.type}`);

  if (needsDocker(project)) await waitForDocker(vm, 300_000);
  if (project.recipe.setup?.length) {
    step('Setting it up');
    guest(vm, setupScript(source.name, project.recipe.setup, opts.setup), 'set it up');
  }

  const run = project.recipe.run ?? {};
  let state: AppState = 'set up';
  if (opts.run && Object.keys(run).length) {
    step('Starting it');
    guest(vm, runScript(source.name, run), 'start it');
    const ready = project.recipe.ready ?? project.recipe.open;
    state = 'started';
    if (ready && opensPorts) state = await waitForApp(vm, source.name, ready);
    else if (ready) state = await waitInVm(vm, source.name, ready, project.recipe.open);
  }
  summary(
    vm,
    source.name,
    project,
    state,
    opensPorts,
    adapter && { type: adapter.type, connected: readAgentKey(adapter.provider) !== null }
  );
}

const restartHint = (vm: string): string =>
  `Turn it on (this restarts the VM):  appliance vm stop --name ${vm} && appliance vm dev up --docker --name ${vm}`;

async function ensureVm(vm: string, opts: OpenOpts, vmSize?: EngineCapability): Promise<void> {
  const spec = readVmSpec(vm);
  if (spec?.devMount) {
    throw new Error(
      `VM '${vm}' is sharing a folder from this computer (${spec.devMount}), so projects cannot be kept inside it.\n` +
        'Use another one with --vm <name>.'
    );
  }
  if (spec && (opts.cpus || opts.memory || opts.disk)) {
    console.log(chalk.yellow(`VM '${vm}' already exists, so its size was left alone.`));
  }
  if (!spec) {
    // Docker applies when a VM starts, so a new one gets it up front
    // rather than restarting once the project has been read.
    step(`Creating VM '${vm}'`);
    let size = ['--cpus', opts.cpus ?? 4, '--memory', opts.memory ?? 6144, '--disk', opts.disk ?? 20];
    if (vmSize?.status === 'unavailable') {
      size = [];
      console.log(chalk.yellow(`The VM's size was not set. ${vmSize.reason}`));
    }
    must(runVm(['create', vm, '--dev', '--docker', ...size.map(String)]), `create VM '${vm}'`);
  }
  if (!vmStatus(vm)?.running) {
    must(runVm(['up', vm, '--dev']), `start VM '${vm}'`);
  } else if (spec && !spec.dev) {
    throw new Error(`VM '${vm}' is running without its development tools.\n${restartHint(vm)}`);
  }
  await waitForAgentRuntime(vm, 300_000);
}

const saveRecipeScript = (name: string, recipe: Recipe): string =>
  `mkdir -p ~/.appliance/workspaces && echo ${Buffer.from(JSON.stringify(recipe)).toString('base64')} | ` +
  `base64 -d > ~/.appliance/workspaces/${name}.json`;

/** What the project asks for. A recipe given earlier with `--recipe` is
 *  kept in the VM, outside the project, and wins over the project's own. */
function inspect(vm: string, name: string): Project {
  const files = guest(vm, readFilesScript(name), `read ${name}`, true);
  const saved = guest(vm, `cat ~/.appliance/workspaces/${name}.json 2>/dev/null || true`, `read ${name}`, true).trim();
  return readProject(parseFiles(files), saved ? parseRecipe(saved) : undefined);
}

/** How far the app was seen to get. Only `ready` was seen from this computer,
 *  and `in the VM` was tried from here without an answer. */
type AppState = 'set up' | 'started' | 'in the VM' | 'ready';

async function waitForApp(vm: string, name: string, address: string): Promise<AppState> {
  const state = ports(vm);
  if (!state || state.needsRestart) return 'started'; // The summary says why.
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const url = localAddress(vm, address);
    if (url && (await answers(url))) return 'ready';
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw nothingAnswered(vm, name, address);
}

/** For an engine that opens no ports. WSL passes on a port in the VM by
 *  itself, a moment after the app opens it, unless it is set not to. */
async function waitInVm(vm: string, name: string, address: string, open = address): Promise<AppState> {
  const said = guest(vm, answersScript(address, 300), 'ask whether the app answers', true);
  if (!said.trim().endsWith('answers')) throw nothingAnswered(vm, name, address);
  for (let tries = 0; tries < 10; tries++) {
    if (await answers(open)) return 'ready';
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return 'in the VM';
}

const nothingAnswered = (vm: string, name: string, address: string): Error =>
  new Error(
    `${name} started, but nothing answered at ${address} within 5 minutes.\n` +
      `See what it is doing:  appliance workspace shell ${name}${onVm(vm)} --session <command>`
  );

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3000) })).status < 500;
  } catch {
    return false;
  }
}

interface Ports {
  on: boolean;
  needsRestart: boolean;
  /** This VM's own address. Absent from older engines. */
  host?: string | null;
  /** Where its web port answers without a number, when it does. */
  web?: string | null;
  ports: { guest: number; local: number; named?: boolean }[];
}

function ports(vm: string): Ports | null {
  try {
    return JSON.parse(runVmCapture(['ports', vm]).stdout) as Ports;
  } catch {
    return null;
  }
}

/** The address as this computer sees it: the same, unless something here
 *  already had that port. */
function localAddress(vm: string, address: string): string | null {
  const local = ports(vm)?.ports.find((port) => port.guest === openPort(address))?.local;
  if (!local) return null;
  const url = new URL(address);
  url.port = String(local);
  return url.href;
}

/** The VM's own address, without a port number if this computer's port 80
 *  is ours. When another VM has the project's port at localhost, this one
 *  still reaches it. */
function namedAddress(vm: string, address: string): string | null {
  const state = ports(vm);
  if (state?.web) return state.web + address.slice(new URL(address).origin.length);
  if (!state?.host || !state.ports.find((port) => port.guest === openPort(address))?.named) return null;
  const url = new URL(address);
  url.hostname = state.host;
  return url.href;
}

function summary(
  vm: string,
  name: string,
  project: Project,
  app: AppState,
  opensPorts: boolean,
  agent?: { type: string; connected: boolean }
): void {
  const on = onVm(vm);
  const state = opensPorts ? ports(vm) : null;
  const { open: wanted, run = {} } = project.recipe;
  const local = opensPorts ? wanted && localAddress(vm, wanted) : app === 'ready' && wanted && new URL(wanted).href;
  const named = opensPorts && wanted && namedAddress(vm, wanted);
  const usual = local && wanted && local === new URL(wanted).href;
  const address = named || local;
  console.log();
  console.log(
    {
      'set up': chalk.green(`${name} is set up`),
      started: chalk.green(`${name} was started`),
      'in the VM': chalk.yellow(`${name} answers in the VM, but not on this computer`),
      ready: chalk.green(`${name} is ready`),
    }[app]
  );
  if (address) {
    console.log(`  Open      ${chalk.bold(address)}`);
    if (usual && named) console.log(`            ${local}`);
    if (!usual && !named) {
      console.log(chalk.yellow('            (its usual port is in use on this computer; sign-in links may expect it)'));
    }
  }
  // WSL shares its ports between VMs and with this computer, so an answer
  // does not show who gave it.
  if (!opensPorts && address) {
    console.log(chalk.dim('            If this shows something else, another program or VM uses the same port.'));
  }
  if (app === 'in the VM') {
    console.log(`  Tried     ${wanted ?? project.recipe.ready}`);
    console.log('            Usually one of two things is the cause:');
    console.log('            - Another program or VM on this computer uses the same port.');
    console.log(
      '            - WSL forwarding is turned off: `localhostForwarding=false` in `%USERPROFILE%\\.wslconfig`.'
    );
    console.log('              A change there applies the next time WSL starts.');
  }
  if (!opensPorts && app === 'started') {
    console.log('  Open      the localhost address the app shows in its terminal (not checked)');
  }
  const others = (state?.ports ?? []).filter((port) => port.guest !== openPort(wanted ?? ''));
  if (others.length) console.log(`  Also on   ${others.map((port) => `localhost:${port.local}`).join('  ')}`);
  if (state?.needsRestart) console.log(chalk.yellow(`  Restart VM '${vm}' once to reach it at localhost.`));
  console.log(`  Terminal  appliance workspace shell ${name}${on}`);
  for (const key of Object.keys(run)) {
    console.log(`  ${key.padEnd(8)}  appliance workspace shell ${name}${on} --session ${key}`);
  }
  if (agent) {
    console.log(`  Agent     appliance workspace agent ${name}${on} --type ${agent.type}`);
    if (!agent.connected) {
      console.log(chalk.dim(`            Connect it first: appliance agent login --type ${agent.type}`));
    }
  }
}

const onVm = (vm: string): string => (vm === DEFAULT_SANDBOX_VM ? '' : ` --vm ${vm}`);

function agentOf(type: string) {
  const adapter = adapterForType(type);
  if (!adapter) throw new Error(`Unknown agent '${type}'. Use one of: ${supportedAgentTypes().join(', ')}.`);
  return adapter;
}

function parseName(name: string): void {
  if (parseSource(name).url) throw new Error('Use the name of a workspace here, not its address.');
}

const attach = (vm: string, session: string): void => process.exit(runVm(['shell', vm, '--session', session]));

const LINE = /.{1,3000}/g;

/** Run a script in the VM: shown as it goes, or captured when `quiet`. */
function guest(vm: string, script: string, what: string, quiet = false, root = false): string {
  // One line to the shell, whatever the script holds, and a file rather
  // than stdin: the terminal behind this channel would echo and
  // reinterpret it.
  const file = `/tmp/appliance-${randomBytes(8).toString('hex')}`;
  const pieces = Buffer.from(`${script}\n`).toString('base64').match(LINE)!;
  // A line there holds 4096 characters, so a long script goes over in parts.
  for (const piece of pieces.slice(0, -1)) {
    must(vmRunScript(vm, `(umask 077; printf %s ${piece} >> ${file})`).status, what);
  }
  const run = `(umask 077; printf %s ${pieces[pieces.length - 1]} >> ${file}) && base64 -d ${file} > ${file}.sh && bash -l ${file}.sh`;
  const line = `${run} </dev/null; c=$?; rm -f ${file} ${file}.sh; (exit $c)`;
  if (quiet) {
    const result = vmRunScript(vm, line);
    if (result.status !== 0) throw new Error(`Could not ${what}.\n${result.stdout.trim()}`);
    return result.stdout;
  }
  must(runVm(['shell', vm, ...(root ? ['--root'] : []), '--', line]), what);
  return '';
}

function must(code: number, what: string): void {
  if (code !== 0) throw new Error(`Could not ${what} (exit ${code}).`);
}

const step = (text: string): void => console.log(chalk.cyan(`» ${text}`));

async function act(run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    // Said plainly: the shared error hints are about reaching a cluster.
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

program.parse(process.argv);
