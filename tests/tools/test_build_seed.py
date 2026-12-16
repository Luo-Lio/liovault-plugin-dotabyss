"""DOTABYSS 内置目录快照构建器。"""

from __future__ import annotations

import gzip
import hashlib
import json
from pathlib import Path

import pytest

from core.library.seed import publish_seed
import tools.build_seed as build_seed_module
from tools.build_seed import (
    BuildSeedError,
    UI_ENTRY_KEY,
    _defaults,
    build_seed,
    demote_unplayable_stories,
    remap_strings,
    resolve_icon_paths,
    strip_seed_voice,
)


BASE_CATALOG = b"base-catalog"
SUPPLEMENT_CATALOG = b"supplement-catalog"
CATALOG_HASH = hashlib.sha256(BASE_CATALOG + b"\0" + SUPPLEMENT_CATALOG).hexdigest()
SOURCE = {"asset_version": "14834", "catalog_hash": CATALOG_HASH}


def _json(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document), encoding="utf-8")


def _fixture(tmp_path: Path) -> tuple[Path, Path]:
    root = tmp_path / "library-root"
    game_root = root / "dotabyss"
    generation = "g0007"
    icon_paths = ["assets/icon/a.png", "assets/icon/b.png", "assets/icon/direct.png"]
    entries = []
    for number, relative in enumerate(icon_paths):
        content = f"icon-{number}".encode()
        target = game_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        entries.append({
            "key": f"icon-{number}", "kind": "icon", "group": "", "tags": [],
            "source_bundles": [], "depends_on": [], "complete": True, "ext": {},
            "files": [{"path": relative, "role": "image", "bytes": len(content),
                       "sha256": hashlib.sha256(content).hexdigest()}],
        })
    entries.append({
        "key": "story", "kind": "story", "group": "", "tags": [],
        "source_bundles": [], "depends_on": [], "complete": True, "ext": {},
        "files": [{"path": "assets/story/not-seeded.json", "role": "text",
                   "bytes": 1, "sha256": "0" * 64}],
    })
    ui_paths = ["assets/ui/11111111/window.json", "assets/ui/22222222/font-fill.png"]
    ui_files = []
    for number, relative in enumerate(ui_paths):
        content = f"ui-{number}".encode()
        target = game_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        ui_files.append({
            "path": relative, "role": "scene" if relative.endswith(".json") else "image",
            "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest(),
        })
    entries.append({
        "key": UI_ENTRY_KEY, "kind": "ui", "group": "Novel", "tags": [],
        "source_bundles": [], "depends_on": [], "complete": True, "ext": {},
        "files": ui_files,
    })
    index = {"schema": 1, "game": "dotabyss", "generation": generation,
             "source": SOURCE, "entries": entries}
    _json(game_root / "index" / f"{generation}.json", index)
    _json(root / "manifest.json", {"schema": 1, "games": [{
        "id": "dotabyss", "generation": generation, "path": "dotabyss",
        "index": f"dotabyss/index/{generation}.json",
    }]})
    _json(game_root / "derived" / "catalog.json", {
        "generation": generation,
        "source": SOURCE,
        "roster": [{
            "id": "1200001",
            "skins": [{"variants": {
                "G": {"icon": icon_paths[0]}, "X": {"icon": icon_paths[1]},
            }}],
            "voice": {"path": "voices/1200001.json", "count": 2},
            "voiceGroups": ["hmn_10010100001", "outv_100101000"],
        }, {"icon": icon_paths[2], "skins": []}],
        "stories": [{
            "key": "story",
            "title": "test",
            "playable": True,
            "blockers": [],
            "missing": [],
            "program_path": "stories/story.json",
        }],
    })
    _json(game_root / "derived" / "stories" / "story.json", {"title": "test"})
    _json(game_root / "derived" / "voices" / "1200001.json", {
        "character_id": "1200001",
        "cues": [{"code": "cast_detail_01", "path": "assets/voice/deadbeef/cast_detail_01.m4a"}],
    })
    download = tmp_path / "dotabyss.download.json"
    _json(download, {
        "game": "dotabyss",
        "source_asset_version": "14834",
        "catalog_hash": CATALOG_HASH,
        "catalog_file": "380431409.bin",
        "supplement_catalog_file": "catalog_14834.bin",
    })
    catalogs = tmp_path / "cache" / "catalog"
    catalogs.mkdir(parents=True)
    (catalogs / "380431409.bin").write_bytes(BASE_CATALOG)
    (catalogs / "catalog_14834.bin").write_bytes(SUPPLEMENT_CATALOG)
    (tmp_path / "addressables").mkdir()
    return root, download


def _build(root: Path, download: Path, out: Path, tmp_path: Path) -> dict:
    return build_seed(
        root,
        download,
        out,
        catalog_cache=tmp_path / "cache",
        catalog_dir=tmp_path / "addressables",
    )


def test_build_seed_selects_icons_hashes_files_and_gzip(tmp_path):
    root, download = _fixture(tmp_path)
    out = tmp_path / "seed"

    descriptor = _build(root, download, out, tmp_path)

    assert descriptor["schema"] == 1
    assert descriptor["game"] == "dotabyss"
    assert descriptor["generation"] == "g0007"
    assert descriptor["entry_count"] == 5
    files = {item["path"]: item for item in descriptor["files"]}
    assert set(path for path in files if path.startswith("assets/icon/")) == {
        "assets/icon/a.png", "assets/icon/b.png", "assets/icon/direct.png",
    }
    assert set(path for path in files if path.startswith("assets/ui/")) == {
        "assets/ui/11111111/window.json", "assets/ui/22222222/font-fill.png",
    }
    assert "derived/catalog.json" in files
    assert "derived/stories/story.json" in files
    snapshot_entries = json.loads(
        (out / "index.json").read_text(encoding="utf-8")
    )["entries"]
    assert all(
        item["complete"] is True
        for item in snapshot_entries
        if item["key"].startswith("icon-")
    )
    assert next(item for item in snapshot_entries if item["key"] == "story")["complete"] is False
    ui_entry = next(item for item in snapshot_entries if item["key"] == UI_ENTRY_KEY)
    assert ui_entry["complete"] is True
    assert {item["path"] for item in ui_entry["files"]} == {
        "assets/ui/11111111/window.json", "assets/ui/22222222/font-fill.png",
    }
    snapshot_catalog = json.loads(
        (out / "derived" / "catalog.json").read_text(encoding="utf-8")
    )
    story = snapshot_catalog["stories"][0]
    assert story["playable"] is False
    assert "剧情素材尚未下载" in story["blockers"]
    voice_row = snapshot_catalog["roster"][0]
    assert voice_row["voice"] is None, "快照不带音频，不能宣称语音已下载"
    assert voice_row["voiceGroups"] == ["hmn_10010100001", "outv_100101000"]
    assert not any(path.startswith("derived/voices/") for path in files), \
        "快照不得发布没有音频支撑的语音文档"
    for relative, metadata in files.items():
        payload = (out / Path(*relative.split("/"))).read_bytes()
        assert len(payload) == metadata["bytes"]
        assert hashlib.sha256(payload).hexdigest() == metadata["sha256"]
    download_meta = descriptor["download"]
    compressed = (out / download_meta["path"]).read_bytes()
    assert download_meta["path"] == "download/index.json.gz"
    assert gzip.decompress(compressed) == download.read_bytes()
    catalogs = {item["name"]: item for item in descriptor["catalogs"]}
    assert set(catalogs) == {"380431409.bin", "catalog_14834.bin"}
    assert gzip.decompress(
        (out / catalogs["380431409.bin"]["path"]).read_bytes()
    ) == BASE_CATALOG
    assert gzip.decompress(
        (out / catalogs["catalog_14834.bin"]["path"]).read_bytes()
    ) == SUPPLEMENT_CATALOG


def test_build_seed_rejects_download_version_mismatch(tmp_path):
    """下载清单仍停在旧资源版本时拒绝生成，不写出旧 catalog。"""
    root, download = _fixture(tmp_path)
    document = json.loads(download.read_text(encoding="utf-8"))
    document["source_asset_version"] = "14833"
    _json(download, document)

    with pytest.raises(BuildSeedError, match="下载清单资源版本"):
        _build(root, download, tmp_path / "seed", tmp_path)
    assert not (tmp_path / "seed").exists()


def test_build_seed_rejects_download_catalog_hash_mismatch(tmp_path):
    """下载清单的 catalog_hash 与激活索引不一致时拒绝生成。"""
    root, download = _fixture(tmp_path)
    document = json.loads(download.read_text(encoding="utf-8"))
    document["catalog_hash"] = "b" * 64
    _json(download, document)

    with pytest.raises(BuildSeedError, match="下载清单 catalog_hash"):
        _build(root, download, tmp_path / "seed", tmp_path)
    assert not (tmp_path / "seed").exists()


def test_build_seed_rejects_catalog_content_mismatch(tmp_path):
    """同名 catalog 缓存内容过期时由摘要校验拦住。"""
    root, download = _fixture(tmp_path)
    (tmp_path / "cache" / "catalog" / "380431409.bin").write_bytes(b"stale-catalog")

    with pytest.raises(BuildSeedError, match="catalog 内容 SHA-256"):
        _build(root, download, tmp_path / "seed", tmp_path)
    assert not (tmp_path / "seed").exists()


def test_defaults_use_active_storage_layout(tmp_path, monkeypatch):
    """默认输入走活动存储根的 data 子目录，并支持 DSV_STORAGE_ROOT。"""
    monkeypatch.setattr(build_seed_module, "MAIN_ROOT", tmp_path / "LioVault")
    monkeypatch.setenv("DSV_STORAGE_ROOT", str(tmp_path / "storage"))
    library, download, cache, out = _defaults()
    assert library == tmp_path / "storage" / "library-root"
    assert download == (
        tmp_path / "storage" / "data" / "index" / "dotabyss" / "dotabyss.download.json"
    )
    assert cache == tmp_path / "storage" / "data" / "cache" / "dotabyss"
    assert out == build_seed_module.PLUGIN_ROOT / "dotabyss" / "seed"

    monkeypatch.delenv("DSV_STORAGE_ROOT", raising=False)
    library, download, cache, _ = _defaults()
    assert library == tmp_path / "data" / "library-root"
    assert download == (
        tmp_path / "data" / "data" / "index" / "dotabyss" / "dotabyss.download.json"
    )
    assert cache == tmp_path / "data" / "data" / "cache" / "dotabyss"


def test_demote_unplayable_stories_keeps_existing_blockers():
    catalog = {
        "stories": [
            {"key": "a", "playable": True, "blockers": ["缺角色立绘"], "missing": []},
            {"key": "b", "playable": False, "blockers": ["缺少剧情脚本素材"]},
            {"key": "c", "playable": True},
        ]
    }

    result = demote_unplayable_stories(catalog)

    first, second, third = result["stories"]
    assert first["playable"] is False
    assert first["blockers"] == ["缺角色立绘", "剧情素材尚未下载"]
    assert second["playable"] is False
    assert second["blockers"] == ["缺少剧情脚本素材"]
    assert third["playable"] is False
    assert third["blockers"] == ["剧情素材尚未下载"]
    assert catalog["stories"][0]["playable"] is True, "不得改动输入目录"


def test_strip_seed_voice_keeps_groups_and_input():
    catalog = {
        "roster": [
            {"id": "1", "voice": {"count": 36, "path": "voices/1.json"},
             "voiceGroups": ["g1"]},
            {"id": "2", "voice": None},
        ],
    }

    result = strip_seed_voice(catalog)

    assert result["roster"][0]["voice"] is None
    assert result["roster"][0]["voiceGroups"] == ["g1"]
    assert catalog["roster"][0]["voice"] == {"count": 36, "path": "voices/1.json"}


def test_build_seed_requires_ui_entry(tmp_path):
    root, download = _fixture(tmp_path)
    index_path = root / "dotabyss" / "index" / "g0007.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    index["entries"] = [
        entry for entry in index["entries"] if entry.get("key") != UI_ENTRY_KEY
    ]
    _json(index_path, index)

    with pytest.raises(BuildSeedError, match="界面场景条目"):
        _build(root, download, tmp_path / "seed", tmp_path)


def test_build_seed_rejects_catalog_identity_mismatch(tmp_path):
    root, download = _fixture(tmp_path)
    catalog_path = root / "dotabyss" / "derived" / "catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    catalog["generation"] = "g0006"
    _json(catalog_path, catalog)

    with pytest.raises(BuildSeedError, match="catalog.json 与激活索引身份不一致"):
        _build(root, download, tmp_path / "seed", tmp_path)


def test_publish_seed_marks_metadata_incomplete_and_copies_files(tmp_path):
    root, download = _fixture(tmp_path)
    seed = tmp_path / "seed"
    _build(root, download, seed, tmp_path)
    target_library = tmp_path / "published-library"
    cache_root = tmp_path / "published-cache"

    result = publish_seed(
        target_library,
        "dotabyss",
        seed,
        catalog_cache_path=cache_root,
    )

    assert result.status == "published"
    assert result.catalogs == 2
    assert (cache_root / "catalog" / "380431409.bin").read_bytes() == b"base-catalog"
    assert (
        cache_root / "catalog" / "catalog_14834.bin"
    ).read_bytes() == b"supplement-catalog"
    manifest = json.loads((target_library / "manifest.json").read_text(encoding="utf-8"))
    pointer = manifest["games"][0]
    assert pointer["metadata"] is True
    assert pointer["complete"] is False
    assert pointer["entry_count"] == 5
    assert (target_library / "dotabyss" / "derived" / "stories" / "story.json").is_file()
    assert (target_library / "dotabyss" / "assets" / "icon" / "a.png").is_file()
    assert (
        target_library / "dotabyss" / "assets" / "ui" / "11111111" / "window.json"
    ).read_bytes() == b"ui-0"


def test_resolve_icon_paths_remaps_unique_same_name():
    """同名图标在索引里唯一时,快照改用索引路径。"""
    old = "assets/icon/aaaa/Icon.png"
    new = "assets/icon/bbbb/Icon.png"
    resolved, remap = resolve_icon_paths(
        {old, "assets/icon/cccc/Other.png"},
        {new, "assets/icon/cccc/Other.png"},
    )
    assert resolved == {new, "assets/icon/cccc/Other.png"}
    assert remap == {old: new}


def test_resolve_icon_paths_keeps_unknown_and_ambiguous():
    """找不到同名文件或有多个候选时保持原路径,交给后续检查报缺。"""
    old = "assets/icon/aaaa/Icon.png"
    resolved, remap = resolve_icon_paths(
        {old, "assets/icon/dddd/Missing.png"},
        {"assets/icon/bbbb/Icon.png", "assets/icon/cccc/Icon.png"},
    )
    assert resolved == {old, "assets/icon/dddd/Missing.png"}
    assert remap == {}


def test_remap_strings_replaces_only_exact_values():
    """只替换完全相等的字符串值,不改前缀相同的其它路径。"""
    old = "assets/icon/aaaa/Icon.png"
    new = "assets/icon/bbbb/Icon.png"
    document = {"a": [old, old + ".bak"], "b": {"c": old}, "d": 1}
    assert remap_strings(document, {old: new}) == {
        "a": [new, old + ".bak"],
        "b": {"c": new},
        "d": 1,
    }
