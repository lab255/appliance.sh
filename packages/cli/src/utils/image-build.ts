import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import chalk from 'chalk';
import { DEFAULT_SANDBOX_VM, readVmSpec, runVm, vmStatus } from './sandbox.js';
import { shQuote } from './sh-quote.js';
import { TRANSFER_DIR, getFile, putFile } from './vm-files.js';

/** What one container image in a package is made from. */
export type ImageSource = { ref: string } | { context: string; dockerfile?: string };

/** Produce `source` for `platform` as an OCI image tar at `destination`. */
export type BuildImage = (source: ImageSource, platform: string, destination: string) => Promise<void>;

/** The Docker on this computer when it can export images, else the one in
 *  the VM. `vm` skips the choice. Each question to Docker may take `patience`
 *  milliseconds: one that hangs never answers. */
export function imageBuilder(projectDir: string, vm?: string, patience = 20_000): BuildImage {
  if (vm) return vmImages(vm, hostContext(vm));
  if (askDocker(patience, 'buildx', 'inspect') === 'yes') return hostImages(projectDir);
  if (process.platform === 'win32') return vmImages(DEFAULT_SANDBOX_VM, hostContext(DEFAULT_SANDBOX_VM));
  const shared = readVmSpec(DEFAULT_SANDBOX_VM);
  if (shared?.docker && shared.dev && vmStatus(DEFAULT_SANDBOX_VM)?.running) {
    return vmImages(DEFAULT_SANDBOX_VM, hostContext(DEFAULT_SANDBOX_VM));
  }
  return () => {
    throw new Error(
      `${whyNotHere(patience)} Or use the Docker in a VM:\n` +
        '  appliance vm dev up --docker, then package again (or name another VM with --vm).'
    );
  };
}

function askDocker(patience: number, ...args: string[]): 'yes' | 'no' | 'missing' | 'silent' {
  const { status, error } = spawnSync('docker', args, { stdio: 'ignore', timeout: patience, killSignal: 'SIGKILL' });
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'missing';
  if (code === 'ETIMEDOUT') return 'silent';
  return status === 0 ? 'yes' : 'no';
}

/** What the Docker on this computer lacks for building the images. */
function whyNotHere(patience: number): string {
  const info = askDocker(patience, 'info');
  if (info === 'missing') return 'Building the images needs Docker, and this computer has none.';
  if (info === 'silent') return 'The Docker on this computer does not answer. Run `docker info` to see why.';
  if (info === 'no') {
    return (
      'Building the images needs Docker, and `docker` cannot reach it. ' +
      'Start Docker and package again, or run `docker info` to see why.'
    );
  }
  return askDocker(patience, 'buildx', 'version') === 'no'
    ? 'Docker runs on this computer, but without buildx, which builds the images. ' +
        'Install buildx (https://github.com/docker/buildx#installing) and package again.'
    : 'Docker runs on this computer, but its builder does not answer. Run `docker buildx inspect` to see why.';
}

function hostImages(projectDir: string): BuildImage {
  return async (source, platform, destination) => {
    const args = ['buildx', 'build', '--platform', platform, '--output', `type=oci,dest=${destination}`];
    let input: string | undefined;
    if ('ref' in source) {
      args.push('--file', '-', projectDir);
      input = `FROM ${source.ref}\n`;
      console.log(chalk.dim(`Exporting ${source.ref} for ${platform} as an OCI image tar.`));
    } else {
      if (source.dockerfile) args.push('--file', path.join(source.context, source.dockerfile));
      args.push(source.context);
      console.log(chalk.dim(`Building ${platform} as an OCI image tar with the local Docker/buildkit engine.`));
    }
    try {
      execFileSync('docker', args, {
        cwd: projectDir,
        input,
        stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `OCI image build failed for ${platform}: ${detail}. ` +
          `Pass --vm <name> to build in a VM, or --image ${platform}=<prebuilt-ref-or-tar>.`
      );
    }
  };
}

/** Make a build context available inside the VM; `clean` removes it. */
type Context = (context: string, id: string) => Promise<{ dir: string; clean?: string }>;

/** A context already in the VM, such as a workspace project. */
export const guestContext =
  (root: string): Context =>
  async (context) => ({ dir: path.posix.join(root, context) });

/** A folder on this computer, copied in for the build. */
const hostContext =
  (vm: string): Context =>
  async (context, id) => {
    const tar = path.join(os.tmpdir(), `${id}.tar`);
    try {
      execFileSync('tar', ['-C', context, ...contextExcludes(context), '-cf', tar, '.'], {
        // Without it macOS adds a `._name` file beside every file.
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      await putFile(vm, tar, `${id}.tar`);
    } finally {
      fs.rmSync(tar, { force: true });
    }
    const dir = `/persist/workspace/.appliance/package/${id}`;
    const from = `${TRANSFER_DIR}/${id}.tar`;
    guest(vm, `mkdir -p ${dir} && tar -C ${dir} -xf ${from}; c=$?; rm -f ${from}; (exit $c)`, 'copy the project in');
    return { dir, clean: `rm -rf ${dir}` };
  };

/** Plain folder names from `.dockerignore`, so `node_modules` is not
 *  copied only to be ignored. Docker applies the full rules in the VM. */
export function contextExcludes(context: string): string[] {
  const file = path.join(context, '.dockerignore');
  if (!fs.existsSync(file)) return [];
  const rules = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((rule) => rule.trim())
    .filter((rule) => rule && !rule.startsWith('#'));
  if (rules.some((rule) => rule.startsWith('!'))) return [];
  return rules
    .map((rule) => rule.replace(/^\.?\//, '').replace(/\/$/, ''))
    .filter((rule) => /^[A-Za-z0-9._-]+$/.test(rule) && !/^(\.dockerignore|Dockerfile.*)$/.test(rule))
    .flatMap((rule) => ['--exclude', `./${rule}`]);
}

export function vmImages(vm: string, contextIn: Context): BuildImage {
  // The engine has no way there yet to carry files in and out of a VM.
  if (process.platform === 'win32') {
    return () => {
      throw new Error(
        "Packaging in a VM doesn't work on Windows yet. What works:\n" +
          '  - with Docker Desktop running: `appliance package` in the folder of the app, without --vm\n' +
          '  - with an image file you have already: `appliance package --image linux/amd64=<file.tar>`'
      );
    };
  }
  return async (source, platform, destination) => {
    const id = `package-${randomBytes(6).toString('hex')}`;
    const file = `${id}.oci.tar`;
    const save = (image: string) =>
      `docker save -o ${TRANSFER_DIR}/${file}.part ${image} && mv ${TRANSFER_DIR}/${file}.part ${TRANSFER_DIR}/${file}`;
    const start =
      `mkdir -p ~/.appliance; [ -d ${TRANSFER_DIR} ] || sudo install -d -o "$(id -un)" -m 0700 ${TRANSFER_DIR}; ` +
      // What an interrupted run left behind.
      `find ${TRANSFER_DIR} -type f -mmin +120 -delete`;
    const on = `--platform ${shQuote(platform)}`;
    let clean = `docker image rm ${id} >/dev/null 2>&1`;
    try {
      if ('ref' in source) {
        console.log(chalk.dim(`Fetching ${source.ref} for ${platform} in VM '${vm}'.`));
        const ref = shQuote(source.ref);
        guest(
          vm,
          `${start}; docker pull -q ${on} ${ref} && docker tag ${ref} ${id} && ${save(id)}`,
          `fetch ${source.ref}`
        );
      } else {
        console.log(chalk.dim(`Building ${source.context} for ${platform} in VM '${vm}'.`));
        const context = await contextIn(source.context, id);
        if (context.clean) clean += `; ${context.clean}`;
        const dockerfile = source.dockerfile ? ` -f ${shQuote(path.posix.join(context.dir, source.dockerfile))}` : '';
        guest(
          vm,
          `${start}; docker build ${on} -t ${id}${dockerfile} ${shQuote(context.dir)} && ${save(id)}`,
          `build ${source.context}`
        );
      }
      await getFile(vm, file, destination);
    } finally {
      runVm(['shell', vm, '--', `${clean}; rm -f ${TRANSFER_DIR}/${file} ${TRANSFER_DIR}/${file}.part; true`]);
    }
  };
}

function guest(vm: string, script: string, what: string): void {
  if (runVm(['shell', vm, '--', script]) !== 0) throw new Error(`Could not ${what} (in VM ${vm}).`);
}
