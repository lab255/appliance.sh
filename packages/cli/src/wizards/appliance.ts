import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import * as prompts from '@inquirer/prompts';
import { ApplianceFramework, ApplianceInput, AppliancePlatform, ApplianceType, dnsName } from '@appliance.sh/sdk';
import { dnsLabel, parseExposedPort } from '../utils/sandbox.js';

/** What the folder itself says about its app: the first answers to offer. */
export function guessManifest(dir: string): Partial<ApplianceInput> {
  const app = { manifest: 'v1' as const, name: dnsLabel(path.basename(dir)) };
  const dockerfile = path.join(dir, 'Dockerfile');
  if (!fs.existsSync(dockerfile)) {
    // `auto` knows Python only by its list of packages, and takes the rest for Node.
    const isPython = !fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'app.py'));
    const framework = isPython ? ApplianceFramework.Python : ApplianceFramework.Auto;
    return { ...app, type: ApplianceType.framework, framework };
  }
  return { ...app, type: ApplianceType.container, port: parseExposedPort(dockerfile) ?? 8080 };
}

/** Asks for what `appliance.json` holds, with `current` as the answers to offer. */
export async function askForManifest(current: Partial<ApplianceInput>): Promise<ApplianceInput> {
  const name = await promptForApplianceName(current);
  const type = await promptForApplianceType(current);
  if (type === ApplianceType.framework) {
    const framework = await promptForApplianceFramework(current);
    const platform = await promptForAppliancePlatform(current);
    return { ...current, name, type, framework, platform } as ApplianceInput;
  }
  if (type === ApplianceType.container) {
    const port = await promptForAppliancePort(current);
    const platform = await promptForAppliancePlatform(current);
    const manifest = { ...current, name, type, port, platform } as ApplianceInput & { framework?: string };
    delete manifest.framework; // means nothing for a container
    return manifest;
  }
  if (type === ApplianceType.other) return { ...current, name, type } as ApplianceInput;
  // promptForApplianceType only offers framework/container/other
  // today. Desktop appliances are configured by hand (or via a
  // future wizard that knows about platforms + builder).
  throw new Error(`Interactive configuration for type '${type}' is not implemented`);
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
  // On Windows `wx` follows a link to a file that is not there, and creates that one.
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`${file} is a link to a file that does not exist. Nothing was written.`);
  }
  fs.writeFileSync(file, `${text}\n`, { flag: 'wx' });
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
