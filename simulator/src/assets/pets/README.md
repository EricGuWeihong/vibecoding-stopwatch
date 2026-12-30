# Pet GIFs

Byte-for-byte copies of the GIF streams embedded in the firmware, so the
simulator shows exactly what the Watch shows:

| File | Extracted from | Licence |
|---|---|---|
| `codex-redpanda.gif` | `firmware/vibecoding-stopwatch/main/assets/images/pet_codex_redpanda.c` | CC BY-NC 4.0 (see `LICENSE-ASSETS.md`) |
| `claude-buddy.gif` | `firmware/vibecoding-stopwatch/main/assets/images/pet_claude_buddy.c` | CC BY-NC 4.0 (see `LICENSE-ASSETS.md`) |
| `dsh-whale.gif` | `firmware/vibecoding-stopwatch/main/assets/images/pet_dsh_whale.c` | CC BY-NC-SA 4.0, attribution as in `LICENSE-ASSETS.md` section 2 |

Re-extract after the firmware pets change: take the bytes of the `*_map[]`
array in each `.c` file and write them out unchanged.
