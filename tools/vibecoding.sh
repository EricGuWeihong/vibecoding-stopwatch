#!/bin/sh
# Runs a project entrypoint with a located Node, so no global npm is needed.
#
#   tools/vibecoding.sh doctor
#   tools/vibecoding.sh firmware:review
#   tools/vibecoding.sh bridge/src/asr/voice-smoke.ts --audio test.wav
#
# Any name defined in package.json "scripts" works, so this cannot drift out of
# sync when a script is added. A path is accepted as-is.
set -eu

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE=$("$PROJECT_DIR/tools/find-node.sh")

# Networks that require an HTTP proxy: Node's fetch() does not read
# HTTP(S)_PROXY by default, so outbound calls (for example the Claude usage
# request) would bypass the proxy and fail. NODE_USE_ENV_PROXY is read at process
# start, so it has to be set here rather than from the Bridge's own code. It is a
# no-op when no proxy variable is set, so enabling it unconditionally is safe.
export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"

# ...and supply the proxy itself when the environment has none. NODE_USE_ENV_PROXY
# only tells Node to read HTTP(S)_PROXY; with no such variable the request still
# goes out direct, even on a machine whose system settings define a proxy.
#
# macOS configures a proxy system-wide; `scutil --proxy` reports the effective
# settings without needing the network service name. An explicit variable always
# wins, and a machine with no system proxy configured gets nothing set.
if [ -z "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}" ] &&
   command -v scutil >/dev/null 2>&1; then
  system_proxy=$(scutil --proxy 2>/dev/null | awk '
    /HTTPSEnable/ { enabled = $3 }
    /HTTPSProxy/  { host = $3 }
    /HTTPSPort/   { port = $3 }
    END { if (enabled == 1 && host != "" && port != "") printf "http://%s:%s", host, port }
  ')
  if [ -n "$system_proxy" ]; then
    export HTTPS_PROXY="$system_proxy" HTTP_PROXY="$system_proxy"
    # Loopback must stay direct: the Bridge talks to its own listeners and to the
    # Claude permission hook on 127.0.0.1.
    export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1,.local}"
  fi
fi
[ $# -ge 1 ] || { echo "Usage: tools/vibecoding.sh <script-name|path> [args...]" >&2; exit 2; }
entrypoint=$1
shift

case "$entrypoint" in
  doctor)              name=bridge:doctor ;;
  start)               name=bridge:start ;;
  claude-usage)        name=smoke:claude-usage ;;
  claude-usage-config) name=bridge:claude-usage-config ;;
  codex-usage)         name=smoke:codex-usage ;;
  voice-smoke)         name=bridge:voice-smoke ;;
  test)                exec "$NODE" --test "$PROJECT_DIR"/bridge/test/*.test.ts ;;
  *)                   name=$entrypoint ;;
esac

if [ -f "$PROJECT_DIR/$name" ]; then
  exec "$NODE" "$PROJECT_DIR/$name" "$@"
fi

# Resolve through package.json rather than a second hand-maintained list.
script=$("$NODE" -e '
  const scripts = require(process.argv[1] + "/package.json").scripts ?? {};
  const command = scripts[process.argv[2]];
  if (!command) { console.error("Unknown entrypoint: " + process.argv[2]); process.exit(3); }
  const match = /^node\s+(\S+)/.exec(command);
  if (!match) { console.error("Entrypoint is not a plain node script: " + command); process.exit(4); }
  process.stdout.write(match[1]);
' "$PROJECT_DIR" "$name")

exec "$NODE" "$PROJECT_DIR/$script" "$@"
