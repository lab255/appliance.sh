// Whether each program in a Mac app starts on the oldest macOS that it is for.
//
// macOS starts a program, or loads a library, only if the system has every symbol
// that it is linked to, used or not. So one that is too new stops it at once, and on
// a newer Mac nothing shows that. The compiler does know since when there is each:
// here it is given all of them, as if they were used in a program for that macOS.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { programsIn } from './rights.mjs';

const run = (command, ...args) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'pipe'] });
const number = (version) => version.split('.').reduce((sum, part, at) => sum + part / 1000 ** at, 0);

/** Of the libraries that are no frameworks. */
const HEADERS = `
  CommonCrypto/CommonRandom aio arpa/inet copyfile crt_externs curses dirent dispatch/dispatch dlfcn dns_sd
  errno execinfo fcntl fenv fts glob grp iconv ifaddrs langinfo libgen libkern/OSAtomic
  libkern/OSCacheControl libproc locale mach-o/dyld mach-o/getsect mach/mach mach/mach_time mach/mach_vm
  malloc/malloc math membership net/if netdb notify objc/message objc/objc-exception objc/objc-sync
  objc/runtime os/lock os/log os/os_sync_wait_on_address os/proc os/signpost poll pthread pthread/qos pwd
  sandbox sched semaphore setjmp signal simd/simd spawn stdio stdlib string sys/acl sys/attr sys/clonefile
  sys/event sys/file sys/ioctl sys/mman sys/mount sys/random sys/resource sys/select sys/sem sys/shm
  sys/socket sys/stat sys/statvfs sys/sysctl sys/time sys/times sys/uio sys/utsname sys/wait sys/xattr
  sysdir syslog termios time timingsafe ulimit unistd util utime utmpx wchar wctype xlocale xpc/xpc zlib`
  .trim()
  .split(/\s+/);
/** Those that have no header of the same name. */
const FRAMEWORKS = { IOKit: 'IOKit/IOKitLib.h' };

/**
 * The names that the compiler can't date, as no header has them, by the macOS whose
 * SDK is the first to have them, of 11.0, 11.1, 11.3, 12.3 and 13.0. Another one has
 * to be looked up in the `.tbd` files of those, for arm64, and added.
 */
const UNDATED = new Map(
  readFileSync(new URL('undated.txt', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
    .flatMap(([since, ...names]) => names.map((name) => [name, since]))
);

/** The symbols that this can't be loaded without. One that is linked weakly may be missing. */
function symbolsOf(file) {
  const symbols = [];
  for (const line of run('nm', '-mu', file).split('\n')) {
    // The linker adds the last one, which has no `_` before it.
    if (!line.trim() || line.endsWith(' external dyld_stub_binder (from libSystem)')) continue;
    const [, weak, name, from] =
      line.match(/^\s+\(undefined\) (weak )?external _(\S+) \((?:from (\S+)|dynamically looked up)\)$/) ?? [];
    if (!name) throw new Error(`${file} can’t be checked: ${line}`);
    // Those of C++ and Swift have no name here. Their own compilers see to them.
    const other = /^(_Z|\$s)/.test(name) || /^(libswift|libc\+\+)/.test(from ?? '');
    // Node has these itself, for what it loads.
    if (!weak && !other && !(from === undefined && name.startsWith('napi_'))) symbols.push({ name, from });
  }
  // Each program has some. None would mean that they are no longer found.
  if (!symbols.some(({ from }) => from === 'libSystem')) throw new Error(`${file} can’t be checked: it has no symbols`);
  return symbols;
}

const CONTROL = 'appliance_control';

/** What the compiler says of a program for this macOS that uses all of these. */
function compile(oldest, frameworks, uses) {
  const source = [
    ...HEADERS.map((name) => `#import <${name}.h>`),
    ...frameworks.map((name) => `#import <${FRAMEWORKS[name] ?? `${name}/${name}.h`}>`),
    // Some headers have a newer function take the place of one, by its name.
    ...[...uses.keys()].map((name) => `#undef ${name}`),
    // To see that it says so of what is too new.
    `extern int ${CONTROL} __attribute__((availability(macos, introduced = 999.0)));`,
    'void uses(void) {',
    `(void)&${CONTROL};`,
    ...uses.values(),
    '}\n',
  ].join('\n');
  const flags = ['-fsyntax-only', '-fno-builtin', '-ferror-limit=0', '-Wno-everything', '-Wunguarded-availability'];
  const target = ['-target', `arm64-apple-macos${oldest}`];
  const { stderr, status, error } = spawnSync('xcrun', ['clang', '-x', 'objective-c', ...flags, ...target, '-'], {
    input: source,
    encoding: 'utf8',
    maxBuffer: 2 ** 28,
  });
  if (error) throw error;
  const all = (pattern) => [...stderr.matchAll(pattern)].map((match) => match.slice(1));
  return {
    works: status === 0,
    errors: all(/^(.*\berror: .*)$/gm).flat(),
    undated: all(
      /^<stdin>:(\d+):\d+: error: (?:use of undeclared identifier|builtin functions must be directly called)/gm
    ).map(([line]) => source.split('\n')[line - 1].match(/^\(void\)(?:&|\[)(\w+)/)?.[1]),
    newer: all(/^<stdin>:\d+:\d+: warning: '(\w+)' is only available on macOS ([\d.]+) or newer/gm),
  };
}

/** Those that came after this macOS, as `name (version)`, and those of which nobody has looked up since when they are. */
export function newerThan(oldest, file) {
  const symbols = symbolsOf(file);
  const frameworks = [...new Set(symbols.map(({ from }) => from))].filter((from) => from && !from.startsWith('lib'));
  const uses = new Map();
  const undated = new Set();
  for (const { name } of symbols) {
    const [, ofClass] = name.match(/^OBJC_(?:META)?CLASS_\$_(\w+)$/) ?? [];
    if (ofClass) uses.set(ofClass, `(void)[${ofClass} class];`);
    // Another form of a function, as `poll$NOCANCEL`, can be newer than the function.
    else if (name.includes('$')) undated.add(name);
    else uses.set(name, `(void)&${name};`);
  }
  let said = compile(oldest, frameworks, uses);
  // Without those that it doesn't know, it has to work.
  if (said.undated.length) {
    for (const name of said.undated) {
      undated.add(name);
      uses.delete(name);
    }
    said = compile(oldest, frameworks, uses);
  }
  const { works, errors, newer } = said;
  if (!works || errors.length) throw new Error(`${file} can’t be checked: ${errors[0] ?? 'the compiler failed'}`);
  if (!newer.some(([name]) => name === CONTROL))
    throw new Error(`${file} can’t be checked: the compiler does not say what is too new`);
  const dated = newer.filter(([name]) => name !== CONTROL);
  for (const name of undated) {
    const since = UNDATED.get(name);
    if (!since || number(since) > number(oldest)) dated.push([name, since ?? 'not in undated.txt']);
  }
  return dated.map(([name, since]) => `${name} (${since})`).sort();
}

/** The oldest macOS that this says it is for. An older one refuses it. */
export function builtFor(file) {
  const versions = [...run('otool', '-l', file).matchAll(/^\s*minos (\S+)$/gm)].map((match) => match[1]);
  if (versions.length !== 1) throw new Error(`${file} says no single macOS that it is for`);
  return versions[0];
}

/**
 * That all the programs in a folder start on the oldest macOS that they are for:
 * the one that `named` gives for each, or an older one that it says itself.
 */
export function checkOldest(folder, named) {
  const wrong = [];
  const programs = programsIn(folder);
  if (!programs.length) throw new Error(`there is no program in ${folder}`);
  for (const program of programs) {
    const file = join(folder, program);
    const [its, wanted] = [builtFor(file), named(program)];
    if (number(its) > number(wanted)) wrong.push(`${program} is built for macOS ${its}, not ${wanted}`);
    const newer = newerThan(its, file);
    if (newer.length) wrong.push(`${program} does not start on macOS ${its}: ${newer.join(', ')}`);
  }
  if (wrong.length) throw new Error(wrong.join('\n'));
}
