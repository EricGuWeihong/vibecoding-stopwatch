"""Verify a source archive against an official GitHub recursive tree response."""

import argparse
import hashlib
import json
import os
import tarfile
import tempfile
from pathlib import Path


def git_blob_sha(data: bytes) -> str:
    header = f"blob {len(data)}\0".encode("ascii")
    return hashlib.sha1(header + data).hexdigest()


def file_bytes(path: Path) -> bytes:
    if path.is_symlink():
        return os.readlink(path).encode("utf-8")
    return path.read_bytes()


def verify(extracted_root: Path, tree_path: Path) -> tuple[int, str]:
    payload = json.loads(tree_path.read_text(encoding="utf-8"))
    if payload.get("truncated"):
        raise RuntimeError("GitHub tree response is truncated")

    expected = {
        entry["path"]: entry["sha"]
        for entry in payload["tree"]
        if entry["type"] == "blob"
    }
    submodules = [entry for entry in payload["tree"] if entry["type"] == "commit"]
    if submodules:
        paths = ", ".join(entry["path"] for entry in submodules)
        raise RuntimeError(f"Archive contains separately locked submodules: {paths}")

    actual = {
        path.relative_to(extracted_root).as_posix()
        for path in extracted_root.rglob("*")
        if path.is_file() or path.is_symlink()
    }
    expected_paths = set(expected)
    if actual != expected_paths:
        missing = sorted(expected_paths - actual)
        extra = sorted(actual - expected_paths)
        raise RuntimeError(f"Archive path mismatch; missing={missing[:10]}, extra={extra[:10]}")

    for relative, expected_sha in expected.items():
        actual_sha = git_blob_sha(file_bytes(extracted_root / relative))
        if actual_sha != expected_sha:
            raise RuntimeError(
                f"Blob mismatch for {relative}: expected {expected_sha}, got {actual_sha}"
            )
    return len(expected), payload["sha"]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("tree", type=Path)
    parser.add_argument("--install", type=Path)
    parser.add_argument("--source-url")
    parser.add_argument("--ref")
    args = parser.parse_args()

    if args.install and (not args.source_url or not args.ref):
        parser.error("--install requires --source-url and --ref")
    if args.install and args.install.exists():
        raise RuntimeError(f"Refusing to replace existing path: {args.install}")

    with tempfile.TemporaryDirectory(prefix="m5-verify-") as temp_name:
        temp_dir = Path(temp_name)
        with tarfile.open(args.archive, "r:gz") as archive:
            top_levels = {
                member.name.split("/", 1)[0]
                for member in archive.getmembers()
                if member.name
            }
            if len(top_levels) != 1:
                raise RuntimeError("Unexpected archive layout")
            archive.extractall(temp_dir, filter="data")
        extracted_root = temp_dir / top_levels.pop()
        blob_count, tree_sha = verify(extracted_root, args.tree)

        if args.install:
            args.install.parent.mkdir(parents=True, exist_ok=True)
            os.replace(extracted_root, args.install)
            (args.install / ".source-ref").write_text(f"{args.ref}\n", encoding="utf-8")
            (args.install / ".source-url").write_text(
                f"{args.source_url}\n", encoding="utf-8"
            )

    print(f"Verified {blob_count} blobs against official tree {tree_sha}")


if __name__ == "__main__":
    main()
