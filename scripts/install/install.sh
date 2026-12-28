#!/bin/sh
# Installs or updates Appliance: https://github.com/lab255/appliance.sh
#
#   curl -fsSL https://github.com/lab255/appliance.sh/releases/latest/download/install.sh | sh
#
# macOS 13 or later: the desktop app, and an `appliance` command that belongs to it.
# Linux with glibc: the `appliance` command only.
#
# It changes only these places, needs no sudo, and sends no data:
#   macOS  /Applications/Appliance.app, or ~/Applications/Appliance.app
#   both   ~/.local/bin/appliance, and one line in a shell file for the PATH
#
# Settings, for example `curl ... | APPLIANCE_VERSION=1.70.0 sh`:
#   APPLIANCE_VERSION   install this version instead of the latest one
#   APPLIANCE_APP_DIR   the folder for Appliance.app (macOS)
#   APPLIANCE_BIN_DIR   the folder for the `appliance` command
#   APPLIANCE_NO_PATH   set to 1 to leave the shell files alone
#
# The checksums find a damaged download. They come from the same release, so
# they can't find a release that somebody changed. On macOS, the signature of
# the app and the check by Apple protect against that. The Linux program has no
# signature yet.
#
# Everything is in functions, and the last line starts them: a script that was
# only partly downloaded does nothing.

say() { printf '%s\n' "$*"; }

warn() { printf '%s\n' "$*" >&2; }

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

# Stops with a reason, and with what to do instead, where Appliance can't run.
check_system() {
  case $(uname -s) in
    Darwin) system=macos ;;
    Linux) system=linux ;;
    MINGW* | MSYS* | CYGWIN*)
      fail "This script is for macOS and Linux. On Windows, open PowerShell and run this command: irm $repo/releases/latest/download/install.ps1 | iex"
      ;;
    *) fail "Appliance does not support $(uname -s). Use a computer with macOS, Windows 11 or Linux. Nothing was changed." ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=aarch64 ;;
    x86_64 | amd64) arch=x86_64 ;;
    *) fail "Appliance does not support this processor: $(uname -m). Use a computer with a 64-bit Intel, AMD or ARM processor. Nothing was changed." ;;
  esac
  if [ "$system" = macos ]; then
    # A terminal under Rosetta says x86_64 on an Apple processor.
    if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=aarch64; fi
    # The app starts on macOS 11, but the command, which starts the VM, does not.
    release=$(sw_vers -productVersion)
    if [ "${release%%.*}" -lt 13 ]; then
      fail "Appliance needs macOS 13 or later, but this Mac has macOS $release. Update macOS and run this again, or use a newer Mac. Nothing was changed."
    fi
  else
    # Where every program for glibc looks for it. Systems with musl don't have it.
    case $arch in
      x86_64) loader=/lib64/ld-linux-x86-64.so.2 ;;
      *) loader=/lib/ld-linux-aarch64.so.1 ;;
    esac
    if [ ! -e "$loader" ]; then
      fail "Appliance does not support Alpine Linux and other systems without glibc. Use Debian, Ubuntu or Fedora, for example in a container. Nothing was changed."
    fi
  fi
}

# Runs at every end, also after Ctrl+C. Puts the old app back if the new one did
# not get to its place, and removes the temporary folder.
cleanup() {
  exit_code=$?
  trap - EXIT
  trap '' HUP INT TERM
  if [ -n "$stage" ]; then
    if [ -d "$stage/old/Appliance.app" ] && [ ! -e "$app" ]; then
      if ! mv "$stage/old/Appliance.app" "$app"; then
        warn "Your previous app could not be restored. It is here: $stage/old/Appliance.app"
        exit 1
      fi
    fi
    rm -rf "${stage:?}" 2>/dev/null ||
      warn "Some temporary files could not be removed. You can delete this folder: $stage"
  fi
  exit "$exit_code"
}

cannot_write() {
  fail "Cannot write to $1. The disk may be full, or you may not have access. Nothing was changed."
}

# Makes a temporary folder next to the place of the new files, so that moving
# them there is one step.
make_stage() {
  mkdir -p "$1" 2>/dev/null || cannot_write "$1"
  stage=$(mktemp -d "$1/.appliance-install.XXXXXXXX" 2>/dev/null) || cannot_write "$1"
}

# get <url> <curl options>: only over HTTPS, also after a redirect. Without
# --retry: with it, the curl of some macOS versions reports success for a
# download that failed.
get() {
  url=$1
  shift
  curl -fL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 20 \
    --speed-limit 1 --speed-time 60 "$@" "$url" </dev/null
}

# download <file name in the release> <file> <curl option for the progress>
download() {
  result=0
  answer=$(get "$files/$1" "$3" -w '%{http_code}' -o "$2") || result=$?
  case $result in
    0) if [ "$answer" = 200 ]; then return; fi ;;
    23) cannot_write "$stage" ;;
    18 | 56) fail "The download was interrupted. Try again. Nothing was changed." ;;
    22) ;;
    *) no_connection "$result" ;;
  esac
  if [ "$answer" != 404 ]; then
    fail "GitHub returned error $answer. Try again later. Nothing was changed."
  elif [ -n "${APPLIANCE_VERSION:-}" ]; then
    fail "Version $version does not have the file $1. Choose another version at $repo/releases. Nothing was changed."
  fi
  fail "Version $version is still being published. Try again in 30 minutes. Nothing was changed."
}

no_connection() {
  fail "Cannot reach GitHub (curl error $1). Check your internet connection and try again. Nothing was changed."
}

find_version() {
  if [ -n "${APPLIANCE_VERSION:-}" ]; then
    version=${APPLIANCE_VERSION#v}
  else
    # GitHub answers with the address of the latest release, which ends with its
    # version. Everything after this uses that version, also when a new one is
    # published in the meantime.
    result=0
    address=$(get "$repo/releases/latest" -sI -o /dev/null -w '%{url_effective}') || result=$?
    if [ "$result" -ne 0 ]; then no_connection "$result"; fi
    version=${address##*/tag/v}
  fi
  # Numbers with dots, and possibly a suffix such as -beta.1.
  case $version in
    *[!0-9A-Za-z.+-]*) ;;
    [0-9]*.[0-9]*.[0-9]*)
      files="$repo/releases/download/v$version"
      return
      ;;
  esac
  if [ -n "${APPLIANCE_VERSION:-}" ]; then
    fail "APPLIANCE_VERSION must be a version like 1.70.0, not \"$APPLIANCE_VERSION\". Nothing was changed."
  fi
  fail "The latest version could not be found. Try again later. Nothing was changed."
}

sha256() {
  if have sha256sum; then
    sha256sum <"$1"
  else
    shasum -a 256 <"$1"
  fi | cut -d ' ' -f 1
}

# find_checksum <file name> <list of checksums in the release>
find_checksum() {
  download "$2" "$stage/checksums" -s
  checksum=$(awk -v name="$1" '{ sub(/^\*/, "", $2); sub(/^\.\//, "", $2); if ($2 == name) print $1 }' "$stage/checksums")
  case $checksum in
    *[!0-9a-f]*) checksum='' ;;
  esac
  if [ "${#checksum}" -ne 64 ]; then
    fail "This release has no valid checksum for $1, so it was not installed. Nothing was changed."
  fi
}

# download_checked <file name in the release>
download_checked() {
  if [ -t 2 ]; then progress=--progress-bar; else progress=-s; fi
  download "$1" "$stage/$1" "$progress"
  if [ "$(sha256 "$stage/$1")" != "$checksum" ]; then
    fail "The downloaded file $1 has the wrong checksum, so it was not installed. Try again. Nothing was changed."
  fi
}

# Stops before anything is downloaded when the place of the command is taken.
check_command_place() {
  command_file="$bin_dir/appliance"
  if [ -L "$command_file" ]; then
    if [ "$system" = macos ]; then
      case $(readlink "$command_file") in
        */Appliance.app/Contents/MacOS/appliance) return ;;
      esac
    fi
  elif [ ! -e "$command_file" ]; then
    return
  elif [ "$system" = linux ] && [ -f "$command_file" ] &&
    [ "$(dd if="$command_file" bs=1 skip=1 count=3 2>/dev/null)" = ELF ]; then
    # A program and not a script: the one from an earlier install.
    return
  fi
  fail "$command_file already exists and is not from this installer. Remove it, or set APPLIANCE_BIN_DIR to another folder. Nothing was changed."
}

app_is_open() {
  # The folder without links in its path, as the system shows it.
  real=$(cd "$app_dir" 2>/dev/null && pwd -P) || return 1
  # shellcheck disable=SC2009 # pgrep takes a pattern, and this is a path
  # Not `grep -q`: it stops early, and then ps reports a broken pipe.
  ps -axo comm= | grep -Fx "$real/Appliance.app/Contents/MacOS/appliance-desktop" >/dev/null
}

wait_until_app_is_closed() {
  while app_is_open; do
    # The script itself comes from the standard input, so ask in the terminal.
    if ! (: </dev/tty) 2>/dev/null; then
      fail "Appliance is open. Close the app and run this again. Nothing was changed."
    fi
    printf 'Appliance is open. Close the app, then press Enter to continue (Ctrl+C to stop). ' >/dev/tty
    read -r _ </dev/tty || fail "Stopped. Nothing was changed."
  done
}

app_version() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist" 2>/dev/null
}

# The app is complete, signed by Lab255 with a Developer ID, and checked by Apple.
app_is_genuine() {
  signer='identifier "sh.appliance.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = CPSYSMAZTA'
  codesign --verify --deep --strict -R "=$signer and notarized" "$1" >/dev/null 2>&1
}

find_app_folder() {
  if [ -n "${APPLIANCE_APP_DIR:-}" ]; then
    app_dir=${APPLIANCE_APP_DIR%/}
  elif [ -e /Applications/Appliance.app ]; then
    app_dir=/Applications
  elif [ -e "$HOME/Applications/Appliance.app" ] || [ ! -w /Applications ]; then
    app_dir="$HOME/Applications"
  else
    app_dir=/Applications
  fi
  case $app_dir in
    /*) ;;
    *) fail "APPLIANCE_APP_DIR must be a full path that starts with /. Nothing was changed." ;;
  esac
  app="$app_dir/Appliance.app"
  if [ -L "$app" ]; then
    fail "$app is a link. Remove it, or set APPLIANCE_APP_DIR to another folder. Nothing was changed."
  fi
  if [ -e "$app" ] && { [ ! -w "$app_dir" ] || [ ! -w "$app" ]; }; then
    fail "You do not have access to change $app. Ask the person who installed it to update it. Nothing was changed."
  fi
}

download_app() {
  file="Appliance_$arch.app.tar.gz"
  say "Downloading Appliance $version for macOS..."
  find_checksum "$file" "checksums-$arch.txt"
  download_checked "$file"
  mkdir "$stage/new" "$stage/old"
  tar -xzf "$stage/$file" -C "$stage/new" 2>/dev/null || cannot_write "$stage"
  say "Checking the app signature..."
  if ! app_is_genuine "$stage/new/Appliance.app"; then
    fail "The downloaded app does not have a valid signature, so it was not installed. Nothing was changed."
  fi
  if [ "$(app_version "$stage/new/Appliance.app")" != "$version" ]; then
    fail "The downloaded app is not version $version, so it was not installed. Nothing was changed."
  fi
}

install_macos() {
  find_app_folder
  if [ "$(app_version "$app")" = "$version" ] && app_is_genuine "$app"; then
    say "Appliance $version is already installed in $app_dir."
  else
    wait_until_app_is_closed
    make_stage "$app_dir"
    download_app
    wait_until_app_is_closed
    if [ -e "$app" ] && ! mv "$app" "$stage/old/Appliance.app"; then
      fail "macOS did not let this terminal replace the app. Allow it in System Settings > Privacy & Security > App Management, then run this again. Nothing was changed."
    fi
    # If this fails, cleanup puts the old app back.
    mv "$stage/new/Appliance.app" "$app" || cannot_write "$app_dir"
    say "Installed Appliance $version in $app_dir."
  fi
  if ! mkdir -p "$bin_dir" || ! ln -sf "$app/Contents/MacOS/appliance" "$command_file"; then
    fail "The app is installed, but the appliance command could not be added to $bin_dir."
  fi
}

install_linux() {
  make_stage "$bin_dir"
  file="appliance-$arch-unknown-linux-gnu"
  find_checksum "$file" checksums-cli.txt
  if [ -f "$command_file" ] && [ "$(sha256 "$command_file")" = "$checksum" ]; then
    say "The appliance command $version is already installed in $bin_dir."
    return
  fi
  say "Downloading the appliance command $version for Linux..."
  download_checked "$file"
  chmod 755 "$stage/$file"
  if [ "$("$stage/$file" --version 2>/dev/null </dev/null)" != "v$version" ]; then
    fail "The downloaded program does not run on this computer, so it was not installed. The processor or the Linux version may be too old. Use a newer computer or a newer Linux version. Nothing was changed."
  fi
  mv -f "$stage/$file" "$command_file" || cannot_write "$bin_dir"
  say "Installed the appliance command $version in $bin_dir."
}

in_path() {
  case ":$PATH:" in
    *":$bin_dir:"*) return 0 ;;
    *) return 1 ;;
  esac
}

find_shell_file() {
  case ${SHELL:-} in
    */zsh) shell_file="${ZDOTDIR:-$HOME}/.zshrc" ;;
    */fish) shell_file="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/appliance.fish" ;;
    */bash)
      if [ "$system" = linux ]; then
        shell_file="$HOME/.bashrc"
      else
        # A terminal on macOS starts a login shell, which reads the first of these.
        shell_file="$HOME/.bash_profile"
        for name in .bash_profile .bash_login .profile; do
          if [ -e "$HOME/$name" ]; then
            shell_file="$HOME/$name"
            break
          fi
        done
      fi
      ;;
    *) shell_file="$HOME/.profile" ;;
  esac
}

add_to_path() {
  if in_path; then return; fi
  folder=$bin_dir
  case $bin_dir in
    "$HOME"/*) folder="\$HOME${bin_dir#"$HOME"}" ;;
  esac
  find_shell_file
  case $shell_file in
    *.fish) path_line="set -gx PATH \"$folder\" \$PATH" ;;
    *) path_line="export PATH=\"$folder:\$PATH\"" ;;
  esac
  if [ -f "$shell_file" ] && grep -Fq "$path_line" "$shell_file"; then
    say "This line in $shell_file already adds the command to your PATH:"
  elif [ "${APPLIANCE_NO_PATH:-}" = 1 ]; then
    say "Add this line to $shell_file to use the command by its name:"
  elif mkdir -p "$(dirname "$shell_file")" 2>/dev/null &&
    printf '\n%s # added by the Appliance installer\n' "$path_line" 2>/dev/null >>"$shell_file"; then
    say "Added this line to $shell_file so your shell finds the command:"
  else
    say "$shell_file could not be changed. Add this line to it yourself:"
  fi
  say "  $path_line"
  say "The command works in every new terminal window. Run the line above to use it in this window."
}

show_next_steps() {
  say ""
  if [ "$system" = macos ]; then
    say "Next, open the Appliance app, or run this in your project folder:"
    say "  appliance init"
  else
    say "VMs do not run on Linux yet, so you cannot run apps on this computer."
    say "The command works with an Appliance server:"
    say "  appliance login          connect to a server that you have"
    say "  appliance cloud install  set up a new server in your AWS account"
    say "  appliance deploy         deploy the app in the current folder to the server"
  fi
  first=$(command -v appliance || true)
  if in_path && [ "$first" != "$command_file" ]; then
    say ""
    say "Another appliance command is first in your PATH: $first"
    say "Remove it, or start this one with $command_file"
  fi
}

main() {
  set -eu
  umask 022
  repo=https://github.com/lab255/appliance.sh
  stage=''
  app=''
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  check_system
  if [ "$(id -u)" -eq 0 ] && { [ "$system" = macos ] || [ -n "${SUDO_USER:-}" ]; }; then
    fail "Run this without sudo to install Appliance for your user. Nothing was changed."
  fi
  if [ ! -d "${HOME:-}" ]; then
    fail "Your home folder was not found. Set HOME and run this again. Nothing was changed."
  fi
  for tool in curl awk tar mktemp; do
    have "$tool" || fail "The program $tool is missing. Install it and run this again. Nothing was changed."
  done
  have sha256sum || have shasum || fail "The program sha256sum is missing. Install it and run this again. Nothing was changed."

  bin_dir=${APPLIANCE_BIN_DIR:-$HOME/.local/bin}
  bin_dir=${bin_dir%/}
  case $bin_dir in
    # These would change the meaning of the line in the shell file.
    *[\"\$\`\\:]*) fail "The path $bin_dir contains a character that cannot be used in PATH. Set APPLIANCE_BIN_DIR to another folder. Nothing was changed." ;;
    /*) ;;
    *) fail "APPLIANCE_BIN_DIR must be a full path that starts with /. Nothing was changed." ;;
  esac

  check_command_place
  find_version
  "install_$system"
  add_to_path
  show_next_steps
}

main "$@"
