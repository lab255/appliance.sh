#!/bin/sh
# Installs or updates Appliance: https://github.com/lab255/appliance.sh
#
#   curl -fsSL https://appliance.sh/install | sh
#
# macOS 13 or later: the desktop app, and an `appliance` command that belongs to it.
# Linux with glibc: the `appliance` command only.
#
# It changes only these places, needs no sudo, and sends no data:
#   macOS  /Applications/Appliance.app, or ~/Applications/Appliance.app
#   Linux  ~/.local/bin/.appliance.sha256, which says what it put there
#   both   ~/.local/bin/appliance, and one line in a shell file for the PATH
#
# Settings, for example `curl ... | APPLIANCE_VERSION=1.70.0 sh`:
#   APPLIANCE_VERSION   install this version instead of the latest one
#   APPLIANCE_APP_DIR   the folder for Appliance.app (macOS)
#   APPLIANCE_BIN_DIR   the folder for the `appliance` command
#   APPLIANCE_NO_PATH   set to 1 to leave the shell files alone
#
# Everything comes from the release on GitHub. Each release has a signed list of its
# files, and this script has the public key for it. Only a file that is in the list
# is installed. The macOS app also needs the signature of Lab255 and the check by
# Apple. This finds files that somebody changed in the release. It does not protect
# against somebody who can change the website that you got this script from, who has
# the signing key, or who can run the release process of the repository or change
# code that runs in it, such as the packages that a build uses. Somebody
# who can choose which release GitHub shows as the latest one can offer an older
# signed version, but not one below `minimum`.
#
# Everything is in functions, and the last line starts them: a script that was
# only partly downloaded does nothing.

# One key per line. The npm package and install.ps1 have the same ones.
public_keys='PLACEHOLDER-THE-OWNER-HAS-NOT-MADE-A-KEY-YET'

# Older versions are refused. See docs/release.md for when to raise it.
minimum=1.69.2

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
      fail "This script is for macOS and Linux. On Windows, open PowerShell and run this command: irm https://appliance.sh/install.ps1 | iex"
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
# not get to its place, and removes the temporary files.
cleanup() {
  exit_code=$?
  trap - EXIT
  trap '' HUP INT TERM
  if [ -n "$new_link" ]; then rm -f "$new_link" 2>/dev/null; fi
  if [ -n "$stage" ]; then
    if [ -z "$app_installed" ] && [ -e "$stage/old/Appliance.app" ]; then
      # Not into something that is there by now.
      if [ ! -e "$app" ] && [ ! -L "$app" ] && mv "$stage/old/Appliance.app" "$app" 2>/dev/null; then
        warn "Your previous app is back in its place."
      else
        warn "Your previous app could not be put back. It is here: $stage/old/Appliance.app"
        warn "Move it to $app_dir before you run this again."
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

# Makes a temporary folder next to the place of the new files, so that moving them
# there is one step. It always has the same name, and only one script can make it:
# so two of them never change the same place at the same time.
make_stage() {
  mkdir -p "$1" 2>/dev/null || cannot_write "$1"
  if ! mkdir -m 700 "$1/.appliance-install" 2>/dev/null; then
    if [ ! -e "$1/.appliance-install" ]; then cannot_write "$1"; fi
    left_over "$1/.appliance-install"
  fi
  stage="$1/.appliance-install"
}

# A path as it has to be written in a command.
quoted() { printf "'%s'" "$(printf '%s\n' "$1" | sed "s/'/'\\\\''/g")"; }

# Stops because this folder is there. The only copy of the previous app can be in it.
left_over() {
  reason="Another installation is running, or an earlier one was cut off."
  kept="$1/old/Appliance.app"
  if [ ! -e "$kept" ] && [ ! -L "$kept" ]; then
    fail "$reason If none is running, look into this folder, move what you need to another place, delete the folder, and run this again: $1. Nothing was changed."
  elif [ ! -e "$app" ] && [ ! -L "$app" ]; then
    warn "Error: $reason Do not delete $1: your previous app is in it."
    warn "If no installation is running, put the app back with this command:"
    warn "  mv $(quoted "$kept") $(quoted "$app")"
    warn "Check that $app works. Only then delete the folder and run this again. Nothing was changed."
    exit 1
  fi
  fail "$reason Your previous app is still here: $kept. If no installation is running, check that $app works. Only then delete the folder $1 and run this again. Nothing was changed."
}

# get <url> <curl options>: only over HTTPS, also after a redirect. -q, which has
# to come first, ignores the settings in ~/.curlrc. Without --retry: with it, the
# curl of some macOS versions reports success for a download that failed.
get() {
  url=$1
  shift
  curl -q -fL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 20 \
    --speed-limit 1 --speed-time 60 "$@" "$url" </dev/null
}

# download <file name in the release> <file> <largest size> <curl option for the progress>
download() {
  # Some versions of curl make no file for an empty answer.
  : >"$2" || cannot_write "$stage"
  result=0
  answer=$(get "$files/$1" "$4" --max-filesize "$3" -w '%{http_code}' -o "$2") || result=$?
  # The answer of GitHub comes first: for a file that is missing, some versions of
  # curl report that the connection was lost.
  case $answer in
    404) ;;
    4* | 5*) fail "GitHub returned error $answer. Try again later. Nothing was changed." ;;
    *)
      case $result in
        # Some versions of curl only check the size when GitHub says it before.
        0) if [ "$answer" = 200 ] && [ "$(size "$2")" -le "$3" ]; then return; fi ;;
        23) cannot_write "$stage" ;;
        18 | 56) fail "The download was interrupted. Try again. Nothing was changed." ;;
        63) ;;
        *) no_connection "$result" ;;
      esac
      fail "The file $1 is larger than it should be, so it was not installed. Try again later. Nothing was changed."
      ;;
  esac
  if [ -n "${APPLIANCE_VERSION:-}" ]; then
    fail "Version $version does not have the file $1. Choose another version at $repo/releases. Nothing was changed."
  fi
  fail "Version $version is still being published. Try again in an hour. Nothing was changed."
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
  case $version in
    # Also a line break, because grep checks each line on its own.
    *[!0-9A-Za-z.+-]*) version='' ;;
  esac
  if ! printf '%s\n' "$version" | grep -Ex '[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?' >/dev/null; then
    if [ -n "${APPLIANCE_VERSION:-}" ]; then
      fail "APPLIANCE_VERSION must be a version like 1.70.0, not \"$APPLIANCE_VERSION\". Nothing was changed."
    fi
    fail "The latest version could not be found. Try again later. Nothing was changed."
  fi
  if ! version_is_allowed; then
    if [ -n "${APPLIANCE_VERSION:-}" ]; then
      fail "This script installs version $minimum and later, not $version. Get older versions at $repo/releases. Nothing was changed."
    fi
    fail "GitHub shows $version as the latest version, but this script needs $minimum or later. Try again later. Nothing was changed."
  fi
  files="$repo/releases/download/v$version"
}

# Compares the three numbers. 1.70.0-beta.1 comes before 1.70.0. Without a clear
# answer of awk, the version is not allowed.
version_is_allowed() {
  [ "$(awk -v version="$version" -v minimum="$minimum" 'BEGIN {
    split(version, a, /[.+-]/)
    split(minimum, b, /[.]/)
    for (i = 1; i <= 3; i++) if (a[i] + 0 != b[i] + 0) {
      print (a[i] + 0 > b[i] + 0) ? "allowed" : "too old"
      exit
    }
    print (version ~ /^[0-9.]+-/) ? "too old" : "allowed"
  }')" = allowed ]
}

# Without the spaces that macOS puts before the number.
size() { echo $(($(wc -c <"$1"))); }

sha256() {
  if have sha256sum; then
    sha256sum <"$1"
  else
    shasum -a 256 <"$1"
  fi | cut -d ' ' -f 1
}

# find_file <list, cli or desktop> <file name in the release>
# Sets the checksum and the size that the signed list of the release has for a file.
find_file() {
  list="$stage/list"
  download "appliance-install-$1.txt" "$list" 65536 -s
  download "appliance-install-$1.txt.sig" "$list.sig" 72 -s
  if ! list_is_signed; then
    fail "The list of files of version $version does not have a valid signature, so nothing was installed. Try again later. Nothing was changed."
  fi
  # Nothing in the list is read before this point.
  entry=$(read_list "$1" "$2") || entry=''
  if [ -z "$entry" ]; then
    fail "The signed list of files is not valid for $2 in version $version, so nothing was installed. Try again later. Nothing was changed."
  fi
  checksum=${entry% *}
  file_size=${entry#* }
}

list_is_signed() {
  for key in $public_keys; do
    {
      echo '-----BEGIN PUBLIC KEY-----'
      printf '%s\n' "$key" | fold -w 64
      echo '-----END PUBLIC KEY-----'
    } >"$stage/key.pem" || cannot_write "$stage"
    if openssl dgst -sha256 -verify "$stage/key.pem" -signature "$list.sig" "$list" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# read_list <list> <file name>: shows the checksum and the size, or nothing when a
# single byte in the list is not as expected.
read_list() {
  # Only printable ASCII and line feeds, with one at the end.
  LC_ALL=C tr -cd '\n -~' <"$list" >"$list.text" || return 1
  if [ "$(size "$list.text")" -ne "$(size "$list")" ] ||
    [ "$(tail -c 1 "$list" | wc -l)" -ne 1 ]; then return 1; fi
  # 1 means that every line is one of these. 2 means that grep did not work.
  result=0
  LC_ALL=C grep -Evx 'appliance-install-v1|part [a-z]+|version [0-9A-Za-z.+-]+|file [0-9a-f]{64} [0-9]{1,12} [A-Za-z0-9._-]+' "$list" >/dev/null || result=$?
  if [ "$result" -ne 1 ]; then return 1; fi
  awk -v part="part $1" -v version="version $version" -v name="$2" '
    NR == 1 { if ($0 != "appliance-install-v1") bad = 1; next }
    NR == 2 { if ($0 != part) bad = 1; next }
    NR == 3 { if ($0 != version) bad = 1; next }
    { if ($1 != "file" || seen[$4]++) bad = 1 }
    $4 == name { entry = $2 " " $3 }
    END { if (!bad) print entry }
  ' "$list"
}

# download_checked <file name in the release>, after find_file
download_checked() {
  if [ -t 2 ]; then progress=--progress-bar; else progress=-s; fi
  download "$1" "$stage/$1" "$file_size" "$progress"
  if [ "$(size "$stage/$1")" -ne "$file_size" ] || [ "$(sha256 "$stage/$1")" != "$checksum" ]; then
    fail "The downloaded file $1 is not the one in the signed list, so it was not installed. Try again. Nothing was changed."
  fi
}

# Whether there is no command yet, or the one from an earlier run of this script.
command_place_is_ours() {
  if [ -L "$command_file" ]; then
    if [ "$system" != macos ]; then return 1; fi
    case $(readlink "$command_file") in
      */Appliance.app/Contents/MacOS/appliance) return 0 ;;
      *) return 1 ;;
    esac
  elif [ ! -e "$command_file" ]; then
    return 0
  elif [ "$system" = macos ] || [ ! -f "$command_file" ] || [ ! -f "$receipt" ]; then
    return 1
  fi
  grep -Fx "$(sha256 "$command_file")  appliance" "$receipt" >/dev/null
}

# Whether there is no receipt yet, or one that this script wrote.
receipt_place_is_ours() {
  if [ -L "$receipt" ]; then return 1; fi
  if [ ! -e "$receipt" ]; then return 0; fi
  if [ ! -f "$receipt" ]; then return 1; fi
  # The label, and then one or two checksums.
  [ "$(LC_ALL=C awk -v label="$receipt_label" '
    NR == 1 { if ($0 != label) bad = 1; next }
    NR > 3 || length($0) != 75 || substr($0, 65) != "  appliance" || substr($0, 1, 64) ~ /[^0-9a-f]/ { bad = 1 }
    END { print (bad || NR < 2) ? "not ours" : "ours" }
  ' "$receipt" 2>/dev/null)" = ours ]
}

# Runs before anything is downloaded, and again before the command is replaced.
check_command_place() {
  if [ "$system" = linux ] && ! receipt_place_is_ours; then
    fail "$receipt already exists, and it is not from this installer. Move it to another place, or set APPLIANCE_BIN_DIR to another folder. Nothing was changed."
  fi
  if command_place_is_ours; then return; fi
  fail "$command_file already exists. It is not from this installer, or it was changed. Remove it, or set APPLIANCE_BIN_DIR to another folder. Nothing was changed."
}

app_is_open() {
  # The folder without links in its path, as the system shows it.
  real=$(cd "$app_dir" 2>/dev/null && pwd -P) || return 1
  programs=$(ps -axo comm=) ||
    fail "The program ps does not work here, so this script cannot see whether Appliance is open. Run it in another terminal. Nothing was changed."
  printf '%s\n' "$programs" | grep -Fx "$real/Appliance.app/Contents/MacOS/appliance-desktop" >/dev/null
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

# app_info <app> <name>
app_info() {
  /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist" 2>/dev/null
}

app_version() { app_info "$1" CFBundleShortVersionString; }

# The app is complete, signed by Lab255 with a Developer ID, and checked by Apple.
app_is_genuine() {
  signer='identifier "sh.appliance.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = CPSYSMAZTA'
  codesign --verify --deep --strict -R "=$signer and notarized" "$1" >/dev/null 2>&1
}

# Also when an installation was cut off while the app was not in its place.
has_app() { [ -e "$1/Appliance.app" ] || [ -e "$1/.appliance-install/old/Appliance.app" ]; }

find_app_folder() {
  if [ -n "${APPLIANCE_APP_DIR:-}" ]; then
    app_dir=${APPLIANCE_APP_DIR%/}
  elif has_app /Applications; then
    app_dir=/Applications
  elif has_app "$HOME/Applications" || [ ! -w /Applications ]; then
    app_dir="$HOME/Applications"
  else
    app_dir=/Applications
  fi
  case $app_dir in
    /*) ;;
    *) fail "APPLIANCE_APP_DIR must be a full path that starts with /. Nothing was changed." ;;
  esac
  app="$app_dir/Appliance.app"
  check_app_place
}

# Stops when something else has the place of the app. Runs before anything is
# downloaded, and again before the app is replaced.
check_app_place() {
  if [ -L "$app" ]; then
    fail "$app is a link. Remove it, or set APPLIANCE_APP_DIR to another folder. Nothing was changed."
  fi
  if [ ! -e "$app" ]; then return; fi
  if [ "$(app_info "$app" CFBundleIdentifier)" != sh.appliance.desktop ]; then
    fail "$app already exists, and it is not the Appliance app of Lab255. Move it to another place, or set APPLIANCE_APP_DIR to another folder. Nothing was changed."
  fi
  if [ ! -w "$app_dir" ] || [ ! -w "$app" ]; then
    fail "You do not have access to change $app. Ask the person who installed it to update it. Nothing was changed."
  fi
}

download_app() {
  file="Appliance_$arch.app.tar.gz"
  say "Downloading Appliance $version for macOS..."
  find_file desktop "$file"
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
  make_stage "$app_dir"
  if [ "$(app_version "$app")" = "$version" ] && app_is_genuine "$app"; then
    say "Appliance $version is already installed in $app_dir."
  else
    wait_until_app_is_closed
    download_app
    wait_until_app_is_closed
    check_app_place
    if [ -e "$app" ] && ! mv "$app" "$stage/old/Appliance.app"; then
      fail "macOS did not let this terminal replace the app. Allow it in System Settings > Privacy & Security > App Management, then run this again. Nothing was changed."
    fi
    # If this fails, cleanup puts the old app back.
    if [ -e "$app" ] || ! mv "$stage/new/Appliance.app" "$app"; then
      fail "The new app could not be moved to $app_dir. The disk may be full, or another program changed the folder."
    fi
    app_installed=1
    say "Installed Appliance $version in $app_dir."
  fi
  install_link || fail "The app is installed, but the appliance command could not be added to $bin_dir."
}

install_link() {
  # Again, because the download took some time.
  if ! mkdir -p "$bin_dir" || ! command_place_is_ours; then return 1; fi
  new_link="$bin_dir/.appliance-link.$$"
  ln -s "$app/Contents/MacOS/appliance" "$new_link" && mv -f "$new_link" "$command_file"
}

install_linux() {
  make_stage "$bin_dir"
  file="appliance-$arch-unknown-linux-gnu"
  find_file cli "$file"
  if [ -f "$command_file" ] && [ "$(sha256 "$command_file")" = "$checksum" ]; then
    chmod 755 "$command_file" || cannot_write "$command_file"
    say "The appliance command $version is already installed in $bin_dir."
    return
  fi
  say "Downloading the appliance command $version for Linux..."
  download_checked "$file"
  chmod 755 "$stage/$file"
  if [ "$("$stage/$file" --version 2>/dev/null </dev/null)" != "v$version" ]; then
    fail "The downloaded program does not run on this computer, so it was not installed. The processor or the Linux version may be too old. Use a newer computer or a newer Linux version. Nothing was changed."
  fi
  check_command_place
  # The next run knows by this that the program is from here. It names the old one,
  # too, in case this script stops before the program is replaced.
  old=''
  if [ -f "$command_file" ]; then old=$(sha256 "$command_file"); fi
  if ! { echo "$receipt_label" && printf '%s  appliance\n' "$checksum" ${old:+"$old"}; } >"$stage/receipt" ||
    ! mv -f "$stage/receipt" "$receipt"; then
    cannot_write "$bin_dir"
  fi
  if ! mv -f "$stage/$file" "$command_file"; then
    fail "The new command could not be moved to $command_file. The disk may be full, or you may not have access. Run this again."
  fi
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
  path_added=1
  if [ -f "$shell_file" ] && grep -Fq "$path_line" "$shell_file"; then
    say "This line in $shell_file already adds the command to your PATH:"
  elif [ "${APPLIANCE_NO_PATH:-}" = 1 ]; then
    path_added=''
    say "Add this line to $shell_file to use the command by its name:"
  elif mkdir -p "$(dirname "$shell_file")" 2>/dev/null &&
    printf '\n%s # added by the Appliance installer\n' "$path_line" 2>/dev/null >>"$shell_file"; then
    say "Added this line to $shell_file so your shell finds the command:"
  else
    path_added=''
    say "$shell_file could not be changed. Add this line to it yourself:"
  fi
  say "  $path_line"
  if [ -n "$path_added" ]; then
    say "The command works in every new terminal window. Run the line above to use it in this window."
  fi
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
  app_installed=''
  new_link=''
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
  for tool in curl awk tar openssl; do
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

  command_file="$bin_dir/appliance"
  receipt="$bin_dir/.appliance.sha256"
  receipt_label=appliance-install-receipt-v1
  check_command_place
  find_version
  "install_$system"
  add_to_path
  show_next_steps
}

main "$@"
