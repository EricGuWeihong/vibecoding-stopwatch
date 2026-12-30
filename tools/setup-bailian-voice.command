#!/bin/zsh

project_directory="${0:A:h:h}"

cd "$project_directory" || exit 1
# find-node.sh honours VIBECODING_NODE, PATH and common install locations.
node_runtime="$(tools/find-node.sh)" || { echo "Press Return to close this window."; read -r; exit 1; }
"$node_runtime" bridge/src/asr/voice-config-cli.ts
setup_exit_code=$?

if [[ $setup_exit_code -eq 0 ]]; then
  echo
  echo "Bailian Voice configuration saved. Return to Codex and reply: 完成"
else
  echo
  echo "Bailian Voice configuration was not saved (exit $setup_exit_code)."
fi

echo "Press Return to close this window."
read -r
exit $setup_exit_code
