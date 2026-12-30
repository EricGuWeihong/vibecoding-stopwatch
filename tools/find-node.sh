#!/bin/sh
# Locates a Node.js >= 22 without requiring a global install.
#
# This project has repeatedly hit "npm: command not found" on machines where
# Node is installed only through a version manager. This resolver is read-only:
# it never installs, never modifies PATH permanently and never writes to the
# user's shell profile.
#
# Finding a Node means running it to ask its version, so only locations that
# are meant to hold a Node are considered: an explicit VIBECODING_NODE, PATH,
# the standard install prefixes, and the per-user version managers. Application
# bundles are deliberately not searched - a file named "node" inside some
# unrelated application is not something to execute on sight. To use a Node
# that lives elsewhere, set VIBECODING_NODE to its full path.
set -eu

# Prints "major minor patch" for a usable Node, and fails otherwise.
node_version() {
  [ -n "$1" ] && [ -f "$1" ] && [ -x "$1" ] || return 1
  version=$("$1" -p 'process.versions.node' 2>/dev/null) || return 1
  case "$version" in
    *[!0-9.]*|"") return 1 ;;
  esac
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  patch=${rest#*.}
  case "$major$minor$patch" in
    *[!0-9]*|"") return 1 ;;
  esac
  [ "$major" -ge 22 ] || return 1
  printf '%s %s %s\n' "$major" "$minor" "$patch"
}

# Fixed locations, in order of preference. Each is quoted as one word, so a
# path containing spaces stays one candidate.
on_path=$(command -v node 2>/dev/null || true)
for candidate in \
  "${VIBECODING_NODE:-}" \
  "$on_path" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  /usr/bin/node
do
  if node_version "$candidate" >/dev/null; then printf '%s\n' "$candidate"; exit 0; fi
done

# Version managers: several versions may be installed, so take the newest.
# The globs are expanded by the shell into separate words; nothing is passed
# through `ls` or re-split, so a home directory with spaces in it works.
best=""
best_key=0
consider() {
  [ -e "$1" ] || return 0
  found=$(node_version "$1") || return 0
  # shellcheck disable=SC2086
  set -- "$1" $found
  key=$(( $2 * 1000000 + $3 * 1000 + $4 ))
  if [ "$key" -gt "$best_key" ]; then best=$1; best_key=$key; fi
}

for candidate in \
  "$HOME"/.nvm/versions/node/*/bin/node \
  "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
  "$HOME"/.volta/tools/image/node/*/bin/node
do
  consider "$candidate"
done

if [ -n "$best" ]; then printf '%s\n' "$best"; exit 0; fi

echo "No Node.js >= 22 found. Set VIBECODING_NODE=/path/to/node and retry." >&2
exit 1
