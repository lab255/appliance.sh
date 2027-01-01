// Build-and-archive pipeline used by both `appliance build` and the
// auto-build path inside `appliance deploy`. Factored out so the two
// stay in lockstep without spawning a child Node process.
//
// An appliance.zip is SOURCE, not an image: manifest + project tree.
// Images are built server-side by the api-server (BuildKit against
// the base's builder) — the CLI needs no docker/buildctl/crane.
//
//   1. Run any user `scripts.build` (platform shell).
//   2. Add the resolved manifest (sans per-env runtime overrides).
//   3. Type-specific packaging:
//      - container : glob the project tree (Dockerfile + source),
//        honoring .dockerignore.
//      - framework : glob the project tree; for Lambda targets only,
//        additionally pre-install deps + generate `run.sh` (the Lambda
//        zip runtime executes the tree as-is — no image build there).
//      - other     : glob the project tree as-is.
//   4. Write the zip to `outputPath` and return its on-disk size.
//
// All console output remains chalk-coloured to match the rest of the
// CLI; deploy's auto-build path calls this directly so the user sees
// one continuous log.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, execSync, type StdioOptions } from 'node:child_process';
import archiver from 'archiver';
import chalk from 'chalk';
import {
  ApplianceType,
  BUILD_FILES,
  checkContext,
  checkFolder,
  checkManifest,
  filesToBuild,
  type FolderOptions,
  ignoredBy,
  isPrivateKey,
  manifestProblem,
  withoutNotes,
  withoutSchemaField,
  applianceV2Input,
} from '@appliance.sh/sdk';
import type { ApplianceFullInput, ApplianceV2, ApplianceV2Service } from '@appliance.sh/sdk';
import { verifyBundle } from './bundle-read.js';
import {
  outputFolder,
  writeArchive,
  writeBundle,
  type BundleFileInput,
  type WriteBundleResult,
} from './bundle-write.js';
import { imageBuilder, type BuildImage, type ImageSource } from './image-build.js';
import { writeSingleImage } from './oci-single.js';
import { ManifestError } from './manifest-error.js';
import { leadsOut, projectFolder } from './project-file.js';
import { environmentPython } from './python-deps.js';
import { fileBehind, TEMP_PREFIX, withTempFolder } from './temp-folder.js';

export interface BuildResult {
  outputPath: string;
  sizeBytes: number;
}

export interface BuildOptions {
  appliance: ApplianceFullInput;
  outputPath: string;
  /**
   * Prepare framework apps for the Lambda zip runtime (host-side
   * dependency install + run.sh). Only the cloud/Lambda base consumes
   * zips this way; container-runtime bases build an image from the
   * source server-side and ignore the prep. Defaults to true so a
   * standalone `appliance build` artifact deploys anywhere.
   */
  lambdaPrep?: boolean;
}

export interface RunnablePackageOptions {
  manifest: ApplianceV2;
  projectDir: string;
  outputPath: string;
  signingKeyPath?: string;
  /**
   * A selector can be `linux/amd64=<tar-or-ref>`,
   * `<payload/image/path>=<tar-or-ref>`, `<service>=<ref>` for every
   * platform of a compound service, or a bare value when the manifest
   * contains exactly one image.
   */
  images?: string[];
  /** Folders to build images from: `<selector>=<folder>[#<Dockerfile>]`. */
  builds?: string[];
  /** Defaults to this computer's Docker, or the VM's when it has none. */
  buildImage?: BuildImage;
  onStage?: (message: string) => void;
}

// Standard output may be read by a program (`--json`, the MCP server), and
// then standard input may be its messages: neither is for the build script.
const SCRIPT_STDIO: StdioOptions = [process.stdin.isTTY ? 'inherit' : 'ignore', 2, 2];
const PYTHON_VENV_DIR = '.venv';
const LAUNCHER = 'run.sh';
const ALWAYS_EXCLUDES = [
  '.git/**',
  '.env',
  '.env.*',
  'appliance.zip',
  '*.tar',
  `**/${TEMP_PREFIX}*`,
  `**/${TEMP_PREFIX}*/**`,
];

export async function buildApplianceZip(opts: BuildOptions): Promise<BuildResult> {
  // `run.sh` and `.venv` are never written into the project: the user may have
  // their own there, and another build may run at the same time.
  return withTempFolder((stagingDir) => writeApplianceZip(opts, stagingDir));
}

async function writeApplianceZip(opts: BuildOptions, stagingDir: string): Promise<BuildResult> {
  const { appliance, outputPath, lambdaPrep = true } = opts;

  if (appliance.scripts?.build) {
    console.error(chalk.dim(`Running build: ${appliance.scripts.build}`));
    try {
      // Platform shell (`cmd.exe` on Windows, `/bin/sh` elsewhere) —
      // the script is the user's own contract with their machine.
      execSync(appliance.scripts.build, { stdio: SCRIPT_STDIO });
    } catch {
      throw new Error('Build script failed.');
    }
  }

  for (const name of BUILD_FILES) refuseLinkOut('.', name);

  const archive = archiver('zip', { zlib: { level: 9 } });

  // Strip per-environment runtime config from the archived manifest;
  // those fields are re-rendered per deploy and forwarded via the
  // deploy payload instead. Keeps a build artifact reusable across
  // environments.
  const {
    env: _env,
    memory: _memory,
    timeout: _timeout,
    storage: _storage,
    ...manifestForZip
  } = appliance as typeof appliance & { memory?: number; timeout?: number; storage?: number };
  archive.append(JSON.stringify(manifestForZip, null, 2), { name: 'appliance.json' });

  const within = outputFolder('.', outputPath);
  const target = fileBehind(outputPath);
  const output = outputPatterns(outputPath, target);
  if (appliance.type === ApplianceType.container) {
    packageContainerSource(archive, output);
  } else if (appliance.type === ApplianceType.framework) {
    packageFramework(archive, appliance, lambdaPrep, stagingDir, output);
  } else {
    packageBundle(archive, undefined, undefined, output);
  }

  // Opened only now, so nothing is left open when the project cannot be packaged.
  await writeArchive(archive, target, { within });

  const stats = fs.statSync(outputPath);
  return { outputPath, sizeBytes: stats.size };
}

/** Ignore patterns for the file that the zip replaces, under every name that it
 *  has in the project: each zip would hold the one before. */
function outputPatterns(outputPath: string, target: string): string[] {
  const isTarget = sameFileAs(target);
  const names = isTarget ? [...filesIn('.')].filter(isTarget) : [];
  const folder = path.dirname(path.resolve(outputPath));
  if (fs.existsSync(folder)) {
    const file = path.join(fs.realpathSync(folder), path.basename(outputPath));
    const relative = path.relative(fs.realpathSync('.'), file);
    if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) names.push(relative);
  }
  return names.map((name) =>
    name
      .split(path.sep)
      .join('/')
      .replace(/[*?[\]{}()!+@#\\]/g, '?')
  );
}

/** Tells if a path leads to `target`: through a link, or with other letters
 *  where upper and lower case are the same. Null when there is no such file. */
function sameFileAs(target: string): ((file: string) => boolean) | null {
  const stat = (file: string) => {
    try {
      return fs.statSync(file, { bigint: true });
    } catch {
      return undefined;
    }
  };
  const existing = stat(target);
  if (!existing?.isFile()) return null;
  return (file) => {
    const other = stat(file);
    return other?.ino === existing.ino && other.dev === existing.dev;
  };
}

function* filesIn(folder: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return; // The archive fails for it, when it is not excluded.
  }
  for (const entry of entries) {
    const file = path.join(folder, entry.name);
    if (!entry.isDirectory()) yield file;
    else if (entry.name !== '.git') yield* filesIn(file);
  }
}

/** The project's own files only: what a link leads to outside its folder is not read. */
function refuseLinkOut(folder: string, file: string): void {
  if (leadsOut(folder, path.resolve(folder, file))) {
    throw new Error(manifestProblem('folder.link:used', [], file, true).message);
  }
}

/** What goes into an app goes to everyone who installs it. */
function refuseKey(projectDir: string, file: string): void {
  const size = fs.lstatSync(path.join(projectDir, file)).size;
  if (isPrivateKey(projectFolder(projectDir), file, size)) {
    throw new Error(manifestProblem('folder.key:payload', [], file).message);
  }
}

/** What to look at once more in an app that can be packaged as it is. */
export const noteSecrets = (manifest: ApplianceV2): string[] =>
  checkManifest(manifest, { isAppFile: true })
    .filter(({ code }) => code === 'env.secret' || code === 'command.secret')
    .map(({ message }) => `Note: ${message}`);

/** The manifest of a project, when `appliance package` can make an app file from it and its folder. */
export function packableManifest(
  raw: unknown,
  projectDir?: string,
  file = 'appliance.json',
  options: FolderOptions = {}
): ApplianceV2 {
  const found = checkManifest(raw, { file });
  const problems = withoutNotes(
    projectDir ? [...found, ...checkFolder(raw, projectFolder(projectDir), found, options)] : found
  );
  if (problems.length) throw new ManifestError(file, problems);
  return applianceV2Input.parse(withoutSchemaField(raw));
}

/** Build/copy v2 payload leaves, then write one runnable bundle. */
export async function packageRunnableAppliance(options: RunnablePackageOptions): Promise<WriteBundleResult> {
  return withTempFolder((stagingDir) => writeRunnableAppliance(options, stagingDir));
}

async function writeRunnableAppliance(options: RunnablePackageOptions, stagingDir: string): Promise<WriteBundleResult> {
  const projectDir = path.resolve(options.projectDir);
  const files: BundleFileInput[] = [];
  const imageLeaves = collectImageLeaves(options.manifest);
  const selectedImages = resolveSelections('--image', options.images ?? [], imageLeaves);
  const selectedBuilds = resolveSelections('--build', options.builds ?? [], imageLeaves);
  const prebuilt: string[] = [];
  let buildImage = options.buildImage;

  options.onStage?.('Staging runnable payloads…');
  for (const leaf of imageLeaves) {
    const image = selectedImages.get(leaf.path);
    const build = selectedBuilds.get(leaf.path);
    if (image && build) throw new Error(`${leaf.path} has both --image and --build; use one.`);
    if (image && isImageTarPath(projectDir, image)) {
      const localPath = path.resolve(projectDir, image);
      if (!fs.existsSync(localPath)) throw new Error(`image tar not found: ${image}`);
      const stat = fs.lstatSync(localPath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`--image tar must be a regular file: ${image}`);
      prebuilt.push(localPath);
      const staged = path.join(stagingDir, `${files.length}.oci.tar`);
      writeSingleImage(localPath, leaf.platform, staged);
      files.push({ path: leaf.path, sourcePath: staged });
      continue;
    }
    if (!image && !build && options.manifest.type === 'compound') {
      const name = leaf.service.join('.');
      throw new Error(
        `Service '${name}' needs an image: --build ${name}=<folder with its Dockerfile>, or --image ${name}=<ref>.`
      );
    }
    const staged = path.join(stagingDir, `${files.length}.oci.tar`);
    buildImage ??= hostContexts(projectDir, imageBuilder(projectDir));
    await buildImage(image ? { ref: image } : buildSource(build ?? '.'), leaf.platform, staged);
    writeSingleImage(staged, leaf.platform, staged);
    files.push({ path: leaf.path, sourcePath: staged });
  }

  collectBinaryPayloads(options.manifest, projectDir, files);
  collectAssets(options.manifest, projectDir, files);
  const within = outputFolder(projectDir, options.outputPath);
  const target = fileBehind(options.outputPath);
  const isTarget = sameFileAs(target);
  const isOutput = (file: string) => path.resolve(file) === path.resolve(options.outputPath) || !!isTarget?.(file);
  if (prebuilt.some(isOutput)) throw new Error('The output would replace the file given with --image.');
  options.onStage?.(options.signingKeyPath ? 'Writing and signing hand-off file…' : 'Writing unsigned hand-off file…');
  const written = await writeBundle({
    outputPath: target,
    manifest: options.manifest,
    files: files.filter(({ sourcePath }) => !isOutput(sourcePath!)),
    signingKeyPath: options.signingKeyPath,
    within,
    check: (file) => {
      options.onStage?.('Verifying hand-off file…');
      verifyBundle(file);
    },
  });
  return { ...written, outputPath: path.resolve(options.outputPath) };
}

/** `<folder>[#<Dockerfile>]`, both relative to the project. */
function buildSource(value: string): ImageSource {
  const [context, dockerfile] = value.split('#');
  return { context: context || '.', ...(dockerfile ? { dockerfile } : {}) };
}

/** What `appliance package` builds from, for the look at the folder before it. */
export function buildFolders(projectDir: string, images: string[], builds: string[]): FolderOptions {
  const contexts = builds.map((build) => {
    const { context } = buildSource(build.slice(build.indexOf('=') + 1)) as { context: string };
    return path.relative(projectDir, path.resolve(projectDir, context)).split(path.sep).join('/');
  });
  return { isBuilt: !images.length && !builds.length, contexts };
}

/** Find build folders under the project on this computer. */
export function hostContexts(projectDir: string, build: BuildImage): BuildImage {
  const looked = new Set<string>();
  return (source, platform, destination) => {
    if ('ref' in source) return build(source, platform, destination);
    const context = path.resolve(projectDir, source.context);
    if (!fs.existsSync(path.join(context, source.dockerfile ?? 'Dockerfile'))) {
      throw new Error('Container runnable packaging needs a Dockerfile or --image <ref-or-tar>.');
    }
    const dockerfile = source.dockerfile ?? 'Dockerfile';
    for (const name of [dockerfile, `${dockerfile}.dockerignore`, '.dockerignore']) refuseLinkOut(context, name);
    // Once for all platforms: an image is built for each.
    if (!looked.has(`${context}#${dockerfile}`)) {
      const problems = checkContext(projectFolder(context, { isStrict: true }), {
        dockerfile: dockerfile.split(path.sep).join('/'),
      });
      if (problems.length) throw new ManifestError(path.relative(projectDir, context) || 'This folder', problems);
      looked.add(`${context}#${dockerfile}`);
    }
    return build({ ...source, context }, platform, destination);
  };
}

/** A file, unless it can only be an image name: `org/name:tag` has a
 *  slash too, but nothing by that name is on disk. */
function isImageTarPath(projectDir: string, value: string): boolean {
  return /\.tar$|\\|^\.{0,2}\//.test(value) || fs.existsSync(path.resolve(projectDir, value));
}

interface ImageLeaf {
  platform: string;
  path: string;
  service: string[];
}

function collectImageLeaves(manifest: ApplianceV2): ImageLeaf[] {
  const leaves: ImageLeaf[] = [];
  const visit = (node: ApplianceV2 | ApplianceV2Service, service: string[]) => {
    if (node.type === 'container') {
      for (const [platform, image] of Object.entries(node.payload.images)) {
        leaves.push({ platform, path: image.path, service });
      }
    } else if (node.type === 'compound') {
      for (const [name, child] of Object.entries(node.services)) visit(child, [...service, name]);
    }
  };
  visit(manifest, []);
  return leaves;
}

function resolveSelections(flag: '--image' | '--build', values: string[], leaves: ImageLeaf[]): Map<string, string> {
  const selected = new Map<string, string>();
  for (const value of values) {
    const equals = value.indexOf('=');
    if (equals < 0) {
      if (leaves.length !== 1) throw new Error(`A bare ${flag} value requires exactly one image in the manifest.`);
      selected.set(leaves[0].path, value);
      continue;
    }
    const selector = value.slice(0, equals);
    const target = value.slice(equals + 1);
    if (!target) throw new Error(`${flag} has nothing after '=': ${value}`);
    const byService = leaves.filter((leaf) => leaf.service.length > 0 && leaf.service.join('.') === selector);
    if (byService.length > 0) {
      if (byService.length > 1 && target.endsWith('.tar')) {
        throw new Error(`${flag} ${selector} covers several platforms; select each payload image path instead.`);
      }
      for (const leaf of byService) selected.set(leaf.path, target);
      continue;
    }
    const byPath = leaves.filter((leaf) => leaf.path === selector);
    const matches = byPath.length > 0 ? byPath : leaves.filter((leaf) => leaf.platform === selector);
    if (matches.length === 0) throw new Error(`${flag} selector does not match the manifest: ${selector}`);
    if (matches.length > 1) {
      throw new Error(`${flag} selector ${selector} is ambiguous; select the full payload image path instead.`);
    }
    selected.set(matches[0].path, target);
  }
  return selected;
}

function collectBinaryPayloads(manifest: ApplianceV2, projectDir: string, files: BundleFileInput[]): void {
  const roots = new Set<string>();
  const visit = (node: ApplianceV2 | ApplianceV2Service) => {
    if (node.type === 'binary') {
      for (const target of Object.values(node.payload.targets)) {
        if (!roots.has(target.root)) {
          roots.add(target.root);
          addDirectoryFiles(projectDir, target.root, files);
        }
        const entrypoint = path.join(projectDir, ...target.root.split('/'), ...target.entrypoint.split('/'));
        refuseLinkOut(projectDir, `${target.root}/${target.entrypoint}`);
        if (!fs.existsSync(entrypoint) || !fs.lstatSync(entrypoint).isFile()) {
          throw new Error(`Binary entrypoint is missing or not a regular file: ${target.root}/${target.entrypoint}`);
        }
      }
    } else if (node.type === 'compound') {
      for (const service of Object.values(node.services)) visit(service);
    }
  };
  visit(manifest);
}

function collectAssets(manifest: ApplianceV2, projectDir: string, files: BundleFileInput[]): void {
  for (const asset of [manifest.assets?.icon, manifest.assets?.readme]) {
    if (!asset) continue;
    const sourcePath = path.join(projectDir, ...asset.split('/'));
    refuseLinkOut(projectDir, asset);
    if (!fs.existsSync(sourcePath) || !fs.lstatSync(sourcePath).isFile()) {
      throw new Error(`Manifest asset is missing or not a regular file: ${asset}`);
    }
    refuseKey(projectDir, asset);
    files.push({ path: asset, sourcePath });
  }
}

function addDirectoryFiles(projectDir: string, root: string, files: BundleFileInput[]): void {
  const sourceRoot = path.join(projectDir, ...root.split('/'));
  refuseLinkOut(projectDir, root);
  if (!fs.existsSync(sourceRoot) || !fs.lstatSync(sourceRoot).isDirectory()) {
    throw new Error(`Binary target root is missing or not a directory: ${root}`);
  }
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(TEMP_PREFIX)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Binary payload may not contain symlinks: ${absolute}`);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        const relative = path.relative(projectDir, absolute).split(path.sep).join('/');
        refuseKey(projectDir, relative);
        files.push({ path: relative, sourcePath: absolute });
      } else {
        throw new Error(`Binary payload may contain only regular files and directories: ${absolute}`);
      }
    }
  };
  walk(sourceRoot);
}

type FrameworkAppliance = Extract<ApplianceFullInput, { type: 'framework' }>;

/**
 * Container appliances ship their build context: Dockerfile + source.
 * `.dockerignore` leaves out of the zip what it leaves out of a local
 * `docker build .`, and `appliance check` looks at the same files.
 */
function packageContainerSource(archive: archiver.Archiver, output: string[]) {
  if (!fs.existsSync('Dockerfile')) {
    throw new Error('Container appliances need a Dockerfile next to appliance.json.');
  }
  console.error(chalk.dim('Packaging container build context (built server-side).'));
  const isOutput = ignoredBy([...output, ...ALWAYS_EXCLUDES].join('\n'));
  for (const name of filesToBuild(projectFolder('.', { isStrict: true })))
    if (!isOutput.has(name)) archive.file(name, { name });
}

function packageFramework(
  archive: archiver.Archiver,
  appliance: FrameworkAppliance,
  lambdaPrep: boolean,
  stagingDir: string,
  output: string[]
) {
  const framework = appliance.framework === 'auto' ? detectFramework() : appliance.framework;

  if (!lambdaPrep) {
    // Container-runtime target: the server generates a Dockerfile and
    // builds from source — dependencies install inside the image, so
    // host node_modules/venvs are excluded noise, not payload.
    console.error(chalk.dim('Packaging framework source (built server-side).'));
    packageBundle(archive, undefined, appliance.includes, [...output, ...(appliance.excludes ?? [])]);
    return;
  }

  const venv = path.join(stagingDir, PYTHON_VENV_DIR);
  installDependencies(framework, venv, stagingDir);

  const port = appliance.port ?? 8080;
  const startCommand = appliance.scripts?.start ?? defaultStartCommand(framework);
  const lines = ['#!/bin/bash', `export PORT=${port}`];
  if (framework === 'python') {
    lines.push(`source ${PYTHON_VENV_DIR}/bin/activate`);
  }
  lines.push(`exec ${startCommand}`);
  archive.append(lines.join('\n'), { name: LAUNCHER, mode: 0o755 });
  console.error(chalk.dim(`Generated ${LAUNCHER}: ${startCommand}`));

  const excludes = [...output, ...(appliance.excludes ?? []), LAUNCHER];
  if (fs.existsSync(venv)) {
    // Only an `includes` pattern can reach a folder whose name starts with a dot.
    const ignore = [...excludes, `${TEMP_PREFIX}*/**`];
    for (const pattern of appliance.includes ?? []) archive.glob(pattern, { cwd: stagingDir, ignore });
    excludes.push(`${PYTHON_VENV_DIR}/**`);
  }
  packageBundle(archive, framework, appliance.includes, excludes);
}

function installDependencies(framework: string | undefined, venv: string, stagingDir: string) {
  if (framework === 'python' && fs.existsSync('requirements.txt')) {
    console.error(chalk.dim('Creating virtual environment and installing dependencies...'));
    // pip unpacks sources in the temporary folder, which can lie in the project.
    const temp = path.join(stagingDir, `${TEMP_PREFIX}pip`);
    fs.mkdirSync(temp);
    const options = { stdio: SCRIPT_STDIO, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } };
    try {
      execFileSync('python', ['-m', 'venv', venv], options);
      // -I: not a `pip.py` of the project.
      const pip = ['-I', '-m', 'pip', 'install', '-r', 'requirements.txt', '-q'];
      execFileSync(environmentPython(venv), pip, options);
    } catch {
      throw new Error('Failed to install Python dependencies.');
    }
  }
}

function detectFramework(): string {
  if (fs.existsSync('package.json')) return 'node';
  if (fs.existsSync('requirements.txt')) return 'python';
  if (fs.existsSync('Pipfile')) return 'python';
  if (fs.existsSync('pyproject.toml')) return 'python';
  return 'node';
}

function defaultStartCommand(framework: string | undefined): string {
  if (framework === 'python') {
    return 'python app.py';
  }
  if (fs.existsSync('package.json')) {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf-8'));
    if (pkg.scripts?.start) return 'npm start';
  }
  return 'node index.js';
}

function packageBundle(archive: archiver.Archiver, framework?: string, includes?: string[], excludes?: string[]) {
  const defaultExcludes = framework === 'node' ? [] : ['node_modules/**'];
  // The zip gets the resolved manifest under this name, and unpacking a second
  // file of the same name would replace it.
  const ignorePatterns = ['appliance.json', ...ALWAYS_EXCLUDES, ...defaultExcludes, ...(excludes ?? [])];

  if (includes && includes.length > 0) {
    for (const pattern of includes) {
      archive.glob(pattern, { ignore: ignorePatterns });
    }
  } else {
    archive.glob('**/*', { ignore: ignorePatterns });
  }
}
