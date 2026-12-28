#!/bin/sh
# Makes the key that signs the lists of files for the installers. Only the owner of
# the repository runs this, on their own computer, after the steps in
# docs/release.md that make the GitHub environment `install-signing`:
#
#   sh scripts/install/create-install-key.sh
#
# The private key goes straight to the GitHub secret, through standard input. It is
# only ever in the memory of this script: there is no file, no copy, and it is not
# shown. A lost key is replaced by a new one. Shows only the public key.
set -eu
set +x
umask 077
repo=lab255/appliance.sh
place=install-signing
secret=APPLIANCE_INSTALL_SIGNING_KEY

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

for tool in openssl gh base64; do
  command -v "$tool" >/dev/null || fail "$tool is missing."
done
rules=$(gh api "repos/$repo/environments/$place/deployment-branch-policies" --jq '.branch_policies[] | .type + " " + .name') ||
  fail "The environment $place does not exist, or it has no rule for tags. See docs/release.md."
[ "$rules" = 'tag v*' ] || fail "The environment $place must allow only tags with the name v*. See docs/release.md."
names=$(gh secret list --repo "$repo" --env "$place" --json name --jq '.[].name') || fail "The secrets could not be listed."
if printf '%s\n' "$names" | grep -Fx "$secret" >/dev/null; then
  fail "There is a key already. To replace it, follow \"Replace the key\" in docs/release.md. Nothing was changed."
fi

private=$(openssl ecparam -name prime256v1 -param_enc named_curve -genkey -noout) || fail "The key could not be made."
public=$(printf '%s\n' "$private" | openssl ec -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
[ "${#public}" -eq 124 ] || fail "The key could not be made. Nothing was sent."
printf '%s\n' "$private" | gh secret set "$secret" --repo "$repo" --env "$place" ||
  fail "GitHub did not take the key. Run this again; it makes a new one."
private=''

printf '\nPublic key, to be committed:\n%s\n' "$public"
printf '\nFingerprint (SHA-256):\n%s\n' "$(printf '%s' "$public" | openssl base64 -d -A | openssl dgst -sha256 | sed 's/^.*= *//')"
