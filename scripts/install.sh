#!/bin/sh
# Installs the macaron command from its latest release on GitHub, for this user only.
#
#   MACARON_VERSION      a version, such as 0.2.0, instead of the latest
#   MACARON_INSTALL_DIR  where to put it, instead of ~/.local/bin
#   MACARON_DOWNLOAD_URL a directory with the files of a release, instead of GitHub
set -eu

fail() {
  echo "Error: $1" >&2
  exit 1
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl --fail --silent --show-error --location --proto-redir '=https' --output "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget --quiet --output-document="$2" "$1"
  else
    fail "curl or wget is needed."
  fi
}

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1"
  else
    fail "sha256sum or shasum is needed to verify the download."
  fi | cut -d ' ' -f 1
}

platform() {
  architecture=$(uname -m)
  case $(uname -s) in
    Darwin)
      system=macos
      # A shell for Intel processors on Apple silicon.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then architecture=arm64; fi
      ;;
    Linux)
      system=linux
      # Node.js, which it contains, is built for glibc.
      if ls /lib/ld-musl-* >/dev/null 2>&1; then
        fail "Alpine and other systems with musl are not supported."
      fi
      ;;
    *) fail "There is no build for $(uname -s). On Windows, download macaron-windows-x64.zip from the releases page." ;;
  esac
  case $architecture in
    x86_64 | amd64) architecture=x64 ;;
    arm64 | aarch64) architecture=arm64 ;;
    *) fail "There is no build for $architecture processors." ;;
  esac
  if [ "$system-$architecture" = linux-arm64 ]; then
    fail "There is no build for Linux on ARM, as there is no Android SDK for it either."
  fi
  echo "$system-$architecture"
}

# In a function, so that nothing runs if the download of this script is cut short.
main() {
  releases=https://github.com/sugarcoat-sh/Macaron/releases
  if [ -n "${MACARON_DOWNLOAD_URL:-}" ]; then
    url=$MACARON_DOWNLOAD_URL
  elif [ -n "${MACARON_VERSION:-}" ]; then
    url=$releases/download/v${MACARON_VERSION#v}
  else
    url=$releases/latest/download
  fi
  target=${MACARON_INSTALL_DIR:-$HOME/.local/bin}
  platform=$(platform)
  archive=macaron-$platform.tar.gz

  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' EXIT
  trap 'exit 1' INT TERM
  echo "Downloading macaron for $platform"
  download "$url/$archive" "$temporary/$archive" || fail "Could not download $url/$archive"
  download "$url/SHA256SUMS" "$temporary/SHA256SUMS" || fail "Could not download $url/SHA256SUMS"
  expected=$(awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' "$temporary/SHA256SUMS")
  [ -n "$expected" ] || fail "SHA256SUMS does not list $archive. Nothing was installed."
  if [ "$(checksum "$temporary/$archive")" != "$expected" ]; then
    fail "The checksum of $archive does not match. Nothing was installed."
  fi

  tar -xzf "$temporary/$archive" -C "$temporary" macaron
  "$temporary/macaron" --version >/dev/null || fail "macaron does not run on this system. Nothing was installed."
  mkdir -p "$target"
  # Moved into place, so that one that is running is not changed.
  cp "$temporary/macaron" "$target/.macaron.new"
  chmod 755 "$target/.macaron.new"
  mv -f "$target/.macaron.new" "$target/macaron"
  echo "Installed macaron $("$target/macaron" --version) in $target"

  case ":$PATH:" in
    *":$target:"*) ;;
    *) printf '\nAdd it to your PATH, in the startup file of your shell:\n  export PATH="%s:$PATH"\n' "$target" ;;
  esac
  printf '\nNext:\n  macaron setup                 # what Android development needs\n  macaron completion install    # Tab completes commands, devices and apps\n'
}

main
