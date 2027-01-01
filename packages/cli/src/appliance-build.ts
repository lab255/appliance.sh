import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureHelperBinOnPath } from '@appliance.sh/helper';
import { manifestKind, manifestProblem } from '@appliance.sh/sdk';
import {
  enterApplianceDir,
  extractApplianceFile,
  hasManifest,
  missingManifest,
  registerManifestOptions,
  resolveApplianceDir,
} from './utils/common.js';
import {
  buildApplianceZip,
  buildFolders,
  hostContexts,
  noteSecrets,
  packableManifest,
  packageRunnableAppliance,
} from './utils/build-package.js';
import { readManifestFile } from './utils/project-file.js';
import { imageBuilder } from './utils/image-build.js';
import { inQuotes } from './utils/errors.js';
import { howToRun } from './utils/run-hint.js';
import { withTempFolder } from './utils/temp-folder.js';
import chalk from 'chalk';

// When invoked directly (commander dispatch covers this too), make
// sure helper-installed docker / kubectl / crane resolve on PATH.
ensureHelperBinOnPath();

const DEFAULT_OUTPUT = 'appliance.zip';

const program = new Command();
const packageMode = process.argv[1]?.endsWith('appliance-package') ?? false;

if (packageMode) {
  const collect = (value: string, previous: string[]) => [...previous, value];
  registerManifestOptions(program)
    .description('package a manifest v2 project as a runnable .appliance.zip bundle')
    .option('-o, --out <file>', 'output file (defaults to <manifest-name>.appliance.zip)')
    .option('--sign <dev-key-file>', 'sign with a local development Ed25519 key file')
    .option('--json', 'emit package stage/error/result events for the desktop bridge')
    .option(
      '--image <selector=ref-or-tar>',
      'use a prebuilt image ref/tar (repeatable; selector is a service, platform or payload path)',
      collect,
      []
    )
    .option(
      '--build <selector=folder[#Dockerfile]>',
      'build an image from a folder (repeatable; same selectors as --image)',
      collect,
      []
    )
    .option('--vm <name>', 'build the images in this VM instead of with Docker on this computer')
    .action(async () => {
      const opts = program.opts<{
        out?: string;
        sign?: string;
        image: string[];
        build: string[];
        vm?: string;
        json?: boolean;
        file?: string;
        directory?: string;
      }>();
      const emit = (event: object) => console.log(JSON.stringify(event));
      const stage = (message: string) => (opts.json ? emit({ type: 'stage', message }) : console.log(message));
      const projectDir = resolveApplianceDir(program);
      const manifestPath =
        opts.file && opts.file !== 'appliance.json'
          ? path.resolve(process.cwd(), opts.file)
          : path.join(projectDir, 'appliance.json');
      const isNamed = program.getOptionValueSource('file') === 'cli';
      if (!isNamed && !fs.lstatSync(manifestPath, { throwIfNoEntry: false })) {
        const error = manifestProblem('file.missing', [], projectDir, 'package').message;
        if (opts.json) emit({ type: 'error', error });
        else console.error(chalk.red(error));
        process.exit(1);
      }

      try {
        stage('Validating manifest…');
        const raw = readManifestFile(manifestPath);
        if (manifestKind(raw) === 'v1') {
          throw new Error(
            'This is a manifest v1 source project. `appliance package` needs a manifest v2, which you write yourself: ' +
              'https://github.com/lab255/appliance.sh/blob/main/docs/runtime.md#package-an-app\n' +
              `Next: to run this project as it is, use ${howToRun(manifestPath)}.`
          );
        }
        const manifest = packableManifest(
          raw,
          projectDir,
          path.basename(manifestPath),
          buildFolders(projectDir, opts.image, opts.build)
        );
        const outputPath = path.resolve(opts.out ?? `${manifest.name}.appliance.zip`);
        const result = await packageRunnableAppliance({
          manifest,
          projectDir,
          outputPath,
          signingKeyPath: opts.sign ? path.resolve(opts.sign) : undefined,
          images: opts.image,
          builds: opts.build,
          buildImage: opts.vm ? hostContexts(projectDir, imageBuilder(projectDir, opts.vm)) : undefined,
          onStage: stage,
        });
        for (const note of noteSecrets(manifest)) stage(note);
        if (opts.json) {
          emit({
            type: 'result',
            result: {
              outputPath: result.outputPath,
              digest: result.digest,
              sizeBytes: result.sizeBytes,
              name: result.manifest.name,
              version: result.manifest.version,
              signatureStatus: result.keyId ? 'signed' : 'unsigned',
              keyId: result.keyId,
            },
          });
          return;
        }
        const sizeMb = (result.sizeBytes / 1024 / 1024).toFixed(1);
        console.log(chalk.green(`Packaged: ${result.outputPath} (${sizeMb} MB)`));
        console.log(chalk.dim(`Digest: ${result.digest}`));
        if (result.keyId) console.log(`Publisher keyId: ${result.keyId}`);
        console.log(`Next: install it with \`appliance runtime install ${inQuotes(result.outputPath)}\``);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (opts.json) emit({ type: 'error', error: message });
        else console.error(chalk.red(message));
        process.exit(1);
      }
    });
} else {
  registerManifestOptions(program)
    .description('build an appliance and package it as appliance.zip')
    .option('-o, --output <output>', 'output file', DEFAULT_OUTPUT)
    .option(
      '--upload-url <url>',
      'after packaging, PUT the zip to this URL (plumbing: the desktop deploy wizard mints a one-time ' +
        'upload URL via the api-server and drives this command through the bundled CLI); without an ' +
        'explicit -o the zip is written to a temp file and removed after the upload'
    )
    .option(
      '--no-lambda-prep',
      'skip Lambda zip-runtime prep (host-side dependency install + run.sh) for framework apps — pass ' +
        'when the target base builds container images from source'
    )
    .option('--json', 'emit NDJSON progress events (type: log | error | result) instead of human output')
    .action(async () => {
      const opts = program.opts<{ output: string; uploadUrl?: string; lambdaPrep: boolean; json?: boolean }>();
      const json = Boolean(opts.json);
      const emit = (event: object) => console.log(JSON.stringify(event));
      const info = (message: string, human: string = message) =>
        json ? emit({ type: 'log', level: 'info', message }) : console.log(human);
      const fail = (message: string): never => {
        if (json) emit({ type: 'error', error: message });
        else console.error(chalk.red(message));
        return process.exit(1);
      };

      const namedOutput = path.resolve(opts.output);
      try {
        enterApplianceDir(program);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
      if (!hasManifest(program)) return fail(missingManifest(process.cwd(), 'build'));
      const applianceFile = await extractApplianceFile(program);
      if (!applianceFile.success) {
        return fail(applianceFile.error.message);
      }

      // With --upload-url the zip is a transport detail, not an artifact
      // the user asked to keep: write it into a temp dir unless they
      // named an output explicitly, and always remove the temp copy.
      const outputExplicit = program.getOptionValueSource('output') !== 'default';
      const run = async (outputPath: string): Promise<void> => {
        const result = await buildApplianceZip({
          appliance: applianceFile.data,
          outputPath,
          lambdaPrep: opts.lambdaPrep,
        });
        const sizeMb = (result.sizeBytes / 1024 / 1024).toFixed(1);
        info(`Built: ${result.outputPath} (${sizeMb} MB)`, chalk.green(`Built: ${result.outputPath} (${sizeMb} MB)`));

        if (opts.uploadUrl) {
          info(`Uploading source (${sizeMb} MB)…`);
          const data = fs.readFileSync(result.outputPath);
          // Raw PUT, mirroring ApplianceClient.uploadBuild: the URL is
          // presigned/one-time-token authorized, so no request signing.
          const res = await fetch(opts.uploadUrl, {
            method: 'PUT',
            headers: { 'content-type': 'application/zip' },
            body: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
            signal: AbortSignal.timeout(300_000),
          });
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`upload failed: HTTP ${res.status}${body ? `: ${body}` : ''}`);
          }
          info('Source uploaded.', chalk.green('Source uploaded.'));
        }

        if (json) {
          emit({ type: 'result', result: { sizeBytes: result.sizeBytes, uploaded: Boolean(opts.uploadUrl) } });
        }
      };

      try {
        if (opts.uploadUrl && !outputExplicit) {
          await withTempFolder((folder) => run(path.join(folder, DEFAULT_OUTPUT)));
        } else {
          await run(namedOutput);
        }
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    });
}

program.parse(process.argv);
