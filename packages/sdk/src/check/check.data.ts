/*
 * One small broken file for each sentence, with what `appliance check` says.
 * `key` is the row in `sentences.ts`. `text` is a file that is not JSON, `v1`
 * and `v2` change a few fields of a good file (undefined takes a field out), and
 * `folder` holds the files next to it: a text, or `->` and where a link leads.
 */

export interface Row {
  key: string;
  path: string;
  says: string;
  text?: string;
  raw?: unknown;
  v1?: Record<string, unknown>;
  v2?: Record<string, unknown>;
  folder?: Record<string, string>;
  here?: string;
  /** The commands take such a file, and `check` still says that something is wrong. */
  isException?: boolean;
  /** It is about the shape, so the schema refuses the file, too. */
  isShape?: boolean;
}

export const V1 = { manifest: 'v1', type: 'framework', name: 'shop', framework: 'node' };
export const V2 = {
  manifest: 'v2',
  kind: 'runnable',
  type: 'container',
  name: 'shop',
  version: '1.0.0',
  license: 'MIT',
  publisher: { name: 'Ada' },
  assets: { icon: 'assets/icon.png' },
  payload: { images: { 'linux/arm64': { path: 'payload/image.tar' } } },
  ui: { type: 'web', port: 'web' },
  ports: [{ name: 'web', guest: 8080, protocol: 'tcp', expose: 'host' }],
};
export const V1_FOLDER = { 'index.js': '' };
export const V2_FOLDER = { 'assets/icon.png': '' };

const port = V2.ports[0];
const payload = V2.payload;
const service = (more: object = {}) => ({ type: 'container', payload, ...more });
const services = (all: object, more: object = {}) => ({
  type: 'compound',
  payload: undefined,
  ui: undefined,
  ports: undefined,
  services: all,
  ...more,
});
const binary = {
  type: 'binary',
  payload: { targets: { 'linux/arm64': { root: 'payload/arm64', entrypoint: 'app' } } },
};
const mount = { name: 'data', source: 'volume', guest: '/data', readOnly: false };
const egress = (host: unknown, ports: unknown = [443]) => ({ network: { egress: [{ host, ports }] } });
const health = { type: 'http', port: 'web', path: '/' };
const SECRET = 'aB3xK9mQ2pL7vR5tY8wZ';

export const ROWS: Row[] = [
  // The file.
  {
    key: 'file.not-json',
    path: '',
    text: '{\n  "manifest": "v1",\n  "name": "shop",\n}',
    says: 'appliance.json is not valid JSON at line 3, column 17: there is a comma before the closing }. Remove it.',
  },
  {
    key: 'file.not-object',
    path: '',
    raw: [],
    isShape: true,
    says: 'appliance.json must be one object in braces, { … }.',
  },
  {
    key: 'manifest.missing',
    path: 'manifest',
    raw: { name: 'shop' },
    isShape: true,
    says: 'There is no `manifest` field, so Appliance cannot tell which kind of file this is. Write "manifest": "v1" for a project to run and deploy, or "manifest": "v2" for an app to package.',
  },
  {
    key: 'manifest.unknown',
    path: 'manifest',
    raw: { ...V1, manifest: 'v3' },
    isShape: true,
    says: '"v3" is not a kind of file this version knows. Write "v1" or "v2".',
  },

  // Any field.
  {
    key: 'field.unknown',
    path: 'colour',
    v2: { colour: 'red' },
    isShape: true,
    says: '`colour` is not a field of this file.',
  },
  {
    key: 'field.unknown',
    path: 'ports[0].protcol',
    v2: { ports: [{ ...port, protocol: undefined, protcol: 'tcp' }] },
    isShape: true,
    says: '`ports[0].protcol` is not a field of this file. Did you mean `protocol`?',
  },
  {
    key: 'field.unknown',
    path: 'prot',
    v1: { prot: 3000 },
    isException: true,
    isShape: true,
    says: '`prot` is not a field of this file. Did you mean `port`?',
  },
  {
    key: 'field.missing',
    path: 'services.api.health.type',
    v2: services({ api: service({ health: {} }) }),
    isShape: true,
    says: 'There is no `services.api.health.type`. Write "http", "tcp" or "exec".',
  },
  {
    key: 'field.missing',
    path: 'name',
    v2: { name: undefined },
    isShape: true,
    says: 'There is no `name`. Use lowercase letters, digits and dashes, 63 at most, beginning and ending with a letter or digit, like my-app.',
  },
  {
    key: 'field.missing',
    path: 'mounts[0].guest',
    v2: { mounts: [{ ...mount, guest: undefined }] },
    isShape: true,
    says: 'There is no `mounts[0].guest`. Write a full path inside the app, like /data.',
  },
  {
    key: 'field.type',
    path: 'ports',
    v2: { ui: undefined, ports: { web: 8080 } },
    isShape: true,
    says: '`ports` must be a list in brackets, [ … ].',
  },
  {
    key: 'field.type',
    path: 'scripts.start',
    v1: { scripts: { start: ['node'] } },
    isShape: true,
    says: '`scripts.start` must be a text in quotes.',
  },
  {
    key: 'field.type:number',
    path: 'replicas',
    v1: { replicas: '2' },
    isShape: true,
    says: '"2" is a text. Write the number without quotes: 2.',
  },
  {
    key: 'field.choice',
    path: 'platforms[0]',
    v2: { platforms: ['windows'] },
    isShape: true,
    says: '"windows" is not a value of `platforms[0]`. Write "ios" or "android".',
  },
  {
    key: 'field.choice',
    path: 'ui.type',
    v2: { ui: { type: 'page' } },
    isShape: true,
    says: '"page" is not a value of `ui.type`. Write "web" or "native".',
  },
  {
    key: 'field.range',
    path: 'services.api.restart.maxAttempts',
    v2: services({ api: service({ restart: { maxAttempts: 101 } }) }),
    isShape: true,
    says: '`services.api.restart.maxAttempts` is 101. It can be from 0 to 100.',
  },
  {
    key: 'field.empty',
    path: 'mounts[0].suggestedPath',
    v2: { mounts: [{ ...mount, source: 'host', suggestedPath: '' }] },
    isShape: true,
    says: '`mounts[0].suggestedPath` is empty. Write something there, or leave the field out.',
  },

  // An app to package.
  {
    key: 'name.invalid',
    path: 'name',
    v2: { name: 'My Shop' },
    isShape: true,
    says: '"My Shop" cannot be an app\'s name. Use lowercase letters, digits and dashes, 63 at most, beginning and ending with a letter or digit, like my-app.',
  },
  {
    key: 'version.missing',
    path: 'version',
    v2: { version: undefined },
    isShape: true,
    says: 'There is no version. Write three numbers, like 0.1.0.',
  },
  {
    key: 'version.invalid',
    path: 'version',
    v2: { version: 'one' },
    isShape: true,
    says: '"one" is not a version. Write three numbers, like 0.1.0.',
  },
  {
    key: 'license.missing',
    path: 'license',
    v2: { license: undefined },
    isShape: true,
    says: "There is no licence. Write the id of the app's licence, like MIT.",
  },
  {
    key: 'license.case',
    path: 'license',
    v2: { license: 'Apache 2.0' },
    says: '"Apache 2.0" is not a licence id. Did you mean Apache-2.0?',
  },
  {
    key: 'license.old',
    path: 'license',
    v2: { license: 'GPL-3.0' },
    says: '"GPL-3.0" is an old id. Write GPL-3.0-only or GPL-3.0-or-later.',
  },
  {
    key: 'license.old',
    path: 'license',
    v2: { license: 'wxWindows' },
    says: '"wxWindows" is an old id that is no longer in the list of licences.',
  },
  {
    key: 'license.closed',
    path: 'license',
    v2: { license: 'UNLICENSED' },
    says: '"UNLICENSED": an app file can name only an open licence today, by its id, like MIT. There is no value yet for an app that is not open.',
  },
  {
    key: 'license.several',
    path: 'license',
    v2: { license: 'MIT OR Apache-2.0' },
    says: '"MIT OR Apache-2.0" names more than one licence. Today the file takes one id, like MIT.',
  },
  {
    key: 'license.unknown',
    path: 'license',
    v2: { license: 'mine' },
    says: '"mine" is not a licence id. The ids are listed at spdx.org/licenses, like MIT or Apache-2.0.',
  },
  {
    key: 'license.public-domain',
    path: 'license',
    v2: { license: 'Unlicense' },
    says: '"Unlicense" gives this app to everybody, to use and change without conditions. If that is not meant, write the licence you mean.',
  },
  {
    key: 'publisher.missing',
    path: 'publisher',
    v2: { publisher: undefined },
    isShape: true,
    says: 'There is no `publisher`. Write who made the app: "publisher": { "name": "Your name" }.',
  },
  {
    key: 'publisher.name',
    path: 'publisher.name',
    v2: { publisher: {} },
    isShape: true,
    says: 'Write who made the app in `publisher.name`, in 100 characters at most.',
  },
  {
    key: 'publisher.key',
    path: 'publisher.keyId',
    v2: { publisher: { name: 'Ada', keyId: 'mine' } },
    isShape: true,
    says: '`publisher.keyId` is not in the form this version reads. Leave the field out unless the app file is signed.',
  },
  {
    key: 'description.long',
    path: 'description',
    v2: { description: 'x'.repeat(501) },
    isShape: true,
    says: 'The description has 501 characters; 500 is the most.',
  },
  {
    key: 'kind.invalid',
    path: 'kind',
    v2: { kind: 'app' },
    isShape: true,
    says: 'Write "kind": "runnable". It is the only kind there is.',
  },
  {
    key: 'type.invalid',
    path: 'type',
    v2: { type: 'web' },
    isShape: true,
    says: '"web" is not a type. Write "container", "binary" or "compound".',
  },
  {
    key: 'payload.missing',
    path: 'payload',
    v2: { payload: undefined },
    isShape: true,
    says: 'There is no `payload`: the file must name the built image, like "payload": { "images": { "linux/arm64": { "path": "payload/image.tar" } } }. `appliance package --build` builds it from a Dockerfile.',
  },
  {
    key: 'payload.missing',
    path: 'payload',
    v2: { type: 'binary', payload: undefined },
    isShape: true,
    says: 'There is no `payload`: the file must name the built program, like "payload": { "targets": { "linux/arm64": { "root": "payload/arm64", "entrypoint": "app" } } }.',
  },
  {
    key: 'payload.empty',
    path: 'payload.images',
    v2: { payload: { images: {} } },
    says: '`payload.images` names no image. Name one for each kind of processor, like "linux/arm64".',
  },
  {
    key: 'payload.platform',
    path: 'payload.images.arm64',
    v2: { payload: { images: { arm64: { path: 'payload/image.tar' } } } },
    isShape: true,
    says: '"arm64" is not a kind of processor. Write "linux/arm64" or "linux/amd64".',
  },
  {
    key: 'payload.platform:mac',
    path: 'native.macos.targets.linux/arm64',
    v2: {
      native: { macos: { unsandboxed: true, targets: { 'linux/arm64': { root: 'payload/mac', entrypoint: 'app' } } } },
    },
    isShape: true,
    says: '"linux/arm64" is not a kind of Mac processor. Write "macos/arm64" or "macos/amd64".',
  },
  {
    key: 'payload.path',
    path: 'payload.images.linux/arm64.path',
    v2: { payload: { images: { 'linux/arm64': { path: '../image.tar' } } } },
    says: '"../image.tar" must be a path inside the app file that begins with payload/, like payload/image.tar.',
  },
  {
    key: 'payload.entrypoint',
    path: 'payload.targets.linux/arm64.entrypoint',
    v2: { type: 'binary', payload: { targets: { 'linux/arm64': { root: 'payload/arm64', entrypoint: '/app' } } } },
    folder: { 'assets/icon.png': '', 'payload/arm64/app': '' },
    says: '"/app" must be the path of the program inside `root`, like bin/app.',
  },
  {
    key: 'payload.here',
    path: 'payload.images',
    v2: {},
    here: 'linux/amd64',
    says: 'This file has an image for linux/arm64 only. This computer needs linux/amd64, so the app can be packaged here but not run here.',
  },
  {
    key: 'payload.not-found',
    path: 'payload.targets.linux/arm64.entrypoint',
    v2: binary,
    folder: { 'assets/icon.png': '', 'payload/arm64/readme': '' },
    says: '"payload/arm64/app" is named in the file and is not in the folder.',
  },
  {
    key: 'ports.name',
    path: 'ports[0].name',
    v2: { ui: undefined, ports: [{ ...port, name: 'Web', primary: true }] },
    isShape: true,
    says: '"Web" cannot name a port. Use lowercase letters, digits and dashes, like web.',
  },
  {
    key: 'ports.guest',
    path: 'ports[0].guest',
    v2: { ports: [{ ...port, guest: 70000 }] },
    isShape: true,
    says: '70000 is not a port number. Write one from 1 to 65535, like 8080.',
  },
  {
    key: 'ports.protocol',
    path: 'ports[0].protocol',
    v2: { ports: [{ ...port, protocol: 'http' }] },
    isShape: true,
    says: '"http" is not a protocol here. Write "tcp" (a web page is served over TCP) or "udp".',
  },
  {
    key: 'ports.expose',
    path: 'ports[0].expose',
    v2: { ports: [{ ...port, expose: 'public' }] },
    isShape: true,
    says: '"public": write "host" for a port that is reached from this computer, or "internal" for one that only the app\'s own parts reach.',
  },
  {
    key: 'ports.twice',
    path: 'ports[1].name',
    v2: {
      ports: [
        { ...port, primary: true },
        { ...port, guest: 9000 },
      ],
    },
    says: 'The port "web" is named twice.',
  },
  {
    key: 'ports.twice:number',
    path: 'ports[1].guest',
    v2: { ports: [port, { ...port, name: 'api' }] },
    says: 'Port 8080/tcp is listed twice.',
  },
  {
    key: 'ports.primary',
    path: 'ports',
    v2: { ui: undefined, ports: [port, { ...port, name: 'api', guest: 9000 }] },
    says: 'The app has 2 ports and Appliance cannot tell which is the main one. Mark one with "primary": true, or name it in `ui.port`.',
  },
  {
    key: 'ui.port',
    path: 'ui.port',
    v2: { ui: { type: 'web', port: 'http' } },
    says: '`ui.port` is "http", and there is no port of that name. The ports are: "web".',
  },
  {
    key: 'ui.port',
    path: 'ui.port',
    v2: { ports: undefined },
    says: '`ui.port` is "web", and the file lists no ports. Add one, like "ports": [{ "name": "web", "guest": 8080, "protocol": "tcp", "expose": "host" }].',
  },
  {
    key: 'ui.reach',
    path: 'ui.port',
    v2: { ports: [{ ...port, expose: 'internal' }] },
    says: 'The page is on the port "web", which must be "protocol": "tcp" and "expose": "host" to be opened.',
  },
  {
    key: 'ui.path',
    path: 'ui.path',
    v2: { ui: { ...V2.ui, path: 'start' } },
    isShape: true,
    says: '"start" must be a path that begins with /, without ? or #, like /.',
  },
  {
    key: 'ui.service',
    path: 'ui.service',
    v2: { ui: { ...V2.ui, service: 'api' } },
    says: '`ui.service` is only for an app of several services.',
  },
  {
    key: 'ui.service',
    path: 'ui.service',
    v2: services({ api: service({ ports: [{ ...port, primary: true }] }) }, { ui: V2.ui }),
    says: 'An app of several services must say in `ui.service` which one serves the page.',
  },
  {
    key: 'ui.service',
    path: 'ui.service',
    v2: services({ api: service({ ports: [{ ...port, primary: true }] }) }, { ui: { ...V2.ui, service: 'web' } }),
    says: '`ui.service` is "web", and there is no service of that name.',
  },
  {
    key: 'mounts.name',
    path: 'mounts[0].name',
    v2: { mounts: [{ ...mount, name: 'My data' }] },
    isShape: true,
    says: '"My data" cannot name a folder. Use lowercase letters, digits and dashes, like data.',
  },
  {
    key: 'mounts.name:twice',
    path: 'mounts[1].name',
    v2: { mounts: [mount, { ...mount, guest: '/more' }] },
    says: 'The folder "data" is named twice.',
  },
  {
    key: 'mounts.source',
    path: 'mounts[0].source',
    v2: { mounts: [{ ...mount, source: 'disk' }] },
    isShape: true,
    says: '"disk": write "volume" for a folder Appliance keeps for the app, or "host" for one the person chooses on their computer.',
  },
  {
    key: 'mounts.guest',
    path: 'mounts[0].guest',
    v2: { mounts: [{ ...mount, guest: 'data' }] },
    isShape: true,
    says: '"data" must be a full path inside the app, like /data.',
  },
  {
    key: 'mounts.protected',
    path: 'mounts[0].guest',
    v2: { mounts: [{ ...mount, guest: '/etc/shop' }] },
    says: '"/etc/shop" is a place the app\'s own system uses. Choose another, like /data.',
  },
  {
    key: 'mounts.overlap',
    path: 'mounts[1].guest',
    v2: {
      mounts: [
        { ...mount, guest: '/data/db' },
        { ...mount, name: 'all' },
      ],
    },
    says: '"/data/db" lies inside another folder of this list, "/data". Each folder needs a place of its own.',
  },
  {
    key: 'mounts.read-only',
    path: 'mounts[0].readOnly',
    v2: { mounts: [{ ...mount, readOnly: undefined }] },
    isShape: true,
    says: 'Say whether the app may write to "data": "readOnly": false, or true.',
  },
  {
    key: 'egress.host:url',
    path: 'network.egress[0].host',
    v2: egress('https://api.example.com'),
    says: '"https://api.example.com": write only the name, like api.example.com, without https://, a path or a port.',
  },
  {
    key: 'egress.host:address',
    path: 'network.egress[0].host',
    v2: egress('10.0.0.1'),
    says: '"10.0.0.1" is an address in numbers. Name the host instead, like api.example.com.',
  },
  {
    key: 'egress.host:wide',
    path: 'network.egress[0].host',
    v2: egress('*.com'),
    says: '"*.com" would allow too much. Name the host, like api.example.com, or all under one name, like *.example.com.',
  },
  {
    key: 'egress.host',
    path: 'network.egress[0].host',
    v2: egress('API.example.com'),
    says: '"API.example.com" is not a host name. Write it in lowercase, like api.example.com.',
  },
  {
    key: 'egress.ports',
    path: 'network.egress[0].ports',
    v2: egress('api.example.com', []),
    isShape: true,
    says: 'Say which ports the app may reach at "api.example.com", like "ports": [443].',
  },
  {
    key: 'env.name',
    path: 'env["API URL"]',
    v2: { env: { 'API URL': 'x' } },
    isShape: true,
    says: '"API URL" cannot name a variable. Use letters, digits and _, not beginning with a digit, like API_URL.',
  },
  {
    key: 'env.reserved',
    path: 'env',
    v2: { env: { APPLIANCE_SVC_DB: 'x' } },
    says: 'Names that begin with APPLIANCE_SVC_ are set by Appliance. Choose another name.',
  },
  {
    key: 'env.value',
    path: 'env.PORT',
    v2: { env: { PORT: 8080 } },
    isShape: true,
    says: 'The value of "PORT" must be a text in quotes, like "8080".',
  },
  {
    key: 'env.secret',
    path: 'env.API_KEY',
    v1: { env: { API_KEY: SECRET } },
    says: 'The value of "API_KEY" looks like a secret. Take it out of this file, and give it with --env-file when you deploy.',
  },
  {
    key: 'env.secret:app',
    path: 'env.API_KEY',
    v2: { env: { API_KEY: SECRET } },
    says: 'The value of "API_KEY" looks like a secret. Everyone who installs this app receives what is in `env`. Take it out if it is one.',
  },
  {
    key: 'command.secret',
    path: 'payload.targets.linux/arm64.args[1]',
    v2: {
      type: 'binary',
      payload: {
        targets: {
          'linux/arm64': { root: 'payload/arm64', entrypoint: 'app', args: ['--quiet', `--token=${SECRET}`] },
        },
      },
    },
    folder: { ...V2_FOLDER, 'payload/arm64/app': '' },
    says: '`payload.targets.linux/arm64.args[1]` looks like it holds a secret. Everyone who installs this app receives it. Take it out if it is one.',
  },
  {
    key: 'resources.range',
    path: 'resources.memoryMib',
    v2: { resources: { memoryMib: 256 } },
    isShape: true,
    says: '`resources.memoryMib` is 256. It can be from 512 to 65536.',
  },
  {
    key: 'resources.range',
    path: 'resources.cpus',
    v2: { resources: { cpus: 1.5 } },
    isShape: true,
    says: '`resources.cpus` is 1.5. It can be a whole number from 1 to 32.',
  },
  {
    key: 'assets.path',
    path: 'assets.icon',
    v2: { assets: { icon: 'icon.png' } },
    says: '"icon.png" must be a path that begins with assets/, like assets/icon.png.',
  },
  {
    key: 'assets.icon-type',
    path: 'assets.icon',
    v2: { assets: { icon: 'assets/icon.svg' } },
    says: 'The icon must be a PNG, JPEG or WebP picture.',
  },
  {
    key: 'assets.readme-type',
    path: 'assets.readme',
    v2: { assets: { ...V2.assets, readme: 'assets/README.txt' } },
    says: 'The readme must be a Markdown file, like assets/README.md.',
  },
  {
    key: 'assets.not-found',
    path: 'assets.icon',
    v2: {},
    folder: { 'assets/icon.jpg': '' },
    says: '"assets/icon.png" is named in the file and is not in the folder.',
  },
  {
    key: 'assets.no-icon',
    path: 'assets.icon',
    v2: { assets: undefined },
    says: 'No icon yet. Put a PNG in assets/ and name it here, like assets/icon.png.',
  },
  {
    key: 'services.empty',
    path: 'services',
    v2: services({}),
    says: 'An app of several services must list them in `services`.',
  },
  {
    key: 'services.name',
    path: 'services.Api',
    v2: services({ Api: service() }),
    isShape: true,
    says: '"Api" cannot name a service. Use lowercase letters, digits and dashes, 63 at most, like api.',
  },
  {
    key: 'services.depth',
    path: 'services.a.services.b',
    v2: services({
      a: { type: 'compound', services: { b: { type: 'compound', services: { c: service() } } } },
    }),
    says: '"b" is three levels down. Services can be grouped once, not twice.',
  },
  {
    key: 'services.twice',
    path: 'services.more.services.api',
    v2: services({ api: service(), more: { type: 'compound', services: { api: service() } } }),
    says: 'Two services are called "api". Each needs a name of its own in the whole app.',
  },
  {
    key: 'services.many',
    path: 'services',
    v2: services(Object.fromEntries(Array.from({ length: 17 }, (_, n) => [`s${n}`, service()]))),
    says: 'The app has 17 services; 16 is the most.',
  },
  {
    key: 'services.isolation',
    path: 'services.a.services.b.isolation',
    v2: services({ a: { type: 'compound', services: { b: service({ isolation: 'vm' }) } } }),
    says: '`isolation` can be set only on a service of the first level.',
  },
  {
    key: 'depends.unknown',
    path: 'services.api.dependsOn[0]',
    v2: services({ api: service({ dependsOn: ['db'] }) }),
    says: '"api" waits for "db", and there is no other service of that name.',
  },
  {
    key: 'depends.twice',
    path: 'services.api.dependsOn[1]',
    v2: services({ api: service({ dependsOn: ['db', 'db'] }), db: service() }),
    says: '"api" lists "db" twice.',
  },
  {
    key: 'depends.circle',
    path: 'services',
    v2: services({ a: service({ dependsOn: ['b'] }), b: service({ dependsOn: ['a'] }) }),
    says: 'These services wait for each other in a circle: a → b → a. One of them must start without the other.',
  },
  {
    key: 'health.port',
    path: 'services.api.health.port',
    v2: services({ api: service({ health }) }),
    says: '"api" is checked on the port "web", and it has no port of that name.',
  },
  {
    key: 'health.path',
    path: 'services.api.health.path',
    v2: services({ api: service({ ports: [{ ...port, primary: true }], health: { ...health, path: 'live' } }) }),
    isShape: true,
    says: '"live" must be a path that begins with /, without ? or #, like /.',
  },
  {
    key: 'health.timing',
    path: 'services.api.health.timeoutSeconds',
    v2: services({ api: service({ ports: [{ ...port, primary: true }], health: { ...health, timeoutSeconds: 9 } }) }),
    says: '"api" is asked every 5 seconds and given 9 seconds to answer. The answer time cannot be the longer one.',
  },
  {
    key: 'health.command',
    path: 'services.api.health.command',
    v2: services({ api: service({ health: { type: 'exec', command: [] } }) }),
    isShape: true,
    says: 'Write the command that checks the service, like "command": ["/bin/check"].',
  },

  // A project to run and deploy.
  {
    key: 'name.invalid:project',
    path: 'name',
    v1: { name: 'My Shop' },
    isShape: true,
    says: '"My Shop" cannot be an app\'s name. Use lowercase letters, digits and dashes, beginning and ending with a letter or digit, like my-app.',
  },
  {
    key: 'type.invalid:project',
    path: 'type',
    v1: { type: 'node' },
    isShape: true,
    says: '"node" is not a type. Write "framework" for a Node or Python project without a Dockerfile, or "container" for one with a Dockerfile.',
  },
  {
    key: 'port.missing',
    path: 'port',
    v1: { type: 'container', framework: undefined },
    folder: { Dockerfile: '' },
    isShape: true,
    says: 'A project with a Dockerfile must say which port it listens on, like "port": 8080.',
  },
  {
    key: 'port.invalid',
    path: 'port',
    v1: { port: 0 },
    isShape: true,
    says: '0 is not a port number. Write one from 1 to 65535, like 8080.',
  },
  {
    key: 'field.type:number',
    path: 'port',
    v1: { port: '8080' },
    isShape: true,
    says: '"8080" is a text. Write the number without quotes: 8080.',
  },
  {
    key: 'platform.invalid',
    path: 'platform',
    v1: { platform: 'arm64' },
    isShape: true,
    says: '"arm64" is not a kind of processor. Write "linux/arm64" or "linux/amd64".',
  },
  {
    key: 'framework.unknown',
    path: 'framework',
    v1: { framework: 'next' },
    says: '"next" is not a framework Appliance knows, so it is treated as Node. Write "node", "python" or "auto".',
  },
  {
    key: 'deploy.range',
    path: 'memory',
    v1: { memory: 64 },
    isShape: true,
    says: '`memory` is 64. It can be from 128 to 10240.',
  },
  {
    key: 'dockerfile.missing',
    path: 'type',
    v1: { type: 'container', framework: undefined, port: 8080 },
    says: 'The type is "container" and there is no Dockerfile in this folder. Add one, or write "type": "framework".',
  },
  {
    key: 'framework.none',
    path: 'framework',
    v1: { framework: 'auto' },
    folder: { 'main.go': '' },
    says: 'This folder has no package.json and no Python project file, so it is built as Node and will likely fail. Say which it is in `framework`.',
  },
  {
    key: 'start.none',
    path: 'scripts.start',
    v1: {},
    folder: { 'package.json': '{}' },
    says: 'There is no index.js and no start command. Put the command in the file: "scripts": { "start": "node server.js" }.',
  },
  {
    key: 'start.none',
    path: 'scripts.start',
    v1: { framework: 'python' },
    folder: { 'main.py': '' },
    says: 'There is no app.py and no start command. Put the command in the file: "scripts": { "start": "python main.py" }.',
  },

  // The folder.
  {
    key: 'file.key',
    path: 'env.TLS',
    v2: { env: { TLS: '-----BEGIN EC PRIVATE KEY-----\nabc' } },
    isException: true,
    says: '`env.TLS` holds what looks like a private key. A project file is not a place for one. Take it out.',
  },
  {
    key: 'file.key',
    path: 'env.DEPLOY',
    v1: { env: { DEPLOY: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc' } },
    isException: true,
    says: '`env.DEPLOY` holds what looks like a private key. A project file is not a place for one. Take it out.',
  },
  {
    key: 'folder.key',
    path: '',
    v1: {},
    folder: { ...V1_FOLDER, 'keys/release.txt': '-----BEGIN PRIVATE KEY-----\nabc' },
    says: 'keys/release.txt looks like a private key. Everything in this folder can end up in the app. Keep keys outside it.',
  },
  {
    key: 'folder.key:build',
    path: '',
    v2: {},
    folder: {
      ...V2_FOLDER,
      '.dockerignore': '*.pem\n!certs/*.pem',
      'dev.pem': '-----BEGIN PRIVATE KEY-----',
      'certs/server.pem': '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----',
    },
    says: 'certs/server.pem looks like a private key, and the app is built from all of this folder. Keep keys outside it, or name this file in .dockerignore.',
  },
  {
    key: 'folder.key:payload',
    path: 'payload.targets.linux/arm64.root',
    v2: binary,
    folder: {
      ...V2_FOLDER,
      'payload/arm64/app': '',
      'payload/arm64/etc/ssl/private/server.key': '-----BEGIN PRIVATE KEY-----',
    },
    says: 'payload/arm64/etc/ssl/private/server.key looks like a private key, and everyone who installs this app would get it. Take it out.',
  },
  {
    key: 'folder.link',
    path: '',
    v1: {},
    folder: { ...V1_FOLDER, 'lib/shared': '-> ../../shared' },
    says: 'lib/shared is a link to a place outside this folder. What it leads to is not read, and is not in the app.',
  },
  {
    key: 'folder.link:used',
    path: 'assets.icon',
    v2: {},
    folder: { 'assets/icon.png': '-> ../../icon.png' },
    says: 'assets/icon.png is a link to a place outside this folder, so it is not read. Put the file itself in the folder.',
  },
  {
    key: 'folder.link:used',
    path: 'assets.icon',
    v2: {},
    folder: { 'assets/icon.png': '-> logo.png', 'assets/logo.png': '' },
    says: 'assets/icon.png is a link. Put the file itself there.',
  },
];

/** The sentences about a file that can not be read: the command looks for it. */
export const SAID_BY_THE_COMMAND: readonly string[] = [
  'file.missing',
  'file.not-found',
  'file.stack',
  'file.unreadable',
  'file.link',
  'file.large',
  'file.extension',
  'file.code',
];
