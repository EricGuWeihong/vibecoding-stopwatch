# M5StopWatch-UserDemo
M5Stack StopWatch user demo for hardware evaluation.

## Build

### Fetch Dependencies

```bash
python3 ./fetch_repos.py
```

Every dependency in `repos.json` is pinned to a full commit id and its Git tree
id; the script checks out that commit and verifies both. If Git smart-protocol
transfers are unreliable, fetch the same commits from GitHub's codeload archives
instead; each archive is rejected unless its content hashes to the pinned tree:

```bash
python3 ./fetch_repos_archives.py
```

When an archive must use an alternate transport, verify every file against a
recursive tree response fetched from GitHub's official API before installing:

```bash
python3 ./verify_github_archive.py source.tar.gz official-tree.json
```

### Tool Chains

[ESP-IDF v5.5.4](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32s3/index.html)

### Build

```bash
idf.py build
```

### Flash

Do not run `idf.py flash` on the VibeCoding working copy. It can write more
partitions than the reviewed application candidate. From the workspace root,
take a full-Flash backup with `firmware:backup`, run `firmware:review`, then use
the dry-run-first `firmware:flash` tool with `--expected-mac` set to the MAC the
backup reported. See [`../README.md`](../README.md) for first-time flashing.
The exact identity, SHA-256, app-only offset, esptool verification and boot-log
gates are documented in
[`docs/development/firmware-safety-gates.md`](../../docs/development/firmware-safety-gates.md).
