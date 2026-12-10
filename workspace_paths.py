"""定位 LioVault 主程序源码目录，兼容工作区与独立检出。"""

from __future__ import annotations

import os
from pathlib import Path


def main_root(repo_root: Path) -> Path:
    """返回主程序 ``LioVault/``；优先环境变量，其次工作区布局。"""
    override = os.environ.get("LIOVAULT_ROOT", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    repo_root = repo_root.resolve()
    for parent in repo_root.parents:
        for candidate in (
            parent / "LioVault",
            parent / "dmm-story-vault" / "LioVault",
        ):
            if (candidate / "core").is_dir() and (candidate / "games").is_dir():
                return candidate
    return (repo_root.parent / "LioVault").resolve()
