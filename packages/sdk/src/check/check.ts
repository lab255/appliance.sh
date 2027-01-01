import { z } from 'zod';
import { applianceV1FileInput, applianceV2FileInput, withoutSchemaField } from '../models/appliance-file';
import { applianceV2Input } from '../models/appliance-v2';
import { hasNewerLicense, isClosed, licenseMeant, namesSeveral, OLD_LICENSES, PUBLIC_DOMAIN } from './license';
import { choicesOf, fieldsOf, limitsOf, modelAt, nearest, valueAt } from './model';
import { problem, wrongValue, type ManifestProblem, type Path } from './problem';
import { fieldPath } from './quote';
import { holdsPrivateKey, holdsSecret, looksLikeSecret } from './secret';
import { orList } from './sentences';

type Issue = z.core.$ZodIssue;

export interface CheckOptions {
  /** How the file is called in a sentence. */
  file?: string;
  /** Whether the manifest is the result of code, which can read its secrets elsewhere. */
  isCode?: boolean;
  /** Whether it is the manifest in an app file, which has no `$schema`. */
  isAppFile?: boolean;
  /** The processor of this computer, like `linux/arm64`. */
  here?: string;
}

/** Which kind of `appliance.json` it says to be. */
export function manifestKind(raw: unknown): 'v1' | 'v2' | undefined {
  const kind = valueAt(raw, ['manifest']);
  return kind === 'v1' || kind === 'v2' ? kind : undefined;
}

/**
 * What is wrong with the manifest in a project, in sentences. It finds a
 * problem in each file that `appliance dev` or `appliance package` refuses for
 * its fields, and besides those only in a misspelt field of a manifest v1.
 */
export function checkManifest(raw: unknown, options: CheckOptions = {}): ManifestProblem[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return [problem('file.not-object', [], options.file ?? 'appliance.json')];
  }
  const kind = manifestKind(raw);
  if (!kind) {
    const value = valueAt(raw, ['manifest']);
    return [
      value === undefined
        ? problem('manifest.missing', ['manifest'])
        : problem('manifest.unknown', ['manifest'], value),
    ];
  }
  const file = options.isAppFile ? raw : withoutSchemaField(raw);
  const issues = (kind === 'v1' ? applianceV1FileInput : applianceV2Input).safeParse(file).error?.issues ?? [];
  const meant = new Set<string>();
  const described = [
    ...issues.flatMap((issue) => describe(issue, raw, kind, meant)),
    ...(issues.some(({ path }) => path.length === 1 && path[0] === 'type') ? whateverTheType(raw, kind) : []),
  ];
  // `prot` is the one mistake, and that `port` is missing is the same one.
  const found = described.filter(({ path }) => !meant.has(path));
  return tidy([...found, ...notes(raw, kind, options)], raw);
}

/**
 * What is wrong in the fields that every type has. Without a type that it
 * knows, a model looks at nothing else.
 */
function whateverTheType(raw: object, kind: 'v1' | 'v2'): ManifestProblem[] {
  const [model, types] =
    kind === 'v1'
      ? [applianceV1FileInput, ['framework', 'container']]
      : [applianceV2FileInput, ['container', 'binary', 'compound']];
  const shared = types.map((type) => fieldsOf(modelAt(model, { type }, [])));
  const file = { ...raw, type: types[0] };
  return (model.safeParse(file).error?.issues ?? [])
    .filter(({ path }) => path.length && shared.every((fields) => fields.includes(String(path[0]))))
    .filter(({ path }) => path[0] !== 'payload' && path[0] !== 'type')
    .flatMap((issue) => describe(issue, file, kind, new Set()));
}

/** One sentence for each mistake: a rule can report the same one twice. */
function tidy(problems: ManifestProblem[], raw: unknown): ManifestProblem[] {
  const seen = new Set<string>();
  // A page on a port that is not there leaves its service without a main port, too.
  const page = problems.some(({ code }) => code === 'ui.port') ? pageService(raw) : undefined;
  const ports = page && valueAt(raw, [...page, 'ports']);
  const isMarked = Array.isArray(ports) && ports.some((port) => valueAt(port, ['primary']) === true);
  const same = page && !isMarked ? fieldPath([...page, 'ports']) : undefined;
  return problems.filter(({ code, path, message }) => {
    if (code === 'ports.primary' && path === same) return false;
    const key = [code, path, message].join('\n');
    return !seen.has(key) && seen.add(key);
  });
}

/** What is worth a look, and what only the code of the commands refuses. */
function notes(raw: object, kind: 'v1' | 'v2', { isCode, here }: CheckOptions): ManifestProblem[] {
  const found = isCode ? [] : secretsIn(raw, kind);
  if (kind === 'v1') {
    const framework = valueAt(raw, ['framework']);
    if (typeof framework === 'string' && !['auto', 'node', 'python', 'other'].includes(framework)) {
      found.push(problem('framework.unknown', ['framework'], framework));
    }
    return found;
  }
  const license = valueAt(raw, ['license']);
  if (PUBLIC_DOMAIN.includes(license)) found.push(problem('license.public-domain', ['license'], license));
  if (valueAt(raw, ['ui', 'type']) === 'web' && valueAt(raw, ['assets', 'icon']) === undefined) {
    found.push(problem('assets.no-icon', ['assets', 'icon']));
  }
  if (here) for (const service of leaves(raw)) found.push(...missingHere(service.value, service.path, here));
  return found;
}

/** Each text in a file, wherever it is. */
function textsIn(value: unknown, path: Path = []): Array<[path: Path, text: string]> {
  if (typeof value === 'string') return [[path, value]];
  if (typeof value !== 'object' || value === null || path.length > 20) return [];
  const isList = Array.isArray(value);
  return Object.entries(value).flatMap(([key, one]) => textsIn(one, [...path, isList ? Number(key) : key]));
}

/** What holds a private key, and where a secret can be that looks like one. */
function secretsIn(raw: object, kind: 'v1' | 'v2'): ManifestProblem[] {
  return textsIn(raw).flatMap(([path, text]) => {
    if (holdsPrivateKey(text)) return [problem('file.key', path, fieldPath(path))];
    const [parent, field, name] = [path[path.length - 4], path[path.length - 2], path[path.length - 1]];
    if (field === 'env' && path.length === 2) {
      if (kind === 'v1') return looksLikeSecret(text) ? [problem('env.secret', path, name)] : [];
      return holdsSecret(text) ? [problem('env.secret:app', path, name)] : [];
    }
    if (kind === 'v1' || !holdsSecret(text)) return [];
    if (field === 'env' && parent === 'services') {
      return [problem('env.secret:app', path, `${String(path[path.length - 3])}.${String(name)}`)];
    }
    // The arguments of a program, and the command of a health check.
    const isCommand = typeof name === 'number' && (field === 'args' || field === 'command');
    return isCommand ? [problem('command.secret', path, fieldPath(path))] : [];
  });
}

function missingHere(service: unknown, path: Path, here: string): ManifestProblem[] {
  const field = valueAt(service, ['type']) === 'binary' ? 'targets' : 'images';
  const platforms = Object.keys(valueAt(service, ['payload', field]) ?? {}).filter((name) =>
    /^linux\/[\w.-]+$/.test(name)
  );
  if (!platforms.length || platforms.includes(here)) return [];
  return [problem('payload.here', [...path, 'payload', field], platforms, here)];
}

/** The app itself, or each of its services that runs something. */
export function leaves(raw: unknown, path: Path = [], depth = 0): Array<{ value: unknown; path: Path }> {
  const services = valueAt(raw, ['services']);
  if (valueAt(raw, ['type']) !== 'compound' || depth > 3) return [{ value: raw, path }];
  if (typeof services !== 'object' || services === null) return [];
  return Object.entries(services).flatMap(([name, value]) => leaves(value, [...path, 'services', name], depth + 1));
}

/** The sentence for what a model says. `meant` gets the fields that are missing because of a misspelt name. */
function describe(issue: Issue, raw: unknown, kind: 'v1' | 'v2', meant: Set<string>): ManifestProblem[] {
  const model = kind === 'v1' ? applianceV1FileInput : applianceV2FileInput;
  const value = valueAt(raw, issue.path);
  if (issue.code === 'unrecognized_keys') {
    const fields = fieldsOf(modelAt(model, raw, issue.path));
    return issue.keys.map((key) => {
      const near = nearest(
        key,
        fields.filter((field) => valueAt(raw, [...issue.path, field]) === undefined)
      );
      const path = [...issue.path, key];
      if (near) meant.add(fieldPath([...issue.path, near]));
      const unknown = problem('field.unknown', path, fieldPath(path), near);
      // `dev` drops an unknown field without a word. That changes what runs when it is a misspelt one.
      return kind === 'v1' && !near ? { ...unknown, level: 'note' as const } : unknown;
    });
  }
  return [
    (kind === 'v1' ? projectField(issue, value, raw) : (rule(issue, raw) ?? appField(issue, value, raw))) ??
      anyField(issue, value, raw, model),
  ];
}

/** A number that is only written as a text, and is right without the quotes. */
const isNumberInQuotes = (value: unknown, model: z.ZodType | undefined): value is string =>
  typeof value === 'string' && /^\d{1,9}$/.test(value) && Boolean(model?.safeParse(Number(value)).success);

/** A number that is wrong, and what to say when it is only written as a text. */
const wrongNumber = (
  key: 'port.invalid' | 'ports.guest',
  path: Path,
  value: unknown,
  model: z.ZodType | undefined
): ManifestProblem =>
  isNumberInQuotes(value, model)
    ? { ...problem('field.type:number', path, value), code: key }
    : wrongValue(key, path, value);

/** What fits any field. */
function anyField(issue: Issue, value: unknown, raw: unknown, model: z.ZodType): ManifestProblem {
  const { path } = issue;
  const text = fieldPath(path);
  const at = modelAt(model, raw, path);
  const choices =
    issue.code === 'invalid_union'
      ? choicesOf(modelAt(model, raw, path.slice(0, -1)), path[path.length - 1])
      : issue.code === 'invalid_value'
        ? issue.values
        : [];
  const isNumber = at?._zod.def.type === 'number';
  if (value === undefined && issue.code !== 'custom') {
    return problem('field.missing', path, text, choices.length ? `Write ${orList(choices)}.` : undefined);
  }
  if (choices.length) return problem('field.choice', path, text, value, choices);
  if (isNumber) {
    if (isNumberInQuotes(value, at)) return problem('field.type:number', path, value);
    if (typeof value !== 'number' && !/^-?\d+$/.test(String(value)))
      return problem('field.type', path, text, 'a number');
    return problem('field.range', path, text, value, ...limitsOf(at));
  }
  if (issue.code === 'invalid_type')
    return problem('field.type', path, text, KINDS[issue.expected] ?? 'of another kind');
  if (issue.code === 'too_small') return problem('field.empty', path, text);
  return problem('other', path, text, issue.message);
}

const KINDS: Record<string, string> = {
  string: 'a text in quotes',
  boolean: 'true or false',
  array: 'a list in brackets, [ … ]',
  object: 'an object in braces, { … }',
  record: 'an object in braces, { … }',
};

/** A field of a project to run and deploy. */
function projectField(issue: Issue, value: unknown, raw: unknown): ManifestProblem | undefined {
  const { path } = issue;
  const [field, name] = path;
  if (path.length === 2 && field === 'env') return problem('env.value', path, name);
  if (path.length !== 1) return undefined;
  switch (field) {
    case 'name':
      return value === undefined
        ? wrongValue('name.invalid', path, value)
        : problem('name.invalid:project', path, value);
    case 'type':
      return problem('type.invalid:project', path, value);
    case 'port':
      return value === undefined
        ? problem('port.missing', path)
        : wrongNumber('port.invalid', path, value, modelAt(applianceV1FileInput, raw, path));
    case 'platform':
      return wrongValue('platform.invalid', path, value);
    case 'memory':
    case 'timeout':
    case 'storage':
    case 'replicas':
      return typeof value === 'number'
        ? problem('deploy.range', path, field, value, ...limitsOf(modelAt(applianceV1FileInput, raw, path)))
        : undefined;
    default:
      return undefined;
  }
}

/** The path of a field inside its own service, and the name of that service. */
function inService(path: Path): { rest: Path; service?: string } {
  let rest = path;
  let service: string | undefined;
  while (rest[0] === 'services' && rest.length > 2) {
    service = String(rest[1]);
    rest = rest.slice(2);
  }
  return { rest, service };
}

/** A field of an app to package. */
function appField(issue: Issue, value: unknown, raw: unknown): ManifestProblem | undefined {
  const { path } = issue;
  const { rest } = inService(path);
  const [field, second, third, fourth] = rest;
  const isShape = issue.code === 'invalid_type' && ['object', 'array', 'record'].includes(issue.expected);
  const parent = valueAt(raw, path.slice(0, -1));

  if (issue.code === 'invalid_key') {
    const key = path[path.length - 1];
    if (field === 'env') return problem('env.name', path, key);
    if (field === 'payload') return wrongValue('payload.platform', path, key);
    if (field === 'native') return wrongValue('payload.platform:mac', path, key);
    return field === 'services' ? wrongValue('services.name', path, key) : undefined;
  }

  switch (field) {
    case 'name':
      return wrongValue('name.invalid', path, value);
    case 'version':
      return value === undefined ? problem('version.missing', path) : wrongValue('version.invalid', path, value);
    case 'license':
      return license(path, value);
    case 'kind':
      return problem('kind.invalid', path);
    case 'type':
      return wrongValue('type.invalid', path, value);
    case 'description':
      return issue.code === 'too_big' ? problem('description.long', path, String(value).length) : undefined;
    case 'publisher':
      if (second === undefined) return value === undefined ? problem('publisher.missing', path) : undefined;
      return second === 'name' ? problem('publisher.name', path) : problem('publisher.key', path);
    case 'assets':
      if (second === undefined) return undefined;
      if (issue.message.startsWith('Icon')) return problem('assets.icon-type', path);
      return issue.message.startsWith('Readme')
        ? problem('assets.readme-type', path)
        : wrongValue('assets.path', path, value);
    case 'services':
      return value === undefined || issue.code === 'custom' ? problem('services.empty', path) : undefined;
    case 'dependsOn':
      return typeof value === 'string' ? problem('depends.unknown', path, inService(path).service, value) : undefined;
    default:
  }

  if (field === 'payload' || field === 'native') {
    const place = field === 'payload' ? [second, third, fourth] : rest.slice(2);
    const last = rest[rest.length - 1];
    if (rest.length === 1 && value === undefined && field === 'payload') {
      return problem('payload.missing', path, fieldPath(path), valueAt(parent, ['type']));
    }
    if ((place[0] === 'images' || place[0] === 'targets') && place[1] === undefined) {
      if (value !== undefined && isShape) return undefined;
      const [what, example] =
        field === 'native' ? ['program', 'macos/arm64'] : [place[0] === 'images' ? 'image' : 'program', 'linux/arm64'];
      return problem('payload.empty', path, fieldPath(path), what, example);
    }
    if (place[2] !== undefined && (last === 'path' || last === 'root')) return wrongValue('payload.path', path, value);
    return last === 'entrypoint' ? wrongValue('payload.entrypoint', path, value) : undefined;
  }

  if (third === undefined && field !== 'ui' && field !== 'health' && field !== 'resources' && field !== 'env')
    return undefined;
  switch (`${String(field)}.${String(typeof second === 'number' ? third : second)}`) {
    case 'ports.name':
      return wrongValue('ports.name', path, value);
    case 'ports.guest':
      return wrongNumber('ports.guest', path, value, modelAt(applianceV2FileInput, raw, path));
    case 'ports.protocol':
      return wrongValue('ports.protocol', path, value);
    case 'ports.expose':
      return wrongValue('ports.expose', path, value);
    case 'ui.port':
      return typeof value === 'string' ? problem('ui.port', path, value, portNames(raw, pageService(raw))) : undefined;
    case 'ui.path':
      return wrongValue('ui.path', path, value);
    case 'ui.service':
      return problem('ui.service', path, value, valueAt(raw, ['type']) === 'compound');
    case 'health.path':
      return wrongValue('health.path', path, value);
    case 'health.port':
      return typeof value === 'string' ? problem('health.port', path, inService(path).service, value) : undefined;
    case 'health.command':
      return third === undefined ? problem('health.command', path) : undefined;
    case 'mounts.name':
      return wrongValue('mounts.name', path, value);
    case 'mounts.source':
      return wrongValue('mounts.source', path, value);
    case 'mounts.guest':
      return wrongValue('mounts.guest', path, value);
    case 'mounts.readOnly':
      return problem('mounts.read-only', path, valueAt(parent, ['name']));
    case 'network.egress': {
      const [, , index, part] = rest;
      if (index === undefined || part === undefined) return undefined;
      const rulePath = path.slice(0, path.length - rest.length + 3);
      if (part === 'host') return host(path, value);
      return part === 'ports'
        ? problem('egress.ports', [...rulePath, 'ports'], valueAt(raw, [...rulePath, 'host']))
        : undefined;
    }
    case 'resources.cpus':
    case 'resources.memoryMib':
    case 'resources.diskGib':
      return typeof value === 'number'
        ? problem(
            'resources.range',
            path,
            fieldPath(path),
            value,
            ...limitsOf(modelAt(applianceV2FileInput, raw, path))
          )
        : undefined;
    default:
  }
  return field === 'env' && second !== undefined ? problem('env.value', path, second) : undefined;
}

function license(path: Path, value: unknown): ManifestProblem {
  if (value === undefined) return problem('license.missing', path);
  if (typeof value !== 'string') return problem('license.unknown', path, value);
  if (OLD_LICENSES.includes(value)) return problem('license.old', path, value, hasNewerLicense(value));
  // First: `UNLICENSED` is one letter from `Unlicense`, which means the opposite.
  if (isClosed(value)) return problem('license.closed', path, value);
  const id = licenseMeant(value);
  if (id) return problem('license.case', path, value, id);
  return namesSeveral(value) ? problem('license.several', path, value) : problem('license.unknown', path, value);
}

function host(path: Path, value: unknown): ManifestProblem {
  if (value === undefined)
    return problem('field.missing', path, fieldPath(path), 'Write a name, like api.example.com.');
  if (typeof value !== 'string') return problem('egress.host', path, value);
  if (/^\[?[\da-f:]*:[\da-f:]*:[\da-f.:]*\]?$|^\d{1,3}(?:\.\d{1,3}){3}$/i.test(value))
    return problem('egress.host:address', path, value);
  if (/[/:?#@]/.test(value)) return problem('egress.host:url', path, value);
  const name = value.replace(/^\*\.?/, '');
  const isName = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.(?!$)|$))*$/.test(name);
  return problem(isName ? 'egress.host:wide' : 'egress.host', path, value);
}

/** The ports of the app or of a service, as the file names them. */
function portNames(raw: unknown, path: Path | undefined): string[] {
  const ports = path && valueAt(raw, [...path, 'ports']);
  return Array.isArray(ports)
    ? ports.map((port) => valueAt(port, ['name'])).filter((name) => typeof name === 'string')
    : [];
}

/** Where the service is that shows the page. */
function pageService(raw: unknown): Path | undefined {
  const name = valueAt(raw, ['ui', 'service']);
  return name === undefined ? [] : leaves(raw).find(({ path }) => path[path.length - 1] === name)?.path;
}

/**
 * The rules about what fields have to do with each other: the messages of the
 * model, each with its sentence. A test fails for a message that is not here.
 */
const RULES: Record<string, (path: Path, raw: unknown, message: string) => ManifestProblem> = {
  'Health timeoutSeconds must not exceed intervalSeconds': (path, raw) => {
    const health = valueAt(raw, path.slice(0, -1));
    const of = (field: string, usual: number) => (valueAt(health, [field]) as number | undefined) ?? usual;
    return problem('health.timing', path, inService(path).service, of('intervalSeconds', 5), of('timeoutSeconds', 2));
  },
  'APPLIANCE_SVC_ environment names are reserved': (path) => problem('env.reserved', path),
  'Mount names must be unique': (path, raw) => problem('mounts.name:twice', path, valueAt(raw, path)),
  'Mount overlaps a protected runtime path': (path, raw) => problem('mounts.protected', path, valueAt(raw, path)),
  'Guest mount paths must not overlap': (path, raw) => {
    const mounts = valueAt(raw, path.slice(0, -2)) as Array<{ guest: string }>;
    const index = path[path.length - 2] as number;
    const { guest } = mounts[index];
    const under = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
    const other = mounts.slice(0, index).find((mount) => under(guest, mount.guest) || under(mount.guest, guest))!.guest;
    return under(guest, other)
      ? problem('mounts.overlap', path, guest, other)
      : problem('mounts.overlap', path, other, guest);
  },
  'Port names must be unique': (path, raw) => problem('ports.twice', path, valueAt(raw, path)),
  'Guest port/protocol pairs must be unique': (path, raw) => {
    const port = valueAt(raw, path.slice(0, -1));
    return problem('ports.twice:number', path, `${valueAt(port, ['guest'])}/${valueAt(port, ['protocol'])}`);
  },
  'A ports array must have exactly one primary port': (path, raw) => {
    const { service } = inService(path);
    const ports = valueAt(raw, path) as unknown[];
    return problem('ports.primary', path, service === undefined ? 'The app' : `The service ${service}`, ports.length);
  },
  'ui.service is only valid for compound manifests': (path) => problem('ui.service', path, undefined, false),
  'A compound web UI requires ui.service': (path) => problem('ui.service', path, undefined, true),
  'ui.service must name a runnable leaf': (path, raw) => problem('ui.service', path, valueAt(raw, path), true),
  'isolation is only valid on first-level services': (path) => problem('services.isolation', path),
  'Service containment exceeds depth two': (path) => problem('services.depth', path, path[path.length - 1]),
  'Runnable service name must be unique across the compound': (path) =>
    problem('services.twice', path, path[path.length - 1]),
  'A compound may contain at most 16 runnable leaves': (path, raw) =>
    problem('services.many', path, leaves(raw).length),
  'Health port must name a port on the same service': (path, raw) =>
    problem('health.port', path, inService(path).service, valueAt(raw, path)),
  'Dependency must name another runnable leaf in this app': (path, raw) =>
    problem('depends.unknown', path, inService(path).service, valueAt(raw, path)),
  'Dependencies must be unique': (path, raw) =>
    problem('depends.twice', path, inService(path).service, valueAt(raw, path)),
  'Dependency cycle': (path, _raw, message) =>
    problem('depends.circle', path, message.slice('Dependency cycle: '.length).split(' -> ')),
  'Web UI port must name a declared port': (path, raw) =>
    problem('ui.port', path, valueAt(raw, path), portNames(raw, pageService(raw))),
  'Web UI port must be TCP and exposed to host': (path, raw) => problem('ui.reach', path, valueAt(raw, path)),
};

/** The message of a rule, without the names in it. */
export const ruleOf = (message: string): string =>
  message.replace(/^(Dependency cycle): .*/, '$1').replace(/^(Runnable service name) \S+ (must)/, '$1 $2');

export const hasRule = (message: string): boolean => Object.hasOwn(RULES, ruleOf(message));

const rule = (issue: Issue, raw: unknown): ManifestProblem | undefined =>
  issue.code === 'custom' && hasRule(issue.message)
    ? RULES[ruleOf(issue.message)](issue.path, raw, issue.message)
    : undefined;
