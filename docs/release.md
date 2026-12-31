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

## When a release is the latest

The desktop's updater, the command line and the download page go by the release that GitHub calls the latest.
`nx release` gives a new one that mark at once, up to an hour before its files are there. So `release.yml` gives the mark
back to the release that had it, and the last step of `release-desktop.yml` moves it once every file of
`.github/scripts/latest-release.mjs` is there. That is also where a file is added or left out.

If giving it back fails, the run of `release.yml` only shows a warning, as the files still have to be built. Then the new
release is the latest without them. To give the mark back by hand: `gh release edit <the one that had it> --latest`.

If the last step stops, the other release stays the latest. Look at which files are missing, run their workflow again for
the same tag, and then the desktop's.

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

## Two VMs side by side

**Before each release, try this on a Mac with Apple silicon.** No CI job does: hosted
Macs with Apple silicon cannot start VMs, and the Intel ones run one VM at a time. It
opens one project in two new VMs, each with a page that shows the name of its VM. Use
the command of the new version, and first close anything else that has port 5173.

Run the blocks in one terminal, one after another. The names have the time in them, so
that they are new. `made` holds the VMs of this try, and only those are deleted at the
end.

```sh
made=()
one=side-one-$(date +%H%M%S)
two=side-two-${one##*-}
folder=$(mktemp -d) && cd "$folder" && for vm in $one $two; do
  if [ -e ~/.appliance/vm/$vm ]; then echo "$vm is there already. Stop here."; break; fi
  made+=($vm)
  cat > $vm.json <<EOF
{
  "setup": [],
  "run": { "app": "node -e \"require('http').createServer((_, r) => r.end('$vm\\\\n')).listen(5173, '127.0.0.1')\"" },
  "open": "http://localhost:5173"
}
EOF
  appliance workspace open octocat/Hello-World --vm $vm --recipe $vm.json
done
```

Each has to say `hello-world is ready` and print its address. If not, the try has
failed: run only the last block. Open both addresses in a browser: each shows the name
of its own VM. This part needs port 80, so no other Appliance may have it, such as one
of another user. The rest does not:

```sh
curl -fsS --fail-early http://$one.appliance.localhost:5173 http://$two.appliance.localhost:5173 http://localhost:5173
```

This has to show the first VM, the second, and the first again. Stop the first:

```sh
appliance vm stop --name $one
sleep 10
curl -fsS --fail-early http://$two.appliance.localhost:5173 http://localhost:5173
```

Now both have to show the second VM, because it got the port. Open the first again:

```sh
appliance workspace open octocat/Hello-World --vm $one --recipe $one.json
curl -fsS --fail-early http://$one.appliance.localhost:5173 http://$two.appliance.localhost:5173 http://localhost:5173
```

This has to show the first VM, the second, and the second again, because it keeps the
port. At the end, delete the VMs of this try:

```sh
for vm in "${made[@]}"; do
  appliance vm stop --name $vm
  appliance vm delete --name $vm
done
```

## Alpine in the VMs

`packages/vm/src/alpine.rs` names the Alpine release and, for installed apps, the
lowest version of each package.

**Before each release, raise the lowest versions.** Compare the list with Alpine's
newest builds and raise what has moved. A Mac downloads these packages again for
each version of Appliance, but only the list keeps out an older copy that Alpine
signed. Test a start on a Mac after each change. The list of 3.21 is for Windows
VMs that were made with it; leave it as it is.

**When the Alpine version changes, add it to `UPGRADED` in `wsl_system.rs`** and
keep the earlier entries: Windows VMs that were upgraded to them still use those
systems. Compare `/etc/apk/world` in the new root filesystem with `ROOT` in
`wsl_upgrade.rs`.

**When you change the packages that a VM installs**, a test names the list in
`wsl_upgrade.rs` that has to change too. What is not in it is taken for a package
that a person added.

**When you raise a lowest version**, or replace a package in the VM for apps, add
the old entry to `RUNTIME_BEFORE` in `wsl_upgrade.rs`. Append the new entry to
`EVER_NAMED` in its test, and keep all entries that are there. The test fails
until both are done.

**When the Alpine version changes, check its signatures.** The hashes of the boot
files and of the Windows root filesystem are in `images.rs`, `guest.rs` and
`backend/wsl.rs`. A `.sha256` file from the same server proves nothing about them.
For both processors, download `alpine-netboot-<version>` and
`alpine-minirootfs-<version>` with their `.asc` files and run `gpg --verify`.
Compare the fingerprint of the key with one from another source than the download
server: <https://www.alpinelinux.org/downloads/> shows it, and it should be the
same as at the last change. The hashes in the code have to be those of the files
in the checked archives. Write the result in the pull request.

3.23.8 was signed by `0482 D840 22F5 2DF1 C4E7 CD43 293A CD09 07D9 495A`.
