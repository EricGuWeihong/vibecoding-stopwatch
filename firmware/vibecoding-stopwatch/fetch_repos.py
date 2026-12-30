"""Clone the git dependencies in repos.json at their pinned commits.

Each entry is checked out by its full commit id, so the content is fixed by
Git's own hashing; the tag is only cross-checked. Submodules follow the gitlink
commits recorded in the pinned superproject tree.
"""

import json
import os
import re
import subprocess

OBJECT_ID = re.compile(r"^[0-9a-f]{40}$")


def git_output(path, *args):
    return subprocess.run(
        ["git", "-C", path, *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def clone_or_update_repo(repo_url, path, tag, commit, tree, with_submodules=False, patch_path=None):
    if not OBJECT_ID.match(commit or "") or not OBJECT_ID.match(tree or ""):
        raise RuntimeError(f"{repo_url}: repos.json must pin a full commit and tree id")

    if not os.path.exists(path):
        subprocess.run(["git", "clone", "--no-checkout", repo_url, path], check=True)
    else:
        subprocess.run(["git", "-C", path, "fetch", "--tags"], check=True)

    subprocess.run(["git", "-C", path, "checkout", "--detach", commit], check=True)
    if git_output(path, "rev-parse", "HEAD") != commit:
        raise RuntimeError(f"{repo_url}: HEAD is not the pinned commit {commit}")
    if git_output(path, "rev-parse", "HEAD^{tree}") != tree:
        raise RuntimeError(f"{repo_url}: commit {commit} does not have the pinned tree {tree}")
    if tag:
        tagged = git_output(path, "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
        if tagged != commit:
            raise RuntimeError(
                f"{repo_url}: tag {tag} now points to {tagged}, not the pinned {commit}; "
                "review the upstream change before updating repos.json"
            )

    if with_submodules:
        subprocess.run(
            ["git", "-C", path, "submodule", "update", "--init", "--recursive"],
            check=True,
        )

    if patch_path:
        # Refuse to continue on a patch that neither applies nor is already
        # applied: silently skipping it would build unpatched sources.
        if subprocess.run(["git", "-C", path, "apply", "--check", patch_path]).returncode == 0:
            subprocess.run(["git", "-C", path, "apply", patch_path], check=True)
            print(f"Applied patch {patch_path} to {path}")
        elif subprocess.run(
            ["git", "-C", path, "apply", "--reverse", "--check", patch_path]
        ).returncode == 0:
            print(f"Patch {patch_path} already applied to {path}")
        else:
            raise RuntimeError(f"Patch {patch_path} does not apply cleanly to {path}")


def fetch_dependencies():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    config_path = os.path.join(script_dir, "repos.json")

    with open(config_path, encoding="utf-8") as f:
        repos = json.load(f)

    for repo in repos:
        repo_path = os.path.join(script_dir, repo["path"])
        patch = repo.get("patch")
        if patch and not os.path.isabs(patch):
            patch = os.path.join(script_dir, patch)
        clone_or_update_repo(
            repo["url"],
            repo_path,
            repo.get("tag"),
            repo.get("commit"),
            repo.get("tree"),
            repo.get("with_submodules", False),
            patch,
        )


if __name__ == "__main__":
    fetch_dependencies()
