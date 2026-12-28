# Release operations

## Control-plane release signing (AP-225 / AP-226)

`release-cli-binaries.yml` transfers the two guest api-server binaries, console
bundle, and `SHA256SUMS` to its separate `release-signing` environment job. That
job uploads the guest assets in one release operation, adding
`control-plane-release.json` and `control-plane-release.sig.json` when the
signing secret is provisioned; a pinned CLI therefore cannot observe a guest
binary-only window while signing is still running. The RFC-8785/Ed25519
envelope covers the artifact names, architectures, byte counts and SHA-256
values plus the sibling GHCR api-server multi-arch manifest digest. The workflow
waits for that image tag using the configurable `image_digest_poll_attempts` and
`image_digest_poll_seconds` budget. An `image_manifest_digest` override is still
checked against `imagetools inspect`; wiring an explicit `needs:` relationship
to the sibling image workflow remains a follow-up because GitHub workflows run
independently.

Before AP-226, `publish=true` without `APPLIANCE_RELEASE_SIGNING_KEY` uploads the
unsigned binaries and `SHA256SUMS`, writes **UNSIGNED release — AP-226 not
provisioned** to the job summary, and publishes no payload/envelope. The default is now
`require_signature=true` (AP-226), making a missing secret fatal. `publish=false` uploads nothing but executes a
throwaway-key sign-and-verify self-check. The secret value is standard base64
for exactly one raw 32-byte Ed25519 seed. Never paste, log, or commit it.

Signed generations are derived from semver as `major*1,000,000 + minor*1,000 +
patch`. The signing script rejects a generation that does not match the version
or fails to exceed the newest previously published signed payload, preventing an
old tag rerun from minting a signed downgrade with a newer workflow-run number.

AP-226 provisioning checklist (production public key pinned and signature default enabled):

1. Generate the offline production Ed25519 identity and record its custody,
   backup, rotation, and revocation procedure. Signed blacklist distribution is
   still an AP-226/CU2 follow-up; until then revocation requires a CLI upgrade.
2. Replace the intentionally empty `PINNED_RELEASE_TRUST.keys` mapping in
   `packages/sdk/src/models/release-trust.ts` with that production public key
   and its `ed25519:sha256:<hex>` pin, then consciously delete the empty-pin test.
3. Create the GitHub Actions environment named exactly `release-signing`, add
   tag/deployment protection and release-owner reviewers, and store the matching
   standard-base64 32-byte seed there as the environment secret named exactly
   `APPLIANCE_RELEASE_SIGNING_KEY`.
4. Run a non-publishing workflow dry run, then publish a canary and confirm the
   CLI reports `staged asset signed by keyId …` and both VZ/WSL seed checks pass.
5. As the final AP-226 step, change the workflow input `require_signature`
   default to `true`; thereafter a missing secret stops the release.

## Signed lists for the installers

`install.sh`, `install.ps1` and the npm package install only files that are in a signed
list of the release. There are two, because the files are ready at different times:

| Release file                            | Covers                                           | Read by                              |
| --------------------------------------- | ------------------------------------------------ | ------------------------------------ |
| `appliance-install-cli.txt`, `.sig`     | The CLI for every system, and the Windows helper | The npm install script, `install.sh` |
| `appliance-install-desktop.txt`, `.sig` | The macOS apps and the Windows installer         | `install.sh`, `install.ps1`          |

```
appliance-install-v1
part cli
version 1.69.2
file <SHA-256> <size in bytes> <name>
```

The signature is ECDSA P-256 with SHA-256, in DER form, over exactly these bytes. macOS
can check that with its own `openssl`; it can't check Ed25519, so this is not the key of
the control-plane release above. [`manifest-cases.mjs`](../scripts/install/manifest-cases.mjs)
has bad lists that the tests give to all three readers.

`sign-install-list.yml` makes both, in three jobs. The first writes the list from the files
that the build made. The second signs it: it is the only one in the environment
`install-signing`, and it runs no code from this repository or from a package. The third
checks the signature, compares the list with the published files, and uploads it.
If the key is missing, or does not belong to the public key in the
installers, the workflow fails and the installers refuse the version. `SHA256SUMS` and the
`checksums-*.txt` files stay as they are; released versions read `SHA256SUMS`.

**Timing.** npm has a new version before its CLI is built. In 8 releases from 1.65.0 to
1.69.1 the CLI was built 3 to 5.5 minutes after npm had the version. Signing and checking
add about 2 minutes (not measured in a release yet). So the list is there after about 7.5
minutes at most, plus the time until you approve the signing (below). The npm install
script waits for the list for about 20 minutes. The desktop list comes about 35 minutes
after the release, also plus your approval. Until then, `install.sh` on a Mac and
`install.ps1` say that the version is still being published.

### Make the key (owner, once)

These steps change settings on GitHub, so only the owner does them, on their own computer.

1. Make the environment. It allows only version tags, and waits for your approval:

   ```sh
   gh api -X PUT repos/lab255/appliance.sh/environments/install-signing --input - <<JSON
   {
     "reviewers": [{"type": "User", "id": $(gh api user --jq .id)}],
     "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}
   }
   JSON
   gh api -X POST repos/lab255/appliance.sh/environments/install-signing/deployment-branch-policies \
     -f name='v*' -f type=tag
   ```

   GitHub lets administrators skip an approval. The command above can't change that. So open
   **Settings → Environments → install-signing**, turn off **Allow administrators to bypass
   configured protection rules**, and save. This has to show `false`:

   ```sh
   gh api repos/lab255/appliance.sh/environments/install-signing --jq .can_admins_bypass
   ```

   **Each release then needs your approval again.** After the approval of the release itself
   come two more: for the CLI about 6 minutes after npm has the version, and for the desktop
   app about half an hour later. Approve only when all of this is right,
   because another workflow can have the same name:

   - The run is **Release CLI binaries** or **Release desktop app**.
   - It runs for the tag that you just released.
   - Its commit is `chore(release): publish <version>`, and that commit is on `main`.

   Approve the one for the CLI soon. Until then, for people who install the new version:

   - `npm install` waits, and shows only its usual progress. It continues by itself within a
     minute after the list is there. After about 20 minutes it fails with `HTTP 404`, and they
     have to run it again.
   - `install.sh` and `install.ps1` stop, change nothing, and say that the version is still
     being published. On a Mac and on Windows that is until the desktop list is there.

   The approval is there because the rule for tags only looks at the name. Any workflow token
   that can write to the repository can make a `v*` tag, on a commit with a workflow of its
   own, and that workflow could read the key.

2. Make the key:

   ```sh
   sh scripts/install/create-install-key.sh
   ```

   This sends the private key to the secret `APPLIANCE_INSTALL_SIGNING_KEY` in that
   environment, and shows the public key, its fingerprint and the path of a file with the
   private key. Only you can read the file. Put a copy of it in your vault, then type
   `saved`: the file is removed. It is also removed when you stop before that, and the
   command says whether GitHub has the key already. Then run it again for a new key. Use a
   computer with an encrypted disk, because a deleted file can sometimes be restored.

   This checks the copy, without another file, and shows only its fingerprint:

   ```sh
   <command that prints the key from your vault> | sh scripts/install/check-install-key.sh /dev/stdin
   ```

3. Put the public key in the three places that have the placeholder:
   `packages/cli/scripts/install-manifest.mjs`, `scripts/install/install.sh` and
   `scripts/install/install.ps1`. `node scripts/install/release-manifest.mjs check-key`
   says whether they are right. `release.yml` runs it first, and releases nothing while the
   placeholder is there. Write the fingerprint here: _not made yet_.

4. Make it harder to get to the key without you. In **Settings → Actions → General**, set the
   workflow permissions to read. In **Settings → Rules → Rulesets → Protect releases**, turn on
   **Restrict creations**, and add yourself and the app **GitHub Actions** to the bypass list,
   because `release.yml` pushes the tag with its own token. These two were not tried yet. Do
   them between two releases, and watch the next one.

The only copy of the private key is in the owner's vault. Nothing in a release needs it. With
it, the owner can set the secret again after it was lost on GitHub:
`gh secret set APPLIANCE_INSTALL_SIGNING_KEY --env install-signing --repo lab255/appliance.sh < <file>`.

### Replace the key

Do this when the key and its copy are lost, or when somebody may know it.

1. Run step 2 above. It asks before it replaces the secret.
2. Put the new public key in the three places.
3. Take the old key out when it may be known to somebody. Otherwise it can stay in the list,
   so that the scripts also install the versions that it signed.
4. Release, and deploy the scripts on the website. Put the new copy in the vault.

npm versions that are out keep the old key, each for its own version.

### Raise the minimum

`minimum` in `install.sh` and `install.ps1` is the oldest version that they install. Raise it
in **every release that fixes a security problem**, to that version, and deploy the scripts
after its files are out. Otherwise somebody who can choose the latest release on GitHub can
offer the version with the problem.

### The scripts on the website

The website serves the bytes of `scripts/install/install.sh` and `install.ps1` at
<https://appliance.sh/install> and <https://appliance.sh/install.ps1>. They are not files of
the release. Deploy the website after a change to them, but not before a release that they
can install.

### The certificate of the Windows installer

`install.ps1` also wants the identity number that Microsoft gave Lab255 for Trusted Signing.
It was the same in 1.65.0, 1.68.0, 1.69.0 and 1.69.1, with three different certificates. If Lab255
goes through the check of its identity again, the number can change. Then compare the new
installer with `Test-Signature` in `install.ps1` before the release.

## The server image

`release-api-server-image.yml` publishes the image to `ghcr.io/<repository
owner>/api-server`. Installers find it through the signed release file and pull it
by digest, without a login. So the package has to be public, and
`API_SERVER_IMAGE` in `packages/sdk/src/release-evidence.ts` has to name the same
owner. A package on GHCR does not move with a repository, and a new one starts as
private.

`scripts/check-server-image.mjs` checks this without a login: `release.yml` runs it
before it makes a version, and `release-cli-binaries.yml` runs it for the image of
the new version after the signed release file is uploaded.

## Regenerating the Windows credential-helper digest

The npm package pins the normalized Windows credential helper's SHA-256. The
release workflow refuses to upload a helper that differs from this baked value.
Regenerate it after any helper source, Rust dependency, toolchain, normalization,
or build-recipe change:

```sh
cargo install cargo-xwin --version 0.23.1 --locked
pnpm --filter @appliance.sh/cli credhelper:digest
```

The command uses Rust 1.96.0 and cargo-xwin 0.23.1, downloads the dated MSVC
sysroot, verifies its checked-in SHA-256 before extracting it into cargo-xwin's
local cache, runs the same release cross-build and PE normalization as Actions,
and writes `packages/cli/scripts/credential-helper-checksums.json`. Use
`APPLIANCE_CREDHELPER_SYSROOT_ARCHIVE=/path/to/windows-msvc-sysroot.tar.xz` to
reuse an already downloaded archive.

### Static C runtime

The helper is linked with `-C target-feature=+crt-static`, and so is
`appliance-vm.exe` (see `packages/vm/.cargo/config.toml`). A dynamically linked
build imports `VCRUNTIME140.dll`. That DLL comes from the Visual C++
redistributable, which fresh Windows 11 doesn't include, so the binary fails with
`STATUS_DLL_NOT_FOUND` (0xC0000135) before `main()`. The CLI reports this as
"exit 53".

GitHub's Windows runners have the redistributable installed, so version probes
in CI can't catch it. Instead, `packages/cli/scripts/pe-imports.mjs` reads each
binary's import table: the helper recipe refuses to pin such a build, and
`release-desktop.yml` checks every installed `.exe` and `.dll`.

### Authenticode and the pin (AP-202)

The pin is always over the **unsigned** normalized helper. Release builds
Authenticode-sign Windows binaries with Azure Trusted Signing (the Lab255
profile), and a signature can't be pinned in advance because its RFC 3161
timestamp changes on every signing. Every digest check (the desktop release
guards, `verify-credential-helper-digest.mjs` and the npm postinstall) therefore
hashes the helper with its Authenticode table stripped
(`packages/cli/scripts/authenticode.mjs`). Stripping truncates the trailing
certificate table and zeroes the security directory and the PE checksum, which
restores the unsigned bytes exactly: the normalized helper has CheckSum 0 and an
8-byte-aligned length. Each code byte stays pinned. Windows validates the
signature itself, and `release-desktop.yml` asserts that every shipped PE has a
valid Lab255 signature.

Signing configuration lives in the `publish` environment: the secrets
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`, and the variables
`AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT` and `AZURE_SIGNING_PROFILE`.
If none of the six is set the build is unsigned and prints a warning. If only
some are set the build fails. Set the variable `WINDOWS_SIGNING_REQUIRED=1` to
make missing signing configuration fatal.

The desktop installer is signed. The standalone CLI release assets
(`release-cli-binaries.yml`) are still cross-built unsigned until the AP-202
follow-up signs them too.
