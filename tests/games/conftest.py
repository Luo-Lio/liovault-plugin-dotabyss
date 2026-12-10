"""图鉴夹具：真实索引每个测试模块只解析一次，合成数据不依赖缓存。"""

import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from workspace_paths import main_root  # noqa: E402

MAIN_ROOT = main_root(REPO_ROOT)


@pytest.fixture(scope="module")
def real_index_entries() -> list[dict]:
    """读取真实下载清单的 entries；无参数，返回字典列表；缺文件 skip，坏 JSON 抛错；O(JSON 大小)。"""
    path = MAIN_ROOT.parent / "data" / "index" / "tskx" / "tskx.download.json"
    if not path.is_file():
        pytest.skip("缺真实下载清单 data/index/tskx/tskx.download.json")
    return json.loads(path.read_text(encoding="utf-8"))["entries"]


@pytest.fixture
def entries_without_thumb() -> list[dict]:
    """构造单组立绘且不含缩略图；无参数，返回清单条目列表，无预期异常；时间空间 O(1)。"""
    return [{
        "key": "Assets/AssetBundles/Sprites/PictureBook/Still/still_001.png",
        "kind": "ui", "section": "sprites", "group": "still_001", "role": "texture",
        "tags": [], "bundle_refs": [], "depends_on": [], "closure_issues": [],
    }]
