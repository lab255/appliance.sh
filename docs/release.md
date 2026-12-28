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

## Checksums and install scripts

| Release file                                    | Covers                                           | Read by                              |
| ----------------------------------------------- | ------------------------------------------------ | ------------------------------------ |
| `checksums-cli.txt`                             | The CLI for every system, and the Windows helper | The npm install script, `install.sh` |
| `checksums-aarch64.txt`, `checksums-x86_64.txt` | The macOS app                                    | `install.sh`                         |
| `checksums-windows-x86_64.txt`                  | The Windows installer                            | `install.ps1`                        |
| `SHA256SUMS`                                    | The guest files only                             | Released CLIs, for `vm update`       |

Don't add other files to `SHA256SUMS`, and don't rename any of these.

npm gets a new version before its CLI is built, so the package can't contain the
checksum. The install script reads it from the release, tries again for about two and
a half minutes when it is not there yet, and installs nothing without a match. `release-cli-binaries.yml`
uploads `checksums-cli.txt` after the files that it names. After a second upload
of the CLI, let the workflow upload the list too.

`install.sh` and `install.ps1` are files of every release, because the website
sends people to the ones of the latest release. `release.yml` uploads them right
after it starts the builds. If that step fails, or if you make a release by hand:

```sh
gh release upload v<version> --clobber scripts/install/install.sh scripts/install/install.ps1
```

Until the builds are done, a script says that the version is still being
published. See [install.md](install.md) for what the scripts do and check.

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
