import * as path from 'node:path';
import chalk from 'chalk';
import * as prompts from '@inquirer/prompts';
import { ApplianceFramework, ApplianceInput, AppliancePlatform, ApplianceType, dnsName } from '@appliance.sh/sdk';
import { hasProjectFile, writeProjectFile } from '../utils/project-file.js';
import { dnsLabel, parseExposedPort } from '../utils/sandbox.js';

/** What the folder itself says about its app: the first answers to offer. */
export function guessManifest(dir: string): Partial<ApplianceInput> {
  const app = { manifest: 'v1' as const, name: dnsLabel(path.basename(dir)) };
  const dockerfile = path.join(dir, 'Dockerfile');
  if (!hasProjectFile(dir, 'Dockerfile')) {
    // `auto` knows Python only by its list of packages, and takes the rest for Node.
    const isPython = !hasProjectFile(dir, 'package.json') && hasProjectFile(dir, 'app.py');
    const framework = isPython ? ApplianceFramework.Python : ApplianceFramework.Auto;
    return { ...app, type: ApplianceType.framework, framework };
  }
  return { ...app, type: ApplianceType.container, port: parseExposedPort(dockerfile) ?? 8080 };
}

/** Answers that are there before a question is asked: what the flags of `configure` say, as it was typed. */
export interface Answers {
  name?: string;
  type?: string;
  framework?: string;
  port?: number | string;
  platform?: string;
}

/**
 * Asks for what `appliance.json` holds, with `current` as the answers to offer.
 * It asks nothing that `given` answers. That is not checked here.
 */
export async function askForManifest(current: Partial<ApplianceInput>, given: Answers = {}): Promise<ApplianceInput> {
  const name = given.name ?? (await promptForApplianceName(current));
  const type = given.type ?? (await promptForApplianceType(current));
  const extra = given.port === undefined ? {} : { port: given.port };
  if (type === ApplianceType.framework) {
    const framework = given.framework ?? (await promptForApplianceFramework(current));
    const platform = given.platform ?? (await promptForAppliancePlatform(current));
    return { ...current, name, type, framework, platform, ...extra } as ApplianceInput;
  }
  if (type === ApplianceType.container) {
    const port = given.port ?? (await promptForAppliancePort(current));
    const platform = given.platform ?? (await promptForAppliancePlatform(current));
    const manifest = { ...current, name, type, port, platform } as ApplianceInput & { framework?: string };
    // Of a project that was none. Another field of this name is not ours.
    if (current.type !== ApplianceType.container) delete manifest.framework;
    return manifest;
  }
  if (given.type || type === ApplianceType.other) return { ...current, name, type } as ApplianceInput;
  // promptForApplianceType only offers framework/container/other
  // today. Desktop appliances are configured by hand (or via a
  // future wizard that knows about platforms + builder).
  throw new Error(`Interactive configuration for type '${type}' is not implemented`);
}

/** The same without a question: `current` is the answer to what `given` leaves open. */
export function fillManifest(current: Partial<ApplianceInput>, given: Answers): ApplianceInput {
  const type = given.type ?? current.type;
  const port = type === ApplianceType.container ? { port: 8080 } : {};
  const manifest = { ...port, ...current, ...given } as ApplianceInput & { framework?: string };
  const isSwitched = type === ApplianceType.container && current.type !== ApplianceType.container;
  if (isSwitched && given.framework === undefined) delete manifest.framework;
  return manifest;
}

/**
 * Offers to write the missing `appliance.json` of the app in `dir`. Returns
 * whether it did. Never replaces a file: one that appears in the meantime is
 * an error.
 */
export async function offerManifest(dir: string): Promise<boolean> {
  const file = path.join(dir, 'appliance.json');
  console.log(`There is no appliance.json in ${dir}. It tells Appliance how to run your app.`);
  if (!(await prompts.confirm({ message: `Write ${file} now?`, default: true }))) return false;
  const text = JSON.stringify(await askForManifest(guessManifest(dir)), null, 2);
  writeProjectFile(file, `${text}\n`, true);
  console.log(`${chalk.green('✓')} wrote ${file}`);
  console.log(chalk.dim(text));
  return true;
}

export const promptForApplianceName = (config?: Partial<ApplianceInput>) => {
  const name = prompts.input({
    message: `What's the name of your appliance?`,
    default: config?.name,
    validate: (value) => dnsName.safeParse(value).success || 'Use lowercase letters, digits and hyphens.',
  });

  return name;
};

export const promptForApplianceType = (config: Partial<ApplianceInput>) => {
  const type = prompts.select<ApplianceType>({
    message: `Choose a type:`,
    choices: [ApplianceType.framework, ApplianceType.container],
    default: config?.type ?? ApplianceType.framework,
  });

  return type;
};

export const promptForApplianceFramework = (config: Partial<ApplianceInput>) => {
  const framework = prompts.select<ApplianceFramework>({
    message: `Choose a framework:`,
    choices: [ApplianceFramework.Auto, ApplianceFramework.Node, ApplianceFramework.Python],
    default: (config.type === ApplianceType.framework ? config.framework : undefined) ?? ApplianceFramework.Auto,
  });

  return framework;
};

export const promptForAppliancePlatform = (config: Partial<ApplianceInput>) => {
  const current = config.type === ApplianceType.container ? (config as Record<string, unknown>).platform : undefined;
  const platform = prompts.select<AppliancePlatform>({
    message: 'Choose a platform:',
    choices: [
      { value: AppliancePlatform.LinuxAmd64, name: 'linux/amd64 (x86_64)' },
      { value: AppliancePlatform.LinuxArm64, name: 'linux/arm64 (ARM / Graviton)' },
    ],
    default: (current as AppliancePlatform) ?? AppliancePlatform.LinuxAmd64,
  });

  return platform;
};

export const promptForAppliancePort = (config: Partial<ApplianceInput>) => {
  const port = prompts.number<true>({
    message: 'What port should the app listen on?',
    min: 1,
    max: 65535,
    validate: (value) => !isNaN(parseInt(`${value}`)) || 'Please enter a valid port number',
    default: (config.type === ApplianceType.container ? config.port : undefined) ?? 8080,
  });

  return port;
};
