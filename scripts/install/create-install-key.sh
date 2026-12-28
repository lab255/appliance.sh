#!/bin/sh
# Makes the key that signs the lists of files for the installers. Only the owner of
# the repository runs this, on their own computer, after the steps in
# docs/release.md that make the GitHub environment `install-signing`:
#
#   sh scripts/install/create-install-key.sh
#
# The private key goes to the GitHub secret through standard input. It is also in a
# file that only you can read, until you say that a copy of it is in your vault. At
# every end the file is removed. The private key itself is never shown.
set -eu
set +x
umask 077
repo=lab255/appliance.sh
place=install-signing
secret=APPLIANCE_INSTALL_SIGNING_KEY

folder=''    # with the private key
sent=no      # whether GitHub has it: no, yes, or unknown
replacing='' # there was a secret before
saved=''     # the copy is in the vault

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

secret_exists() {
  names=$(gh secret list --repo "$repo" --env "$place" --json name --jq '.[].name' 2>/dev/null) || return 2
  printf '%s\n' "$names" | grep -Fx "$secret" >/dev/null
}

# Runs at every end, also after Ctrl+C.
cleanup() {
  result=$?
  trap - EXIT
  trap '' HUP INT TERM
  if [ -z "$folder" ]; then exit "$result"; fi
  if rm -rf "${folder:?}"; then
    removed="The file with the private key was removed from this computer."
  else
    removed="The file with the private key could NOT be removed. Delete this folder: $folder"
    result=1
  fi
  printf '\n%s\n' "$removed"
  if [ -n "$saved" ]; then exit "$result"; fi
  if [ "$sent" = unknown ] && [ -z "$replacing" ]; then
    # Stopped in the middle, so GitHub has to say it.
    found=0
    secret_exists || found=$?
    case $found in 0) sent=yes ;; 1) sent=no ;; esac
  fi
  printf 'This was stopped before you confirmed the copy in your vault.\n'
  case $sent in
    yes) printf 'The GitHub secret WAS set, with the key that is now removed. Do not use that key.\n' ;;
    no) printf 'The GitHub secret was NOT set.\n' ;;
    *) printf 'It is not known whether the GitHub secret was set. Do not use that key.\n' ;;
  esac
  printf 'Run this again. It makes a new key.\n'
  if [ "$result" -eq 0 ]; then result=1; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

for tool in openssl gh base64 mktemp; do
  command -v "$tool" >/dev/null || fail "$tool is missing."
done
rules=$(gh api "repos/$repo/environments/$place/deployment-branch-policies" --jq '.branch_policies[] | .type + " " + .name') ||
  fail "The environment $place does not exist, or it has no rule for tags. See docs/release.md."
[ "$rules" = 'tag v*' ] || fail "The environment $place must allow only tags with the name v*. See docs/release.md."
found=0
secret_exists || found=$?
case $found in
  0)
    printf 'There is a key on GitHub already. With a new one, a release works only after the\n'
    printf 'new public key is in the installers. Type "replace" to replace it: '
    read -r answer || answer=''
    [ "$answer" = replace ] || fail "Stopped. Nothing was changed."
    replacing=1
    ;;
  1) ;;
  *) fail "The secrets on GitHub could not be listed. Nothing was changed." ;;
esac

folder=$(mktemp -d "${TMPDIR:-/tmp}/appliance-install-key.XXXXXXXX")
file="$folder/install-signing-key.pem"
openssl ecparam -name prime256v1 -param_enc named_curve -genkey -noout -out "$file"
public=$(openssl ec -in "$file" -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
[ "${#public}" -eq 124 ] || fail "The key could not be made."
fingerprint=$(sh "$(dirname "$0")/check-install-key.sh" "$file")

sent=unknown
gh secret set "$secret" --repo "$repo" --env "$place" <"$file" || fail "GitHub did not take the key."
sent=yes

printf '\nThe private key is on GitHub now, as the secret %s.\n' "$secret"
printf '\nPublic key, to be committed:\n%s\n' "$public"
printf '\nFingerprint:\n%s\n' "$fingerprint"
printf '\nPrivate key, for your vault. Only you can read this file:\n%s\n' "$file"
printf '\nPut a copy of the file in your vault. Then compare the fingerprint of the copy:\n'
printf '  <command that prints the key from your vault> | sh scripts/install/check-install-key.sh /dev/stdin\n'
while [ -z "$saved" ]; do
  printf '\nType "saved" when the copy is in your vault. Then the file is removed: '
  read -r answer || fail "There was no answer."
  if [ "$answer" = saved ]; then saved=1; fi
done
