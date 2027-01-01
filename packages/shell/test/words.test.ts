// The words of words.ts: that nothing has its own instead, that they are from
// the glossary, and that each system gets the capitals it uses.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { titled, wordsFor } from '../src/words.ts';

const SRC = new URL('../src/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, SRC), 'utf8');
const files = readdirSync(SRC).filter((name) => name.endsWith('.ts'));

/** What these say is not the window's: data, what a program answers, and what an agent or a page is given. */
const ELSEWHERE = [
  'words.ts',
  'agents.ts',
  // Between the programs of Appliance.
  'browser-asks.ts',
  'browser-use.ts',
  'demo-host.ts',
  'demo-plugins.ts',
  'demo-store.ts',
  'desktop-account.ts',
  'desktop-agents.ts',
  'desktop-host.ts',
  'desktop-pages.ts',
  'desktop-plugins.ts',
  'desktop-self.ts',
  'feedback.ts',
  // What it tells the website.
  'newer.ts',
  'page-comments.ts',
  // What it asks of its files.
  'page-stores.ts',
  // Why a file is not saved, as the system would say it.
  'put.ts',
  'sample-plugin.ts',
  'self-files.ts',
  'session.ts',
  'talk.ts',
  // Names of keys, colours, cursors and sizes.
  'terminal-input.ts',
  'terminal.ts',
  'tokens.ts',
  'tunnel.ts',
];

/** These read files. Why one can't be read is said in the words of the file; all else of theirs is the window's. */
const READS = ['model.ts', 'plugins.ts'];

/** Names that Aluminium has for things, by where they are given to it. */
const NAMED = [
  'behavior',
  'kind',
  'group',
  'presentation',
  'role',
  'style',
  'icon',
  'controlSize',
  'Custom',
  'token',
  'placement',
];

/** Every text in the source, without those that are names in it: of files, fields and types, and Aluminium's own. */
function texts(source: string): { text: string; piece: boolean }[] {
  const found: { text: string; piece: boolean }[] = [];
  const named = (node: ts.Node): boolean => {
    const { parent } = node;
    if (ts.isElementAccessExpression(parent) || ts.isImportDeclaration(parent) || ts.isExternalModuleReference(parent))
      return true;
    for (let at: ts.Node = node; at.parent && !ts.isFunctionLike(at); at = at.parent) {
      if (ts.isPropertyAssignment(at)) return at.name === node || NAMED.includes(at.name.getText());
      if (ts.isLiteralTypeNode(at)) return true;
      if (ts.isCallExpression(at.parent) && at.parent.expression !== at) return false;
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && !named(node)) found.push({ text: node.text, piece: false });
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node))
      found.push({ text: node.text, piece: true });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('a.ts', source, ts.ScriptTarget.Latest, true));
  return found;
}

/** Those that are for a person: with a capital, or more than one word. Commands are not. */
const said = (source: string) =>
  texts(source)
    .filter(({ text, piece }) =>
      piece
        ? /\p{L}\s|\s\p{L}|^\p{Lu}\p{Ll}/u.test(text)
        : /^[^\p{L}]*\p{Lu}\p{Ll}|\p{L}[^\p{L}]*\s+[^\p{L}]*\p{L}/u.test(text)
    )
    .map(({ text }) => text)
    .filter((text) => !text.includes(' && '));

test('no file of the window has words of its own', () => {
  for (const name of ELSEWHERE) assert.ok(files.includes(name), `${name} is gone, so take it off the list`);
  const window = files.filter((name) => !ELSEWHERE.includes(name) && !READS.includes(name));
  for (const name of [
    'ui.ts',
    'catalogue-ui.ts',
    'comments-ui.ts',
    'plugins-ui.ts',
    'desk.ts',
    'shelf.ts',
    'states.ts',
  ])
    assert.ok(window.includes(name), name);
  assert.deepEqual(
    window.flatMap((name) => said(read(name)).map((text) => `${name}: ${text}`)),
    []
  );
});

test('nor has a file that reads files, but for why it can’t', () => {
  /** With a capital, and not in what is thrown. What is thrown can be given the name of a part: “a card”. */
  const names = (name: string) =>
    said(read(name).replace(/new Error\((?:'[^']*'|`[^`]*`)\)/g, 'new Error()')).filter((text) =>
      /^\p{Lu}/u.test(text)
    );
  for (const name of READS) assert.deepEqual(names(name), [], name);
});

test('what looks for them finds them', () => {
  const each = [
    `Button('Install')`,
    `caption('nothing matches')`,
    `Text(\`By \${name}\`)`,
    `toast(\`\${n} apps\`)`,
    `Button(on ? 'Hide' : words.show)`,
    `ask({ title: 'Remove', destructive: true })`,
    `ui.Banner({ title: 'It failed' })`,
    `ui.Segmented({ items: ['Together'] })`,
    `row({ icon: 'search', section: 'My apps' })`,
    `const LABEL = 'Uninstall…';`,
    `Text('• Read')`,
  ];
  for (const source of each) assert.equal(said(source).length, 1, source);
  const fine = [
    `import { a } from './A b.ts';`,
    `type Group = 'File' | 'View';`,
    `ui.Icon({ icon: 'search' })`,
    `sendOp({ style: 'Informational', buttons: yes ? [{ role: 'Destructive' }] : [] })`,
    `.testId(\`installed.\${id}.open\`).role('default').align('center')`,
    `const command = { group: 'View', icon: 'Settings' };`,
    `Button(words.done)`,
  ];
  for (const source of fine) assert.deepEqual(said(source), [], source);
});

/** Words a person never sees here, each with what we call it. */
const BANNED: [RegExp, string][] = [
  [/\bappliances?\b/, 'app or project'],
  [/\b(?:an?|the|your|this|each|every) Appliances?\b(?! (?:Desktop|account))/i, 'app or project, or just Appliance'],
  [/\bshells?\b/i, 'terminal'],
  [/\bVMs?\b/i, 'machine'],
  [/\bvirtual machines?\b/i, 'machine'],
  [/\b(?:blocks?|widgets?)\b/i, 'card'],
  [/\bworkspaces?\b/, 'project, or the Workspace'],
  [/\bstores?\b/i, 'Catalogue'],
  [/\b(?:runtime|container|bundle|environment)s?\b/i, 'machine, app or project'],
  [/\/persist\b/, 'the project’s own folder'],
  [/\bzip\b|\.zip\b/i, 'app file'],
  [/\bOK\b/, 'what the button does'],
];
/** What has one all the same, and why. */
const ALLOWED = [
  // A command to type, and the name of the command.
  /“appliance[^”]*”/g,
  /\bThe appliance command\b/g,
  // What a file on this computer is called.
  /[/\\]journal\.appliance\.zip$/g,
  // What a board's file has.
  /“isolation” is shared or vm/g,
  // herdr's own word for what it opens.
  /\bherdr workspace\b/g,
];
const banned = (text: string) => {
  const rest = ALLOWED.reduce((text, allowed) => text.replace(allowed, ''), text);
  return BANNED.filter(([word]) => word.test(rest)).map(([, instead]) => `“${text}”: say ${instead}`);
};

/** All that words.ts says, with something put in where it takes something. */
function all(from: object, at = ''): [string, string][] {
  return Object.entries(from).flatMap(([name, value]): [string, string][] => {
    const path = at ? `${at}.${name}` : name;
    if (typeof value === 'string') return [[path, value]];
    if (typeof value !== 'function') return all(value, path);
    // Whatever it takes: names, a number, a list, or a yes or no.
    const said = ['one', 0, 2, ['one', 'two'], true, false].flatMap((some): [string, string][] => {
      try {
        return [[path, String(value(...Array(4).fill(some)))]];
      } catch {
        return [];
      }
    });
    assert.ok(said.length > 0, path);
    return said;
  });
}

test('every word is one we use', () => {
  const everything = all(wordsFor('mac'));
  assert.ok(everything.length > 300, `only ${everything.length}`);
  assert.deepEqual(
    everything.flatMap(([, text]) => banned(text)),
    []
  );
  // As written, so that no branch is left out.
  assert.deepEqual(
    texts(read('words.ts')).flatMap(({ text }) => banned(text)),
    []
  );
});

test('and so is what is said elsewhere', () => {
  // Written for an agent, in the words of the files it is to change.
  const forPeople = files.filter((name) => name !== 'feedback.ts' && name !== 'sample-plugin.ts');
  /** Commands, code and paths are no words, and neither is one that is alone. */
  const code = /[<>{}|=]|--|\\|^\s*(?:cd|exec|export|unset|set|stty)\b|&&|vm dev|\/persist\/workspace/;
  for (const name of forPeople) {
    const prose = texts(read(name)).filter(({ text }) => /\p{L}\s+\p{L}/u.test(text) && !code.test(text));
    assert.deepEqual(
      prose.flatMap(({ text }) => banned(text)),
      [],
      name
    );
  }
});

test('what looks for a banned word finds it', () => {
  for (const text of [
    'Get an appliance',
    'Your Appliance is ready',
    'Open the shell',
    'A VM of its own',
    'Add a block',
    'In your workspace',
    'From the store',
    'It is in /persist/workspace',
    'An app file (.appliance.zip)',
    'OK',
  ])
    assert.ok(banned(text).length > 0, text);
  for (const text of ['Appliance restarts', 'Turn on the Workspace', 'Run “appliance agent login --oauth”'])
    assert.deepEqual(banned(text), [], text);
});

test('capitals are what each system uses', () => {
  assert.equal(titled('Add from a file'), 'Add from a File');
  assert.equal(titled('Back to installed'), 'Back to Installed');
  assert.equal(titled('Turn on'), 'Turn On');
  assert.equal(titled('Turn on the Workspace'), 'Turn On the Workspace');
  assert.equal(titled('Edit it yourself'), 'Edit It Yourself');
  assert.equal(titled('Review plugin.json…'), 'Review plugin.json…');
  const [mac, linux, windows] = (['mac', 'linux', 'windows'] as const).map(wordsFor);
  assert.deepEqual([mac.tryAgain, linux.tryAgain, windows.tryAgain], ['Try Again', 'Try Again', 'Try again']);
  assert.deepEqual([mac.build.on, windows.build.on], ['Turn On the Workspace', 'Turn on the Workspace']);
  assert.deepEqual([mac.comments.sendAll(3), windows.comments.sendAll(3)], ['Send All 3', 'Send all 3']);
  // Only capitals differ, and never in a sentence. Keys and paths are the system's own.
  const [ours, theirs] = [all(mac), all(windows)];
  for (const [n, [path, text]] of ours.entries()) {
    if (/(Keys|fileExample)$/.test(path)) continue;
    assert.equal(text.toLowerCase(), theirs[n][1].toLowerCase(), path);
    if (/[.?]$/.test(text)) assert.equal(text, theirs[n][1], `${path} is a sentence`);
  }
});

test('the example of a path is one that the system has', () => {
  const [mac, windows, linux] = (['mac', 'windows', 'linux'] as const).map((s) => wordsFor(s).installed.fileExample);
  assert.match(mac, /^\/Users\/you\//);
  assert.match(windows, /^C:\\Users\\you\\/);
  assert.match(linux, /^\/home\/you\//);
});

test('what a yes starts is named before', () => {
  const { help } = wordsFor('mac').settings.askChanges;
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.ok(!help([], false).includes('already here'));
  assert.match(help(['a'], true), /used too: your changes to Appliance, and 1 plugin with code \(a\)\.\n/);
  assert.match(help(names, false), /used too: 6 plugins with code \(a, b, c, d, e and others\)\.\n/);
});

test('a state is one word, wherever it is', () => {
  const { state } = wordsFor('mac');
  assert.deepEqual(
    [state.running, state.starting, state.stopped, state.failed],
    ['Running', 'Starting', 'Stopped', 'Failed']
  );
  assert.equal(state.of('FormSG', state.running), 'FormSG, running');
});
