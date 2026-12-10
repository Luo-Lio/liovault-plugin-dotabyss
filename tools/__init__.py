"""插件侧开发工具命名空间。

DOTABYSS 插件不复制主程序的共享工具。导入本包时把主程序的 ``tools``
目录追加到包搜索路径，使 ``tools.library_import`` 等共享模块仍可直接使用。
"""

from __future__ import annotations

import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_REPO_ROOT))
from workspace_paths import main_root  # noqa: E402

_MAIN_ROOT = main_root(_REPO_ROOT)
_MAIN_TOOLS = _MAIN_ROOT / "tools"

if _MAIN_ROOT.is_dir() and str(_MAIN_ROOT) not in sys.path:
    sys.path.insert(0, str(_MAIN_ROOT))

if _MAIN_TOOLS.is_dir() and str(_MAIN_TOOLS) not in __path__:
    __path__.append(str(_MAIN_TOOLS))
