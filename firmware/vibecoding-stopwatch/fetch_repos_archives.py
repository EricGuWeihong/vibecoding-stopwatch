"""Fetch locked GitHub sources through official codeload archives.

This is a reproducible alternative to fetch_repos.py for networks where long
Git smart-protocol transfers are unreliable. Every source is downloaded by the
immutable commit recorded in repos.json (the tag is informational only) and is
rejected unless the archive content hashes to the Git tree id pinned next to
that commit. Submodules are fetched the same way from archive_submodules.json
and must match the gitlink commits included in the parent tree.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path


SCRIPT_DIR = Path(__file__).resolve().parent
REF_MARKER = ".source-ref"
URL_MARKER = ".source-url"
TREE_MARKER = ".source-tree"
OBJECT_ID = re.compile(r"^[0-9a-f]{40}$")
# Opt-in only. Some corporate Windows networks block the certificate revocation
# service, which makes Schannel reject every HTTPS connection. Setting this to
# 1 disables only the online revocation lookup; certificate validation stays on.
NO_REVOKE_ENV = "VIBECODING_CURL_SSL_NO_REVOKE"


def github_slug(repo_url: str) -> str:
    prefix = "https://github.com/"
    if not repo_url.startswith(prefix):
        raise ValueError(f"Only official GitHub sources are supported: {repo_url}")
    slug = repo_url[len(prefix) :].rstrip("/")
    if slug.endswith(".git"):
        slug = slug[:-4]
    if slug.count("/") != 1:
        raise ValueError(f"Unexpected GitHub repository URL: {repo_url}")
    return slug


def require_object_id(value: object, what: str) -> str:
    if not isinstance(value, str) or not OBJECT_ID.match(value):
        raise RuntimeError(f"{what} must be a full 40-character lowercase Git object id")
    return value


def marker_matches(destination: Path, repo_url: str, commit: str, tree: str) -> bool:
    markers = {REF_MARKER: commit, URL_MARKER: repo_url, TREE_MARKER: tree}
    return all(
        (destination / name).is_file()
        and (destination / name).read_text(encoding="utf-8").strip() == value
        for name, value in markers.items()
    )


def _object_id(kind: str, data: bytes) -> bytes:
    return hashlib.sha1(f"{kind} {len(data)}\0".encode("ascii") + data).digest()


def _tree_id(node: dict) -> bytes:
    entries = []
    for name, value in node.items():
        if isinstance(value, dict):
            if not value:
                raise RuntimeError(f"Archive contains an unexpected empty directory: {name}")
            entries.append((name + "/", b"40000 " + name.encode("utf-8"), _tree_id(value)))
        else:
            mode, object_id = value
            entries.append((name, f"{mode} ".encode("ascii") + name.encode("utf-8"), object_id))
    entries.sort(key=lambda entry: entry[0].encode("utf-8"))
    body = b"".join(header + b"\0" + object_id for _, header, object_id in entries)
    return _object_id("tree", body)


def archive_tree_id(archive: tarfile.TarFile, root: str, gitlinks: dict) -> str:
    """Recompute the Git tree id of a `git archive` tarball.

    Modes come from the tar headers, so the result is the same on Windows,
    where extracted files lose their executable bit. Submodules appear in a
    Git archive as empty directories (or not at all) and are restored here as
    gitlinks to the commits locked in archive_submodules.json.
    """
    tree: dict = {}

    def directory(parts: list) -> dict:
        node = tree
        for part in parts:
            child = node.setdefault(part, {})
            if not isinstance(child, dict):
                raise RuntimeError(f"Archive path is both a file and a directory: {'/'.join(parts)}")
            node = child
        return node

    for member in archive.getmembers():
        if member.name == root:
            continue
        if not member.name.startswith(root + "/"):
            raise RuntimeError(f"Archive member outside the archive root: {member.name}")
        parts = member.name[len(root) + 1 :].rstrip("/").split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise RuntimeError(f"Unsafe archive member: {member.name}")
        if member.isdir():
            directory(parts)
            continue
        if member.isfile():
            extracted = archive.extractfile(member)
            data = extracted.read() if extracted else b""
            mode = "100755" if member.mode & 0o111 else "100644"
        elif member.issym():
            data = member.linkname.encode("utf-8")
            mode = "120000"
        else:
            raise RuntimeError(f"Unsupported archive member type: {member.name}")
        parent = directory(parts[:-1])
        if parts[-1] in parent:
            raise RuntimeError(f"Duplicate archive member: {member.name}")
        parent[parts[-1]] = (mode, _object_id("blob", data))

    for path, commit in gitlinks.items():
        parts = path.split("/")
        parent = directory(parts[:-1])
        existing = parent.get(parts[-1])
        if existing not in (None, {}):
            raise RuntimeError(f"Submodule path is not empty in the archive: {path}")
        parent[parts[-1]] = ("160000", bytes.fromhex(commit))

    return _tree_id(tree).hex()


def curl_command() -> list:
    command = ["curl"]
    if os.name == "nt" and os.environ.get(NO_REVOKE_ENV) == "1":
        print(f"{NO_REVOKE_ENV}=1: skipping only the TLS certificate revocation lookup")
        command.append("--ssl-no-revoke")
    return command


def download_archive(
    repo_url: str, commit: str, tree: str, destination: Path, gitlinks: dict
) -> None:
    if destination.exists():
        if marker_matches(destination, repo_url, commit, tree):
            print(f"Using cached {destination.name}@{commit}")
            return
        if destination.is_dir() and not any(destination.iterdir()):
            destination.rmdir()
        else:
            raise RuntimeError(
                f"Refusing to replace existing unverified source: {destination} "
                "(move it aside and fetch again)"
            )

    slug = github_slug(repo_url)
    archive_url = f"https://codeload.github.com/{slug}/tar.gz/{commit}"
    destination.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="m5-source-") as temp_name:
        temp_dir = Path(temp_name)
        archive_path = temp_dir / "source.tar.gz"
        subprocess.run(
            curl_command()
            + [
                "-L",
                "--fail",
                "--proto",
                "=https",
                "--retry",
                "3",
                "--retry-all-errors",
                "--connect-timeout",
                "10",
                "--max-time",
                "900",
                "-o",
                str(archive_path),
                archive_url,
            ],
            check=True,
        )

        with tarfile.open(archive_path, "r:gz") as archive:
            top_levels = {
                member.name.split("/", 1)[0]
                for member in archive.getmembers()
                if member.name
            }
            if len(top_levels) != 1:
                raise RuntimeError(f"Unexpected archive layout for {repo_url}@{commit}")
            root = top_levels.pop()
            archived_commit = archive.pax_headers.get("comment")
            if archived_commit is not None and archived_commit != commit:
                raise RuntimeError(
                    f"Archive for {repo_url} reports commit {archived_commit}, expected {commit}"
                )
            actual_tree = archive_tree_id(archive, root, gitlinks)
            if actual_tree != tree:
                raise RuntimeError(
                    f"Archive content for {repo_url}@{commit} hashes to tree {actual_tree}, "
                    f"expected {tree}"
                )
            archive.extractall(temp_dir, filter="data")

        extracted = temp_dir / root
        if not extracted.is_dir():
            raise RuntimeError(f"Archive root missing for {repo_url}@{commit}")
        os.replace(extracted, destination)

    (destination / REF_MARKER).write_text(f"{commit}\n", encoding="utf-8")
    (destination / URL_MARKER).write_text(f"{repo_url}\n", encoding="utf-8")
    (destination / TREE_MARKER).write_text(f"{tree}\n", encoding="utf-8")
    print(f"Fetched {destination.name}@{commit} (tree {tree} verified)")

# `git apply` resolves patch paths against the enclosing repository, not the
# directory passed to -C. An archive extracted under this workspace has no .git
# of its own, so git walks up to the workspace repository, finds components/ is
# ignored there, silently matches nothing and still exits 0 -- the patch is
# reported as applied while the file is untouched. fetch_repos.py never hit this
# because git clone leaves a .git in every component. `patch` operates on the
# directory it is given, so it is correct for both layouts.
#
# -F 0 disables fuzzy matching: these hunks contain repeated context (several
# identical `#define ..._HAS_I2C_BUS 0` lines) that otherwise lets a hunk bind
# to an unrelated offset, so both the forward and the reverse probe report
# success. -N is what keeps re-running this script idempotent: --batch answers
# "Reversed (or previously applied) patch detected!  Assume -R?" with yes, so
# without -N a forward apply over an already-patched tree silently reverses the
# patch and exits 0. With -N patch refuses instead, and the reverse probe below
# is what identifies the already-applied case.
def patch_executable() -> str:
    executable = shutil.which("patch")
    if executable:
        return executable
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            bundled_patch = Path(git).resolve().parent.parent / "usr" / "bin" / "patch.exe"
            if bundled_patch.is_file():
                return str(bundled_patch)
    raise RuntimeError("patch executable not found")


PATCH_BASE = [patch_executable(), "-p1", "-F", "0", "-N", "--batch"]


def _patch_applies(source_dir: Path, patch_path: Path, reverse: bool) -> bool:
    command = list(PATCH_BASE)
    if reverse:
        command.append("-R")
    command += ["-d", str(source_dir), "--dry-run", "-i", str(patch_path)]
    return subprocess.run(command, capture_output=True).returncode == 0


def apply_patch(source_dir: Path, patch_path: Path) -> None:
    if _patch_applies(source_dir, patch_path, reverse=False):
        subprocess.run(
            PATCH_BASE + ["-d", str(source_dir), "-i", str(patch_path)], check=True
        )
        if not _patch_applies(source_dir, patch_path, reverse=True):
            raise RuntimeError(f"Patch reported success but did not apply: {patch_path}")
        print(f"Applied {patch_path.name} to {source_dir.name}")
        return

    if _patch_applies(source_dir, patch_path, reverse=True):
        print(f"Patch already applied: {patch_path.name}")
        return
    raise RuntimeError(f"Patch does not apply cleanly: {patch_path}")


def main() -> None:
    repos = json.loads((SCRIPT_DIR / "repos.json").read_text(encoding="utf-8"))
    submodule_locks = json.loads(
        (SCRIPT_DIR / "archive_submodules.json").read_text(encoding="utf-8")
    )

    for repo in repos:
        repo_url = repo["url"]
        commit = require_object_id(repo.get("commit"), f"{repo_url} commit")
        tree = require_object_id(repo.get("tree"), f"{repo_url} tree")
        destination = SCRIPT_DIR / repo["path"]

        lock_key = f"{repo_url}#{commit}"
        locked_submodules = submodule_locks.get(lock_key, [])
        if repo.get("with_submodules") and not locked_submodules:
            raise RuntimeError(f"Missing archive submodule lock for {lock_key}")
        gitlinks = {
            submodule["path"]: require_object_id(
                submodule.get("ref"), f"{submodule['url']} ref"
            )
            for submodule in locked_submodules
        }
        download_archive(repo_url, commit, tree, destination, gitlinks)

        for submodule in locked_submodules:
            download_archive(
                submodule["url"],
                submodule["ref"],
                require_object_id(submodule.get("tree"), f"{submodule['url']} tree"),
                destination / submodule["path"],
                {},
            )

        patch = repo.get("patch")
        if patch:
            apply_patch(destination, SCRIPT_DIR / patch)


if __name__ == "__main__":
    main()