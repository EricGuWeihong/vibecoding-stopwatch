# Windows Voice and Desktop Focus Design

## Goal

Enable the paired Watch on Windows to use the configured Bailian voice service and to open the exact selected Codex or Claude conversation, without changing the existing macOS or Wi-Fi behavior.

## Voice configuration

- Store the workspace id `<workspace-id>` in the existing version-2 `voice.json` format.
- Store only `DASHSCOPE_API_KEY` as the configured environment-variable source; never write or print the key.
- Start Bridge with the user-level environment value copied into its process environment.
- Validate configuration with `bridge:doctor` and a live Watch request after restart.

## Windows desktop focus

- Keep the existing validated `codex://threads/<id>` and `claude://resume?session=<id>` URL construction and identifier validation.
- Add a platform-aware deep-link opener. macOS continues to use `/usr/bin/open`; Windows invokes the registered URI handler through `rundll32.exe url.dll,FileProtocolHandler` without a shell. Direct `explorer.exe` invocation is not used because it returns exit code 1 on the target machine even when dispatching the URI.
- Enable the existing Codex and Claude deep-link adapters on Windows. Linux remains unsupported.
- For a valid Claude session link, open the exact conversation. The existing macOS application-focus fallback remains macOS-only; Windows reports a failed link honestly instead of using macOS Accessibility code.

## Error handling

- Unsupported platforms fail closed.
- Non-zero launcher exits and spawn errors are returned as focus failures.
- Session identifiers remain restricted to the existing allowlists before interpolation into a URI.
- Voice startup remains disabled if the environment variable is unavailable to the Bridge process.

## Verification

- Unit tests prove command selection for macOS and Windows and prove Windows default adapters cover Codex and Claude.
- Existing focus-router and deep-link tests remain green.
- The live Bridge must report Voice enabled and process a Watch snapshot.
- A Watch task tap must produce an accepted focus command and visibly activate the selected conversation.
