import { quote } from './quote';

/*
 * Every sentence about an `appliance.json`, under the code of its problem. The
 * codes are for programs and tests and stay; the words can change. What follows
 * a colon is no part of the code: it tells its sentences apart. Each row has a
 * broken file in `check.data.ts`, and a test fails for a row without one.
 */

type Sentence = (...values: never[]) => string;

const list = (values: readonly unknown[]): string => values.map(quote).join(', ');
export const orList = (values: readonly unknown[]): string =>
  values.length < 2 ? list(values) : `${list(values.slice(0, -1))} or ${quote(values[values.length - 1])}`;
const count = (n: number, one: string, several = `${one}s`): string => `${n} ${n === 1 ? one : several}`;

const PROCESSOR = ['is not a kind of processor.', 'Write "linux/arm64" or "linux/amd64".'] as const;
const PORT = ['is not a port number.', 'Write one from 1 to 65535, like 8080.'] as const;
const URL_PATH = ['must be', 'a path that begins with /, without ? or #, like /.'] as const;

/**
 * For a field with one value: what is said of a wrong one, and what to write.
 * A missing one gets the second half.
 */
export const VALUES = {
  'name.invalid': [
    "cannot be an app's name.",
    'Use lowercase letters, digits and dashes, 63 at most, beginning and ending with a letter or digit, like my-app.',
  ],
  'version.invalid': ['is not a version.', 'Write three numbers, like 0.1.0.'],
  'type.invalid': ['is not a type.', 'Write "container", "binary" or "compound".'],
  'payload.platform': PROCESSOR,
  'payload.platform:mac': ['is not a kind of Mac processor.', 'Write "macos/arm64" or "macos/amd64".'],
  'payload.path': ['must be', 'a path inside the app file that begins with payload/, like payload/image.tar.'],
  'payload.entrypoint': ['must be', 'the path of the program inside `root`, like bin/app.'],
  'ports.name': ['cannot name a port.', 'Use lowercase letters, digits and dashes, like web.'],
  'ports.guest': PORT,
  'ports.protocol': ['is not a protocol here.', 'Write "tcp" (a web page is served over TCP) or "udp".'],
  'ports.expose': [
    ':',
    'write "host" for a port that is reached from this computer, or "internal" for one that only the app\'s own parts reach.',
  ],
  'ui.path': URL_PATH,
  'mounts.name': ['cannot name a folder.', 'Use lowercase letters, digits and dashes, like data.'],
  'mounts.source': [
    ':',
    'write "volume" for a folder Appliance keeps for the app, or "host" for one the person chooses on their computer.',
  ],
  'mounts.guest': ['must be', 'a full path inside the app, like /data.'],
  'services.name': ['cannot name a service.', 'Use lowercase letters, digits and dashes, 63 at most, like api.'],
  'health.path': URL_PATH,
  'assets.path': ['must be', 'a path that begins with assets/, like assets/icon.png.'],
  'port.invalid': PORT,
  'platform.invalid': PROCESSOR,
} as const satisfies Record<string, readonly [string, string]>;

const V1_TYPES =
  'Write "framework" for a Node or Python project without a Dockerfile, or "container" for one with a Dockerfile.';

const range = (path: string, value: unknown, min: number, max: number): string => {
  const whole = typeof value === 'number' && !Number.isInteger(value) ? 'a whole number ' : '';
  return `\`${path}\` is ${quote(value)}. It can be ${whole}from ${min} to ${max}.`;
};

export const SENTENCES = {
  // The file.
  'file.missing': (dir: string, purpose: string) =>
    `There is no appliance.json in ${dir}, so there is nothing to ${purpose}.\n` +
    (purpose === 'package'
      ? 'Next: write one for the app, as in https://github.com/lab255/appliance.sh/blob/main/docs/runtime.md#package-an-app'
      : 'Next: run `appliance configure` there. It asks a few questions and writes the file.'),
  'file.not-found': (file: string) => `There is no file at ${file}.`,
  'file.stack': () =>
    'This folder holds a stack of several apps. Check each app in its own folder: `appliance check -d <folder>`.',
  'file.unreadable': (reason: string) => reason,
  'file.link': (file: string) =>
    `${file} is a link to a place outside its folder, so it is not read. Put the file itself in the folder.`,
  'file.code': (file: string) =>
    `${file} is code, and \`appliance check\` runs no code. Name an appliance.json with --file, or see what the code gives with \`appliance manifest read\`.`,
  'file.extension': (file: string) =>
    `A project to run needs a file that ends in .json. Rename ${file}, like appliance.json.`,
  'file.large': (file: string) => `${file} is larger than 256 KB, which is more than a project file can be.`,
  'file.key': (path: string) =>
    `\`${path}\` holds what looks like a private key. A project file is not a place for one. Take it out.`,
  'file.not-json': (file: string, mistake?: { line: number; column: number; reason: string }) =>
    mistake
      ? `${file} is not valid JSON at line ${mistake.line}, column ${mistake.column}: ${mistake.reason}`
      : `${file} is not valid JSON.`,
  'file.not-object': (file: string) => `${file} must be one object in braces, { … }.`,
  'manifest.missing': () =>
    'There is no `manifest` field, so Appliance cannot tell which kind of file this is. ' +
    'Write "manifest": "v1" for a project to run and deploy, or "manifest": "v2" for an app to package.',
  'manifest.unknown': (value: unknown) =>
    `${quote(value)} is not a kind of file this version knows. Write "v1" or "v2".`,

  // Any field.
  'field.unknown': (path: string, near?: string) =>
    `\`${path}\` is not a field of this file.${near ? ` Did you mean \`${near}\`?` : ''}`,
  'field.missing': (path: string, how = '') => `There is no \`${path}\`.${how && ` ${how}`}`,
  'field.type': (path: string, kind: string) => `\`${path}\` must be ${kind}.`,
  'field.type:number': (value: string) =>
    `${quote(value)} is a text. Write the number without quotes: ${Number(value)}.`,
  'field.choice': (path: string, value: unknown, choices: readonly unknown[]) =>
    `${quote(value)} is not a value of \`${path}\`. Write ${orList(choices)}.`,
  'field.range': range,
  'field.empty': (path: string) => `\`${path}\` is empty. Write something there, or leave the field out.`,
  other: (path: string, words: string) => (path ? `\`${path}\`: ${words}` : words),

  // An app to package.
  'version.missing': () => 'There is no version. Write three numbers, like 0.1.0.',
  'license.missing': () => "There is no licence. Write the id of the app's licence, like MIT.",
  'license.case': (value: unknown, id: string) => `${quote(value)} is not a licence id. Did you mean ${id}?`,
  'license.old': (value: unknown, newer: boolean) =>
    newer
      ? `${quote(value)} is an old id. Write ${value}-only or ${value}-or-later.`
      : `${quote(value)} is an old id that is no longer in the list of licences.`,
  'license.closed': (value: unknown) =>
    `${quote(value)}: an app file can name only an open licence today, by its id, like MIT. ` +
    'There is no value yet for an app that is not open.',
  'license.several': (value: unknown) =>
    `${quote(value)} names more than one licence. Today the file takes one id, like MIT.`,
  'license.unknown': (value: unknown) =>
    `${quote(value)} is not a licence id. The ids are listed at spdx.org/licenses, like MIT or Apache-2.0.`,
  'license.public-domain': (value: unknown) =>
    `${quote(value)} gives this app to everybody, to use and change without conditions. ` +
    'If that is not meant, write the licence you mean.',
  'publisher.missing': () => 'There is no `publisher`. Write who made the app: "publisher": { "name": "Your name" }.',
  'publisher.name': () => 'Write who made the app in `publisher.name`, in 100 characters at most.',
  'publisher.key': () =>
    '`publisher.keyId` is not in the form this version reads. Leave the field out unless the app file is signed.',
  'description.long': (length: number) => `The description has ${length} characters; 500 is the most.`,
  'kind.invalid': () => 'Write "kind": "runnable". It is the only kind there is.',
  'payload.missing': (path: string, type: unknown) =>
    type === 'binary'
      ? `There is no \`${path}\`: the file must name the built program, like "payload": ` +
        '{ "targets": { "linux/arm64": { "root": "payload/arm64", "entrypoint": "app" } } }.'
      : `There is no \`${path}\`: the file must name the built image, like "payload": ` +
        '{ "images": { "linux/arm64": { "path": "payload/image.tar" } } }. ' +
        '`appliance package --build` builds it from a Dockerfile.',
  'payload.empty': (path: string, what: string, example: string) =>
    `\`${path}\` names no ${what}. Name one for each kind of processor, like "${example}".`,
  'payload.here': (platforms: readonly string[], here: string) =>
    `This file has an image for ${platforms.join(', ')} only. This computer needs ${here}, ` +
    'so the app can be packaged here but not run here.',
  'payload.not-found': (value: unknown) => `${quote(value)} is named in the file and is not in the folder.`,
  'ports.twice': (name: unknown) => `The port ${quote(name)} is named twice.`,
  'ports.twice:number': (port: string) => `Port ${port} is listed twice.`,
  'ports.primary': (who: string, ports: number) =>
    `${who} has ${count(ports, 'port')} and Appliance cannot tell which is the main one. ` +
    'Mark one with "primary": true, or name it in `ui.port`.',
  'ui.port': (value: unknown, names: readonly string[]) =>
    names.length
      ? `\`ui.port\` is ${quote(value)}, and there is no port of that name. The ports are: ${list(names)}.`
      : `\`ui.port\` is ${quote(value)}, and the file lists no ports. Add one, like ` +
        '"ports": [{ "name": "web", "guest": 8080, "protocol": "tcp", "expose": "host" }].',
  'ui.reach': (value: unknown) =>
    `The page is on the port ${quote(value)}, which must be "protocol": "tcp" and "expose": "host" to be opened.`,
  'ui.service': (value: unknown, compound: boolean) =>
    !compound
      ? '`ui.service` is only for an app of several services.'
      : value === undefined
        ? 'An app of several services must say in `ui.service` which one serves the page.'
        : `\`ui.service\` is ${quote(value)}, and there is no service of that name.`,
  'mounts.name:twice': (name: unknown) => `The folder ${quote(name)} is named twice.`,
  'mounts.protected': (value: unknown) =>
    `${quote(value)} is a place the app's own system uses. Choose another, like /data.`,
  'mounts.overlap': (inner: unknown, outer: unknown) =>
    `${quote(inner)} lies inside another folder of this list, ${quote(outer)}. Each folder needs a place of its own.`,
  'mounts.read-only': (name: unknown) =>
    `Say whether the app may write to ${name === undefined ? 'this folder' : quote(name)}: "readOnly": false, or true.`,
  'egress.host:url': (value: unknown) =>
    `${quote(value)}: write only the name, like api.example.com, without https://, a path or a port.`,
  'egress.host:address': (value: unknown) =>
    `${quote(value)} is an address in numbers. Name the host instead, like api.example.com.`,
  'egress.host:wide': (value: unknown) =>
    `${quote(value)} would allow too much. Name the host, like api.example.com, or all under one name, like *.example.com.`,
  'egress.host': (value: unknown) => `${quote(value)} is not a host name. Write it in lowercase, like api.example.com.`,
  'egress.ports': (host: unknown) =>
    `Say which ports the app may reach at ${host === undefined ? 'this host' : quote(host)}, like "ports": [443].`,
  'env.name': (value: unknown) =>
    `${quote(value)} cannot name a variable. Use letters, digits and _, not beginning with a digit, like API_URL.`,
  'env.reserved': () => 'Names that begin with APPLIANCE_SVC_ are set by Appliance. Choose another name.',
  'env.value': (name: unknown) => `The value of ${quote(name)} must be a text in quotes, like "8080".`,
  'env.secret': (name: unknown) =>
    `The value of ${quote(name)} looks like a secret. Take it out of this file, and give it with --env-file when you deploy.`,
  'env.secret:app': (name: unknown) =>
    `The value of ${quote(name)} looks like a secret. ` +
    'Everyone who installs this app receives what is in `env`. Take it out if it is one.',
  'command.secret': (path: string) =>
    `\`${path}\` looks like it holds a secret. Everyone who installs this app receives it. Take it out if it is one.`,
  'resources.range': range,
  'assets.icon-type': () => 'The icon must be a PNG, JPEG or WebP picture.',
  'assets.readme-type': () => 'The readme must be a Markdown file, like assets/README.md.',
  'assets.not-found': (value: unknown) => `${quote(value)} is named in the file and is not in the folder.`,
  'assets.no-icon': () => 'No icon yet. Put a PNG in assets/ and name it here, like assets/icon.png.',
  'services.empty': () => 'An app of several services must list them in `services`.',
  'services.depth': (name: unknown) => `${quote(name)} is three levels down. Services can be grouped once, not twice.`,
  'services.twice': (name: unknown) =>
    `Two services are called ${quote(name)}. Each needs a name of its own in the whole app.`,
  'services.many': (services: number) => `The app has ${services} services; 16 is the most.`,
  'services.isolation': () => '`isolation` can be set only on a service of the first level.',
  'depends.unknown': (service: unknown, value: unknown) =>
    `${quote(service)} waits for ${quote(value)}, and there is no other service of that name.`,
  'depends.twice': (service: unknown, value: unknown) => `${quote(service)} lists ${quote(value)} twice.`,
  'depends.circle': (names: readonly string[]) =>
    `These services wait for each other in a circle: ${names.join(' → ')}. One of them must start without the other.`,
  'health.port': (service: unknown, value: unknown) =>
    `${quote(service)} is checked on the port ${quote(value)}, and it has no port of that name.`,
  'health.timing': (service: unknown, interval: number, timeout: number) =>
    `${quote(service)} is asked every ${count(interval, 'second')} and given ${count(timeout, 'second')} to answer. ` +
    'The answer time cannot be the longer one.',
  'health.command': () => 'Write the command that checks the service, like "command": ["/bin/check"].',

  // A project to run and deploy.
  'name.invalid:project': (value: unknown) =>
    `${quote(value)} cannot be an app's name. ` +
    'Use lowercase letters, digits and dashes, beginning and ending with a letter or digit, like my-app.',
  'type.invalid:project': (value: unknown) =>
    value === undefined ? `There is no \`type\`. ${V1_TYPES}` : `${quote(value)} is not a type. ${V1_TYPES}`,
  'port.missing': () => 'A project with a Dockerfile must say which port it listens on, like "port": 8080.',
  'framework.unknown': (value: unknown) =>
    `${quote(value)} is not a framework Appliance knows, so it is treated as Node. Write "node", "python" or "auto".`,
  'deploy.range': range,
  'dockerfile.missing': () =>
    'The type is "container" and there is no Dockerfile in this folder. Add one, or write "type": "framework".',
  'framework.none': () =>
    'This folder has no package.json and no Python project file, so it is built as Node and will likely fail. ' +
    'Say which it is in `framework`.',
  'start.none': (file: string, example: string) =>
    `There is no ${file} and no start command. Put the command in the file: "scripts": { "start": "${example}" }.`,

  // The folder.
  'folder.key': (path: string) =>
    `${path} looks like a private key. Everything in this folder can end up in the app. Keep keys outside it.`,
  'folder.key:build': (path: string) =>
    `${path} looks like a private key, and the app is built from all of this folder. ` +
    'Keep keys outside it, or name this file in .dockerignore.',
  'folder.key:payload': (path: string) =>
    `${path} looks like a private key, and everyone who installs this app would get it. Take it out.`,
  'folder.many': (most: number) =>
    `Only the first ${most} files of this folder were looked at. One after them can still be a private key.`,
  'folder.many:build': (most: number) =>
    `This folder holds more than ${most} files, too many to look for private keys in. ` +
    'Name in .dockerignore what the app does not need, like node_modules.',
  'folder.many:payload': (path: string, most: number) =>
    `${path} holds more than ${most} files, too many for an app. Take out what it does not need.`,
  'folder.ignore': (file: string) =>
    `${file} is larger than 8 MB, which is too large to read. ` +
    'Name whole folders in it, or patterns like *.log, and not each file.',
  'folder.link': (path: string) =>
    `${path} is a link to a place outside this folder. What it leads to is not read, and is not in the app.`,
  'folder.link:used': (path: string, leadsOut: boolean) =>
    leadsOut
      ? `${path} is a link to a place outside this folder, so it is not read. Put the file itself in the folder.`
      : `${path} is a link. Put the file itself there.`,
} as const satisfies Record<string, Sentence>;
