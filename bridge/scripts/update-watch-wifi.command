#!/bin/zsh
set -euo pipefail

update_script_dir=${0:A:h}
update_project_dir=${update_script_dir:h:h}
# find-node.sh honours VIBECODING_NODE, PATH and common install locations.
update_node_bin="$("$update_project_dir/tools/find-node.sh" 2>/dev/null || true)"

if [[ -z "$update_node_bin" ]]; then
  print -u2 "Node.js 24 or newer was not found."
  print -u2 "Install the VibeCoding Bridge prerequisites, then run this helper again."
  read -r "?Press Return to close..."
  exit 1
fi

cd "$update_project_dir"
print "VibeCoding — secure Wi-Fi update"
print "1. On the Watch, open VibeCoding → Settings → CONNECTION."
if [[ -n "${VIBECODING_WIFI_SSID:-}" ]]; then
  print "2. Network: ${VIBECODING_WIFI_SSID}"
  print "   Only the password will be requested; it stays hidden."
else
  print "2. Enter the Wi-Fi name below. The password prompt will stay hidden."
fi
print

update_args=(bridge/src/pairing/pair-cli.ts --update-wifi)
if [[ -n "${VIBECODING_WIFI_SSID:-}" ]]; then
  update_args+=(--wifi-ssid "$VIBECODING_WIFI_SSID")
fi

if "$update_node_bin" "${update_args[@]}"; then
  print
  print "Update complete. The Watch will reconnect automatically."
else
  update_exit_code=$?
  print -u2
  print -u2 "Update failed. Reopen the Watch maintenance window and try again."
  read -r "?Press Return to close..."
  exit "$update_exit_code"
fi

read -r "?Press Return to close..."
