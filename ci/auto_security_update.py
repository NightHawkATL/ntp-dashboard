#!/usr/bin/env python3
"""Automated GA-only security & dependency chore updater for ntp-dashboard.

Checks Docker Hub (Python Alpine GA tags), Alpine APKINDEX, and PyPI for
generally available (GA) updates—strictly rejecting alpha, beta, and RC builds.
Posts start and completion/failure notifications to the Gitea remediation issue,
and opens a `chore(security): ...` PR targeting `pre-update-release` when updates
are available and unit tests pass. Does NOT auto-tag or create GitHub releases.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import subprocess
import sys
import tarfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import requests

REQUEST_TIMEOUT = (5, 30)
GA_PEP440_RE = re.compile(r"^\d+(?:\.\d+)+$")
DOCKER_PYTHON_TAG_RE = re.compile(r"^(\d+\.\d+)\.(\d+)-alpine(\d+\.\d+)$")
DOCKERFILE_FROM_RE = re.compile(r"^FROM\s+python:(\d+\.\d+\.\d+-alpine\d+\.\d+)\s*$", re.MULTILINE)
DOCKERFILE_PIP_RE = re.compile(r'("pip==)([^"]+)(")')
APK_PIN_RE = re.compile(r"\b([a-z0-9][a-z0-9._+-]*)=([0-9][A-Za-z0-9._+-]*-r\d+)\b")
REQ_PIN_RE = re.compile(r"^([A-Za-z0-9_.-]+)==([^\s#]+)(.*)$")


def is_ga_version(version: str) -> bool:
    """Return True only for stable GA numeric versions (no a/b/rc/dev tags)."""
    return bool(GA_PEP440_RE.match(version.strip()))


def parse_version_tuple(version: str) -> Tuple[int, ...]:
    """Convert a dotted GA version string into a sortable integer tuple."""
    return tuple(int(part) for part in version.strip().split("."))


def parse_apk_version_key(version: str) -> Tuple[Tuple[int, ...], int]:
    """Convert an Alpine package version like '3.5.10-r0' into a sortable key."""
    base, _, rev = version.partition("-r")
    nums = tuple(int(p) for p in re.findall(r"\d+", base))
    rev_num = int(rev) if rev.isdigit() else 0
    return nums, rev_num


def fetch_latest_ga_python_tag(minor: str, alpine_ver: str) -> Optional[str]:
    """Return the latest GA Python tag on Docker Hub for a given minor & Alpine version."""
    url = (
        f"https://hub.docker.com/v2/repositories/library/python/tags"
        f"?name={minor}&page_size=100"
    )
    resp = requests.get(url, timeout=REQUEST_TIMEOUT)
    resp.raise_for_status()
    candidates: List[Tuple[Tuple[int, ...], str]] = []
    for item in resp.json().get("results", []):
        name = item.get("name", "")
        match = DOCKER_PYTHON_TAG_RE.match(name)
        if not match:
            continue
        tag_minor, patch, tag_alpine = match.groups()
        if tag_minor == minor and tag_alpine == alpine_ver:
            ver_str = f"{tag_minor}.{patch}"
            candidates.append((parse_version_tuple(ver_str), name))
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0])
    return candidates[-1][1]


def fetch_latest_ga_pypi_version(package: str) -> Optional[str]:
    """Return the latest non-yanked GA version of a package from PyPI."""
    url = f"https://pypi.org/pypi/{package}/json"
    resp = requests.get(url, timeout=REQUEST_TIMEOUT)
    resp.raise_for_status()
    data = resp.json()
    releases = data.get("releases", {})
    ga_versions: List[str] = []
    for ver, files in releases.items():
        if not is_ga_version(ver):
            continue
        if not files or all(f.get("yanked", False) for f in files):
            continue
        ga_versions.append(ver)
    if ga_versions:
        ga_versions.sort(key=parse_version_tuple)
        return ga_versions[-1]
    info_ver = data.get("info", {}).get("version", "")
    return info_ver if is_ga_version(info_ver) else None


def fetch_alpine_apk_versions(alpine_ver: str, arch: str = "aarch64") -> Dict[str, str]:
    """Fetch latest package versions from Alpine main APKINDEX."""
    url = f"https://dl-cdn.alpinelinux.org/alpine/v{alpine_ver}/main/{arch}/APKINDEX.tar.gz"
    resp = requests.get(url, timeout=REQUEST_TIMEOUT)
    resp.raise_for_status()
    versions: Dict[str, str] = {}
    with tarfile.open(fileobj=io.BytesIO(resp.content), mode="r:gz") as tar:
        member = tar.getmember("APKINDEX")
        extracted = tar.extractfile(member)
        if extracted is None:
            return versions
        content = extracted.read().decode("utf-8", errors="replace")
    current_pkg: Optional[str] = None
    for line in content.splitlines():
        if line.startswith("P:"):
            current_pkg = line[2:].strip()
        elif line.startswith("V:") and current_pkg:
            ver = line[2:].strip()
            existing = versions.get(current_pkg)
            if existing is None or parse_apk_version_key(ver) > parse_apk_version_key(existing):
                versions[current_pkg] = ver
            current_pkg = None
        elif line == "":
            current_pkg = None
    return versions


def update_dockerfile(
    dockerfile_text: str,
    latest_python_tag: Optional[str],
    apk_versions: Dict[str, str],
    latest_pip: Optional[str],
) -> Tuple[str, List[str]]:
    """Apply GA updates to Dockerfile text and return (updated_text, change_notes)."""
    changes: List[str] = []
    updated = dockerfile_text

    from_match = DOCKERFILE_FROM_RE.search(updated)
    if from_match and latest_python_tag and from_match.group(1) != latest_python_tag:
        old_tag = from_match.group(1)
        updated = DOCKERFILE_FROM_RE.sub(f"FROM python:{latest_python_tag}", updated, count=1)
        changes.append(f"python base image: `{old_tag}` -> `{latest_python_tag}`")

    pip_match = DOCKERFILE_PIP_RE.search(updated)
    if pip_match and latest_pip and pip_match.group(2) != latest_pip:
        old_pip = pip_match.group(2)
        updated = DOCKERFILE_PIP_RE.sub(rf"\g<1>{latest_pip}\g<3>", updated, count=1)
        changes.append(f"pip: `{old_pip}` -> `{latest_pip}`")

    def _replace_apk(match: re.Match[str]) -> str:
        pkg, old_ver = match.group(1), match.group(2)
        new_ver = apk_versions.get(pkg)
        if new_ver and parse_apk_version_key(new_ver) > parse_apk_version_key(old_ver):
            changes.append(f"apk `{pkg}`: `{old_ver}` -> `{new_ver}`")
            return f"{pkg}={new_ver}"
        return match.group(0)

    updated = APK_PIN_RE.sub(_replace_apk, updated)
    return updated, changes


def update_requirements(
    req_text: str,
    pypi_versions: Dict[str, Optional[str]],
) -> Tuple[str, List[str]]:
    """Apply GA updates to requirements.txt text and return (updated_text, change_notes)."""
    changes: List[str] = []
    new_lines: List[str] = []
    for line in req_text.splitlines():
        match = REQ_PIN_RE.match(line.strip())
        if not match:
            new_lines.append(line)
            continue
        pkg, old_ver, suffix = match.groups()
        new_ver = pypi_versions.get(pkg)
        if new_ver and is_ga_version(new_ver) and parse_version_tuple(new_ver) > parse_version_tuple(old_ver):
            changes.append(f"`{pkg}`: `{old_ver}` -> `{new_ver}`")
            new_lines.append(f"{pkg}=={new_ver}{suffix}")
        else:
            new_lines.append(line)
    trailing = "\n" if req_text.endswith("\n") else ""
    return "\n".join(new_lines) + trailing, changes


class GiteaNotifier:
    """Posts start, completion, and failure updates to the Gitea remediation issue."""

    def __init__(self, server: str, token: str, owner: str, repo: str) -> None:
        self.server = server.rstrip("/")
        self.owner = owner
        self.repo = repo
        self.session = requests.Session()
        self.session.headers.update(
            {
                "Authorization": f"token {token}",
                "Content-Type": "application/json",
            }
        )

    def find_remediation_issue(self) -> Optional[int]:
        url = f"{self.server}/api/v1/repos/{self.owner}/{self.repo}/issues"
        resp = self.session.get(
            url,
            params={"type": "issues", "state": "open", "limit": 50},
            timeout=REQUEST_TIMEOUT,
        )
        resp.raise_for_status()
        for issue in resp.json():
            if issue.get("title", "").strip().lower() == "grype remediation suggestions":
                return int(issue["number"])
        return None

    def post_comment(self, issue_number: int, body: str) -> None:
        url = f"{self.server}/api/v1/repos/{self.owner}/{self.repo}/issues/{issue_number}/comments"
        resp = self.session.post(url, json={"body": body}, timeout=REQUEST_TIMEOUT)
        resp.raise_for_status()

    def ensure_pr(self, head_branch: str, base_branch: str, title: str, body: str) -> str:
        pulls_url = f"{self.server}/api/v1/repos/{self.owner}/{self.repo}/pulls"
        resp = self.session.get(
            pulls_url,
            params={"state": "open", "limit": 50},
            timeout=REQUEST_TIMEOUT,
        )
        resp.raise_for_status()
        for pr in resp.json():
            if pr.get("head", {}).get("ref") == head_branch and pr.get("base", {}).get("ref") == base_branch:
                pr_num = pr["number"]
                self.session.patch(
                    f"{pulls_url}/{pr_num}",
                    json={"title": title, "body": body},
                    timeout=REQUEST_TIMEOUT,
                ).raise_for_status()
                return str(pr.get("html_url", f"#{pr_num}"))
        create_resp = self.session.post(
            pulls_url,
            json={
                "title": title,
                "body": body,
                "head": head_branch,
                "base": base_branch,
            },
            timeout=REQUEST_TIMEOUT,
        )
        create_resp.raise_for_status()
        pr_data = create_resp.json()
        return str(pr_data.get("html_url", f"#{pr_data.get('number')}"))


def run_cmd(cmd: List[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description="Automated GA security chore updater")
    parser.add_argument("--check-only", action="store_true", help="Check and print updates without git/Gitea writes")
    parser.add_argument("--base-branch", default="pre-update-release", help="Target base branch for PRs")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    dockerfile_path = repo_root / "Dockerfile"
    req_path = repo_root / "requirements.txt"

    gitea_server = os.environ.get("GITEA_SERVER", "").strip()
    gitea_token = os.environ.get("GITEA_TOKEN", "").strip()
    owner = os.environ.get("GITEA_OWNER", "NightHawk-ATL").strip()
    repo = os.environ.get("GITEA_REPO", "ntp-dashboard").strip()

    notifier: Optional[GiteaNotifier] = None
    issue_number: Optional[int] = None
    if not args.check_only and gitea_server and gitea_token:
        notifier = GiteaNotifier(gitea_server, gitea_token, owner, repo)
        try:
            issue_number = notifier.find_remediation_issue()
            if issue_number is not None:
                ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
                notifier.post_comment(
                    issue_number,
                    f"🔄 **Automated Security Chore Started** ({ts})\n\n"
                    f"Checking Docker Hub, Alpine APK, and PyPI for latest **GA (non-prerelease)** security updates targeting `{args.base_branch}`.",
                )
        except Exception as exc:
            print(f"Warning: failed to post start notification: {exc}", file=sys.stderr)

    try:
        dockerfile_text = dockerfile_path.read_text(encoding="utf-8")
        req_text = req_path.read_text(encoding="utf-8")

        from_match = DOCKERFILE_FROM_RE.search(dockerfile_text)
        latest_python_tag: Optional[str] = None
        alpine_ver = "3.23"
        if from_match:
            tag_match = DOCKER_PYTHON_TAG_RE.match(from_match.group(1))
            if tag_match:
                minor, _, alpine_ver = tag_match.groups()
                latest_python_tag = fetch_latest_ga_python_tag(minor, alpine_ver)

        apk_versions = fetch_alpine_apk_versions(alpine_ver)
        latest_pip = fetch_latest_ga_pypi_version("pip")

        pypi_versions: Dict[str, Optional[str]] = {}
        for line in req_text.splitlines():
            m = REQ_PIN_RE.match(line.strip())
            if m:
                pkg = m.group(1)
                pypi_versions[pkg] = fetch_latest_ga_pypi_version(pkg)

        new_dockerfile, df_changes = update_dockerfile(dockerfile_text, latest_python_tag, apk_versions, latest_pip)
        new_req, req_changes = update_requirements(req_text, pypi_versions)
        all_changes = df_changes + req_changes

        if not all_changes:
            msg = "✅ **Automated Security Chore Completed**: All pinned Python, pip, and Alpine packages are already at the latest GA releases."
            print(msg)
            if notifier and issue_number is not None:
                notifier.post_comment(issue_number, msg)
            return 0

        print("GA updates found:")
        for c in all_changes:
            print(f" - {c}")

        if args.check_only:
            return 0

        date_slug = datetime.now(timezone.utc).strftime("%Y%m%d")
        branch_name = f"chore/security-updates-{date_slug}"

        for git_cmd in [
            ["git", "checkout", args.base_branch],
            ["git", "pull", "origin", args.base_branch],
            ["git", "checkout", "-B", branch_name, args.base_branch],
        ]:
            res = run_cmd(git_cmd, repo_root)
            if res.returncode != 0:
                raise RuntimeError(f"Command {' '.join(git_cmd)} failed: {res.stderr.strip()}")

        dockerfile_path.write_text(new_dockerfile, encoding="utf-8")
        req_path.write_text(new_req, encoding="utf-8")

        for test_cmd in [
            [sys.executable, "-m", "py_compile", "app.py"],
            [sys.executable, "-m", "unittest", "discover", "-s", "tests/", "-v"],
        ]:
            res = run_cmd(test_cmd, repo_root)
            if res.returncode != 0:
                raise RuntimeError(f"Validation failed ({' '.join(test_cmd)}):\n{res.stdout}\n{res.stderr}")

        commit_msg = "chore(security): update dependencies to latest GA releases"
        for git_cmd in [
            ["git", "add", "Dockerfile", "requirements.txt"],
            ["git", "commit", "-m", commit_msg],
            ["git", "push", "-u", "origin", branch_name],
        ]:
            res = run_cmd(git_cmd, repo_root)
            if res.returncode != 0:
                raise RuntimeError(f"Git command {' '.join(git_cmd)} failed: {res.stderr.strip()}")

        pr_body = "\n".join(
            [
                "## Overview",
                "Automated `chore` security & dependency update using **verified GA releases only** (no alpha/beta/RC).",
                "",
                "## Key Changes",
                *[f"- {c}" for c in all_changes],
                "",
                "## Verification",
                "- `python -m py_compile app.py` passed",
                "- `python -m unittest discover -s tests/ -v` passed",
                "",
                "## Next Step",
                f"Review and merge into `{args.base_branch}`, then tag and publish the GitHub release during your release window.",
            ]
        )

        pr_url = "(PR creation skipped: GITEA_TOKEN/GITEA_SERVER not configured)"
        if notifier:
            pr_url = notifier.ensure_pr(
                head_branch=branch_name,
                base_branch=args.base_branch,
                title=commit_msg,
                body=pr_body,
            )

        done_msg = (
            f"✅ **Automated Security Chore Completed**\n\n"
            f"Opened/updated PR targeting `{args.base_branch}`: {pr_url}\n\n"
            f"### Updates Applied (GA only)\n"
            + "\n".join(f"- {c}" for c in all_changes)
            + "\n\n**Action needed:** Review & merge the PR, then create the version tag & GitHub release."
        )
        print(done_msg)
        if notifier and issue_number is not None:
            notifier.post_comment(issue_number, done_msg)
        return 0

    except Exception as exc:
        err_msg = f"❌ **Automated Security Chore Failed**\n\nError: `{exc}`"
        print(err_msg, file=sys.stderr)
        if notifier and issue_number is not None:
            try:
                notifier.post_comment(issue_number, err_msg)
            except Exception as notify_exc:
                print(f"Warning: failed to post failure notification: {notify_exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
