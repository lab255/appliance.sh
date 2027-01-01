// That nothing for Mac can be on a release before it is signed, and that the certificate is
// only where it is needed. How the signing itself works is tried in mac-commands.yml.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
/** Without its comments. */
const code = (text) => text.replace(/^\s*#.*\n/gm, '');
/** Each job of a workflow by its name. */
const jobs = (text) =>
  Object.fromEntries(
    code(text)
      .split(/^jobs:\n/m)[1]
      .split(/^ {2}(?=[\w-]+:\n)/m)
      .filter((job) => job.trim())
      .map((job) => [job.slice(0, job.indexOf(':')), job])
  );

const release = jobs(read('../workflows/release-cli-binaries.yml'));
const check = read('../workflows/mac-commands.yml');
const action = code(read('../actions/mac-commands/action.yml'));
const SECRET = /secrets\.(?!GITHUB_TOKEN)\w+/;

test('only the last job uploads anything for Mac, and only what was signed', () => {
  const uploads = Object.keys(release).filter(
    (job) => release[job].includes('gh release upload') && release[job].includes('apple-darwin')
  );
  // The one that compiles hands them over, and uploads the others by name.
  assert.deepEqual(uploads, ['build', 'upload-mac-commands']);
  assert.doesNotMatch(release.build.slice(release.build.indexOf('ASSETS=(')), /apple-darwin/);
  const upload = release['upload-mac-commands'];
  assert.match(upload, /^ {4}needs: \[build, sign-mac-commands\]$/m);
  // With an `if` of its own it could run although the signing failed.
  assert.doesNotMatch(upload, /^\s*(- )?if:|continue-on-error/m);
  assert.match(upload, /name: mac-commands-signed/);
  assert.match(upload, /sha256sum --check --strict[^]*gh release upload/);
  for (const program of ['appliance', 'appliance-credhelper'])
    for (const triple of ['aarch64-apple-darwin', 'x86_64-apple-darwin'])
      assert.match(upload, new RegExp(`^ +${program}-${triple}( |$)`, 'm'));
});

test('the certificate is only in the job that signs, for a tag, and not on a pull request', () => {
  const sign = release['sign-mac-commands'];
  assert.match(sign, /^ {4}if: \$\{\{ inputs\.publish && startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}$/m);
  assert.match(sign, /^ {4}environment: publish$/m);
  assert.match(sign, /released: 'true'/);
  assert.doesNotMatch(sign, /contents: write|continue-on-error|pnpm|npm |cargo|setup-/);
  for (const [name, job] of Object.entries(release))
    if (name !== 'sign-mac-commands') assert.doesNotMatch(job, /APPLE_/);
  assert.doesNotMatch(check, SECRET);
  assert.doesNotMatch(check, /released: |environment:|contents: write|gh release upload|pull_request_target/);
  assert.doesNotMatch(read('../workflows/mac-credential-helper.yml'), SECRET);
});

test('they are signed, accepted and checked in this order, and the certificate is gone before one starts', () => {
  const steps = action.split(/^ {4}- name: /m).slice(1);
  assert.deepEqual(
    steps.map((step) => step.split('\n')[0]),
    [
      'Import the certificate',
      'Sign them',
      'Delete the certificate',
      'Have Apple check them',
      'Check the signatures, and start them',
    ]
  );
  assert.match(steps[2], /^ {6}if: always\(\)$/m);
  assert.doesNotMatch(action, /continue-on-error/);
  // Each secret is given to one step only.
  for (const secret of ['certificate', 'certificate-password', 'apple-id', 'apple-password', 'apple-team-id'])
    assert.equal(action.split(`inputs.${secret} }}`).length, 2, secret);
});
