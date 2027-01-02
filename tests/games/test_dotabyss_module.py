"""DOTABYSS 离线模块契约的合成测试。"""

import hashlib
import json
from importlib.util import find_spec

import pytest

from core import paths as core_paths
from core.library.schema import GenerationIndex, IndexEntry, LibraryFile, SourceRef
from tests.games.dotabyss_fixtures import (
    BACKGROUND_KEY,
    PORTRAIT_KEY,
    STORY_KEY,
    BinaryCatalogBuilder,
    build_catalog,
    bundle_name,
    master_tables,
    pack_master_data,
    write_snapshot_files,
)


def _catalog_with_keys(keys, *, group="general-sound-cri"):
    """构造每个键一条 location 与 bundle 的合成 catalog。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    pairs = []
    for index, key in enumerate(keys):
        builder.add_location(f"asset-{index}", key, key, asset_provider, "UnityEngine.TextAsset")
        md5_hex = hashlib.md5(f"voice-{index}".encode()).hexdigest()
        name = f"{group}_assets_assets_project_lazyassets_voice_{index}_{md5_hex}.bundle"
        record = builder.add_bundle_record(name, f"{index + 1:032x}")
        builder.add_location(
            f"bundle-{index}",
            name,
            name,
            bundle_provider,
            "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
            internal_id_value=record,
        )
        builder.set_dependencies(f"asset-{index}", [f"bundle-{index}"])
        pairs.append((key, [f"asset-{index}"]))
    return builder.finish(pairs)[0]


def test_dotabyss_module_is_available():
    """缺少专属包时明确失败，避免测试因模块导入错误而无法收集。"""
    assert find_spec("games.dotabyss") is not None, "缺少 DOTABYSS 离线模块包"


def _snapshot(tmp_path, *, master_raw=None):
    """用合成快照构造离线模块与 manifest。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, master_raw=master_raw
    )
    from games.dotabyss import load_local_snapshot

    return load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )


def _index_entry(key, kind, role, relative_path, content):
    """构造带真实临时文件身份的代际索引条目。"""
    return IndexEntry(
        key=key,
        kind=kind,
        group="synthetic",
        tags=[],
        files=[LibraryFile(
            path=relative_path,
            role=role,
            bytes=len(content),
            sha256=hashlib.sha256(content).hexdigest(),
        )],
        source_bundles=[],
        depends_on=[],
        complete=True,
        ext={},
    )


def _write_index_file(root, key, kind, role, relative_path, content):
    """写入 generation 文件并返回对应索引条目。"""
    path = root / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return _index_entry(key, kind, role, relative_path, content)


def test_dotabyss_module_declares_streaming_bundle_reads():
    """collector 应按需重读本机包，避免缓存包体长期占用内存。"""
    from games.dotabyss import DotabyssModule

    assert DotabyssModule.stream_bundles is True


def test_load_local_snapshot_returns_offline_identity_and_entries(tmp_path):
    """快照清单应包含 catalog 身份、离线来源和可序列化的计划条目。"""
    from games.dotabyss import SOURCE_MODE

    manifest, module = _snapshot(tmp_path)

    assert manifest["game"] == "dotabyss"
    assert manifest["source_mode"] == SOURCE_MODE == "offline_snapshot"
    assert manifest["source_asset_version"] == "123"
    assert manifest["catalog_hash"] == hashlib.sha256(
        (tmp_path / "catalog" / "catalog_123.bin").read_bytes()
    ).hexdigest()
    assert len(manifest["entries"]) == 1
    assert manifest["entries"][0]["key"] == PORTRAIT_KEY
    assert module.bundle_cache_dir == tmp_path / "Caches"


def test_load_local_snapshot_official_mode_uses_public_cdn(tmp_path):
    """官方模式标记来源为 official_cdn，并默认指向官方资源分组地址。"""
    from games.dotabyss import OFFICIAL_CDN, SOURCE_MODE_OFFICIAL

    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path)
    from games.dotabyss import load_local_snapshot

    manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode=SOURCE_MODE_OFFICIAL,
    )

    assert manifest["source_mode"] == "official_cdn"
    assert module.source_mode == "official_cdn"
    assert module.cdn_base == OFFICIAL_CDN
    assert module.discover(None)["catalog_url"] == OFFICIAL_CDN


def test_load_local_snapshot_official_mode_accepts_custom_cdn(tmp_path):
    """显式 CDN 覆盖默认地址，并统一补齐结尾斜杠。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path)
    from games.dotabyss import load_local_snapshot

    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base="https://mirror.invalid/assets",
    )

    assert module.cdn_base == "https://mirror.invalid/assets/"


def test_load_local_snapshot_uses_public_cdn_for_spine_present_in_both_catalogs(tmp_path):
    """基础目录的 Spine 键由 WebGL 补充计划提供，普通素材仍用基础 CDN。"""
    from games.dotabyss import load_local_snapshot

    spine_key = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit300101000/Prefabs/Chara300101000.prefab"
    )
    ordinary_key = "Assets/Project/LazyAssets/BG/Novel/bg_001.png"
    base_raw = _catalog_with_keys([spine_key, ordinary_key], group="base-windows")
    public_raw = _catalog_with_keys([spine_key], group="supplement-webgl")
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=base_raw
    )
    supplement_path = tmp_path / "catalog_14834.bin"
    supplement_path.write_bytes(public_raw)
    base_cdn = "https://cdn.invalid/windows/"
    public_cdn = "https://cdn.invalid/webgl/"

    manifest, _module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base=base_cdn,
        supplement_catalog_path=supplement_path,
        supplement_cdn_base=public_cdn,
        asset_version="14834",
    )

    by_key = {entry["key"]: entry for entry in manifest["entries"]}
    assert by_key[spine_key]["kind"] == "spine"
    assert by_key[spine_key]["bundle_refs"][0]["url"].startswith(public_cdn)
    assert by_key[ordinary_key]["bundle_refs"][0]["url"].startswith(base_cdn)


def test_load_local_snapshot_rejects_unknown_source_mode(tmp_path):
    """未知取源模式必须立即失败，不能静默退回离线或官方。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path)
    from games.dotabyss import load_local_snapshot

    with pytest.raises(ValueError, match="source_mode"):
        load_local_snapshot(
            catalog_dir=catalog_dir,
            bundle_cache_dir=bundle_dir,
            download_cache_dir=download_dir,
            source_mode="online",
        )


def test_build_derived_records_official_source_mode(tmp_path):
    """官方模式的派生目录必须写入 official_cdn，供 Viewer 校验放行。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path)
    from games.dotabyss import load_local_snapshot

    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source=SourceRef("123", "a" * 64),
        entries=[],
    )

    payloads = module.build_derived(index, generation_root)

    assert json.loads(payloads["catalog.json"])["source_mode"] == "official_cdn"


def test_load_local_snapshot_rejects_corrupt_master_data(tmp_path):
    """损坏的 MessagePack 主数据必须停止快照加载。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, master_raw=b"not-msgpack"
    )
    from games.dotabyss import load_local_snapshot

    with pytest.raises((ValueError, RuntimeError)):
        load_local_snapshot(
            catalog_dir=catalog_dir,
            bundle_cache_dir=bundle_dir,
            download_cache_dir=download_dir,
        )


def test_build_derived_marks_story_without_script_as_blocked(tmp_path):
    """缺少剧情脚本时派生目录应保留条目并给出明确 blocker。"""
    manifest, module = _snapshot(tmp_path)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source=SourceRef(
            manifest["source_asset_version"], manifest["catalog_hash"]
        ),
        entries=[],
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])

    assert catalog["source_mode"] == "offline_snapshot"
    assert catalog["generation"] == "g0001"
    assert [story["key"] for story in catalog["stories"]] == [STORY_KEY]
    assert catalog["stories"][0]["playable"] is False
    assert any("剧情脚本" in blocker for blocker in catalog["stories"][0]["blockers"])


def test_merge_partial_derived_keeps_previous_playable_story():
    """局部下载合并时，上一代可播放章节不被单段脚本的空壳覆盖。"""
    from games.dotabyss.module import _merge_partial_derived

    def program(tag, count):
        return json.dumps(
            {"events": [["m", f"{tag}-{index}"] for index in range(count)]},
            ensure_ascii=False,
        ).encode("utf-8")

    def story(key, title, playable):
        return {
            "key": key,
            "title": title,
            "series": "tavern",
            "character_id": "1",
            "part": 1,
            "parts": 1,
            "playable": playable,
            "program_path": f"stories/{key}.json",
        }

    base = {
        "schema": 1,
        "game": "dotabyss",
        "source": {"asset_version": "1", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    previous = {
        "catalog.json": json.dumps(
            {
                **base,
                "generation": "g0001",
                "stories": [story("hmr_x12", "same", True)],
                "characters": [{"id": "1", "name": "seed"}],
                "roster": [{"id": 1, "name": "seed"}],
                "ui": "ui/window.json",
                "live2d": {"m": "live2d/m.json"},
            },
            ensure_ascii=False,
        ).encode("utf-8"),
        "stories/hmr_x12.json": program("old", 10),
    }
    current = {
        "catalog.json": json.dumps(
            {
                **base,
                "generation": "g0002",
                "stories": [
                    story("hmr_x12", "same", False),
                    story("hmr_x11", "same", True),
                    story("hmr_x13", "other", False),
                ],
                "characters": [{"id": "2", "name": "new"}],
                "roster": [{"id": 1, "name": "new"}],
                "ui": None,
                "live2d": {},
            },
            ensure_ascii=False,
        ).encode("utf-8"),
        "stories/hmr_x12.json": program("new", 3),
        "stories/hmr_x11.json": program("new", 4),
        "stories/hmr_x13.json": program("new", 0),
    }

    merged = _merge_partial_derived(previous, current)
    catalog = json.loads(merged["catalog.json"])

    # 同键保留更长程序；同签名的换键空壳不重复加入；无文本新章节不加入。
    assert [item["key"] for item in catalog["stories"]] == ["hmr_x12"]
    assert catalog["stories"][0]["playable"] is True
    assert json.loads(merged["stories/hmr_x12.json"])["events"][0][1] == "old-0"
    assert catalog["roster"] == [{"id": 1, "name": "seed"}]
    assert catalog["ui"] == "ui/window.json"
    assert catalog["live2d"] == {"m": "live2d/m.json"}


def test_merge_partial_derived_uses_shorter_blocked_missing_list():
    """双方都受阻时，缺件更少的本次结果才替换旧行；更差的结果仍保留旧行。"""
    from games.dotabyss.module import _merge_partial_derived

    def program(tag):
        return json.dumps(
            {"events": [["m", f"{tag}-0"]]}, ensure_ascii=False
        ).encode("utf-8")

    def story(key, missing):
        return {
            "key": key,
            "title": key,
            "series": "tavern",
            "character_id": "1",
            "part": 1,
            "parts": 1,
            "playable": False,
            "blockers": [f"缺 {len(missing)} 项素材，先下载本章资源"],
            "missing": missing,
            "program_path": f"stories/{key}.json",
        }

    base = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "1", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
        "characters": [],
        "roster": [],
        "ui": None,
        "live2d": {},
    }
    better_key = "hmr_11180100112"
    worse_key = "hmr_11190100112"
    previous = {
        "catalog.json": json.dumps({
            **base,
            "stories": [
                story(better_key, ["立绘:111801001G", "立绘:111901001G"]),
                story(worse_key, ["立绘:111901001G"]),
            ],
        }, ensure_ascii=False).encode("utf-8"),
        f"stories/{better_key}.json": program("old-better"),
        f"stories/{worse_key}.json": program("old-worse"),
    }
    current = {
        "catalog.json": json.dumps({
            **base,
            "stories": [
                story(better_key, ["立绘:111901001G"]),
                story(worse_key, ["立绘:111801001G", "立绘:111901001G"]),
            ],
        }, ensure_ascii=False).encode("utf-8"),
        f"stories/{better_key}.json": program("new-better"),
        f"stories/{worse_key}.json": program("new-worse"),
    }

    merged = _merge_partial_derived(previous, current)
    catalog = json.loads(merged["catalog.json"])
    rows = {row["key"]: row for row in catalog["stories"]}

    assert rows[better_key]["missing"] == ["立绘:111901001G"]
    assert json.loads(merged[f"stories/{better_key}.json"])["events"][0][1] == "new-better-0"
    assert rows[worse_key]["missing"] == ["立绘:111901001G"]
    assert json.loads(merged[f"stories/{worse_key}.json"])["events"][0][1] == "old-worse-0"


def test_merge_partial_derived_keeps_downloaded_voice():
    """局部下载合并时，seed 的 null 语音不能盖掉本代已导出的语音。"""
    from games.dotabyss.module import _merge_partial_derived

    def document(roster):
        return json.dumps(
            {
                "schema": 1,
                "game": "dotabyss",
                "generation": "g0001",
                "source": {"asset_version": "1", "catalog_hash": "a" * 64},
                "source_mode": "official_cdn",
                "stories": [],
                "characters": [],
                "roster": roster,
                "ui": None,
                "live2d": {},
            },
            ensure_ascii=False,
        ).encode("utf-8")

    previous = {
        "catalog.json": document([
            {
                "id": "1100001",
                "name": "シャオレイ",
                "voice": None,
                "voiceGroups": ["hmn_10040100001"],
                "live2d": [{"id": "l2d_old", "path": "live2d/old.json"}],
            },
            {"id": "1100002", "name": "ノエミ", "voice": None},
        ]),
    }
    current = {
        "catalog.json": document([
            {
                "id": "1100001",
                "name": "角色 100401000",
                "voice": {"path": "voices/1100001.json", "count": 35},
                "voiceGroups": ["hmn_10040100001", "outv_100401000"],
                "live2d": [{"id": "l2d_new", "path": "live2d/new.json"}],
            },
            {"id": "1100003", "name": "新角色", "voice": None},
        ]),
    }

    merged = _merge_partial_derived(previous, current)
    rows = {row["id"]: row for row in json.loads(merged["catalog.json"])["roster"]}

    # 名字沿用 seed，语音与模型取本代；旧语音在未重新导出时保留。
    assert rows["1100001"]["name"] == "シャオレイ"
    assert rows["1100001"]["voice"] == {"path": "voices/1100001.json", "count": 35}
    assert rows["1100001"]["voiceGroups"] == ["hmn_10040100001", "outv_100401000"]
    assert [item["id"] for item in rows["1100001"]["live2d"]] == ["l2d_new", "l2d_old"]
    assert rows["1100002"]["voice"] is None
    assert rows["1100003"]["name"] == "新角色"


def test_merge_partial_derived_keeps_official_placeholder_story():
    """局部下载合并时，官方目录新增但未下载的章节占位要保留。"""
    from games.dotabyss.module import _merge_partial_derived

    def story(key, playable, catalog=None):
        row = {
            "key": key,
            "title": "フレア的剧情" if catalog else f"剧情 {key}",
            "series": "tavern",
            "character_id": "111801001",
            "part": 1,
            "parts": 1,
            "playable": playable,
            "blockers": [] if playable else ["缺少剧情脚本素材"],
            "program_path": f"stories/{key}.json",
        }
        if catalog is not None:
            row["catalog"] = catalog
        return row

    base = {
        "schema": 1,
        "game": "dotabyss",
        "source": {"asset_version": "1", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    previous = {
        "catalog.json": json.dumps({
            **base,
            "generation": "g0001",
            "stories": [],
            "characters": [],
            "roster": [],
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False).encode("utf-8"),
    }
    current = {
        "catalog.json": json.dumps({
            **base,
            "generation": "g0002",
            "stories": [
                story("hmr_11180100112", False, catalog=True),
                story("hmr_11180100113", False, catalog=True),
                story("hmn_10999900001", False),
            ],
            "characters": [],
            "roster": [],
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False).encode("utf-8"),
        "stories/hmr_11180100112.json": b'{"events": []}',
        "stories/hmn_10999900001.json": b'{"events": []}',
    }

    merged = _merge_partial_derived(previous, current)
    rows = json.loads(merged["catalog.json"])["stories"]

    # 同签名的官方占位也分别保留；没有官方标记的无文本空壳仍按旧口径丢弃。
    assert [item["key"] for item in rows] == [
        "hmr_11180100112",
        "hmr_11180100113",
    ]
    assert all(item["playable"] is False for item in rows)
    assert all(item["catalog"] is True for item in rows)


def test_merge_partial_derived_keeps_catalog_stories_with_same_signature():
    """不同官方脚本键即使签名相同，也不能在局部合并时互相去重。"""
    from games.dotabyss.module import _merge_partial_derived

    def story(key, playable=True):
        return {
            "key": key,
            "title": "フレア的剧情",
            "series": "chara",
            "character_id": "111801000",
            "part": 1,
            "parts": 1,
            "playable": playable,
            "catalog": True,
            "blockers": [] if playable else ["缺少剧情脚本素材"],
            "missing": [],
            "warnings": [],
            "ignored_count": 0,
            "program_path": f"stories/{key}.json",
        }

    base = {
        "schema": 1,
        "game": "dotabyss",
        "source": {"asset_version": "1", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    keys = [
        "hmn_11180100001",
        "hmn_11180100002",
        "hmn_11180100003",
        "men_11180100001",
        "men_11180100002",
        "men_11180100003",
    ]
    previous = {
        "catalog.json": json.dumps({
            **base,
            "generation": "g0001",
            "stories": [story(keys[0])],
            "characters": [],
            "roster": [],
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False).encode("utf-8"),
        f"stories/{keys[0]}.json": b'{"events": [["m", "old"]]}',
    }
    current = {
        "catalog.json": json.dumps({
            **base,
            "generation": "g0002",
            "stories": [story(key) for key in keys],
            "characters": [],
            "roster": [],
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False).encode("utf-8"),
        **{
            f"stories/{key}.json": b'{"events": [["m", "new"]]}'
            for key in keys
        },
    }

    merged = _merge_partial_derived(previous, current)
    rows = json.loads(merged["catalog.json"])["stories"]

    assert {item["key"] for item in rows} == set(keys)
    assert len(rows) == len(keys)
    assert all(item["catalog"] is True for item in rows)


def test_merge_partial_derived_keeps_new_skin_and_live2d_groups():
    """局部下载合并时补进新衣装与 Live2D 组，且不清空已下载立绘。"""
    from games.dotabyss.module import _merge_partial_derived

    def document(roster):
        return json.dumps({
            "schema": 1,
            "game": "dotabyss",
            "generation": "g0001",
            "source": {"asset_version": "1", "catalog_hash": "a" * 64},
            "source_mode": "official_cdn",
            "stories": [],
            "characters": [],
            "roster": roster,
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False).encode("utf-8")

    previous = {
        "catalog.json": document([{
            "id": "111801001",
            "name": "シャオレイ",
            "art_id": "111801001",
            "skins": [{
                "skin_id": 1,
                "art_id": "111801001",
                "label": "基本",
                "order": 1,
                "variants": {"G": {
                    "art_id": "111801001G",
                    "key": "old/CharaStand111801001G.prefab",
                    "image": "assets/old-g.png",
                    "scene": "portraits/old.json",
                    "icon": "assets/old-icon.png",
                }},
            }],
            "live2d": [],
            "live2dGroups": ["l2d_11180100111"],
        }]),
    }
    current = {
        "catalog.json": document([{
            "id": "111801001",
            "name": "角色 111801001",
            "art_id": "111801001",
            "skins": [
                {
                    "skin_id": 1,
                    "art_id": "111801001",
                    "label": "基本",
                    "order": 1,
                    "variants": {
                        "G": {
                            "art_id": "111801001G",
                            "key": "new/CharaStand111801001G.prefab",
                            "image": None,
                            "scene": None,
                            "icon": None,
                        },
                        "X": {
                            "art_id": "111801001X",
                            "key": "new/CharaStand111801001X.prefab",
                            "image": "assets/new-x.png",
                            "scene": None,
                            "icon": "assets/new-x-icon.png",
                        },
                    },
                },
                {
                    "skin_id": 2,
                    "art_id": "111801002",
                    "label": "新衣装",
                    "order": 2,
                    "variants": {"G": {
                        "art_id": "111801002G",
                        "key": "new/CharaStand111801002G.prefab",
                        "image": "assets/skin-2.png",
                        "scene": None,
                        "icon": None,
                    }},
                },
            ],
            "live2d": [],
            "live2dGroups": ["l2d_11180100112"],
        }]),
    }

    merged = _merge_partial_derived(previous, current)
    row = json.loads(merged["catalog.json"])["roster"][0]
    skins = {skin["skin_id"]: skin for skin in row["skins"]}

    # 旧衣装已下载的图片、场景与图标保留，本代新键照常更新。
    base = skins[1]["variants"]["G"]
    assert base["key"] == "new/CharaStand111801001G.prefab"
    assert base["image"] == "assets/old-g.png"
    assert base["scene"] == "portraits/old.json"
    assert base["icon"] == "assets/old-icon.png"
    assert skins[1]["variants"]["X"]["image"] == "assets/new-x.png"
    assert skins[2]["variants"]["G"]["image"] == "assets/skin-2.png"
    assert row["live2dGroups"] == ["l2d_11180100111", "l2d_11180100112"]


def test_merge_roster_matches_new_art_id_to_seed_character_id():
    """无主数据时按 art_id 把九位 id 行合回 seed 角色，不重复显示角色。"""
    from games.dotabyss.module import _merge_roster

    merged = _merge_roster(
        [
            {
                "id": "1100001",
                "name": "シャオレイ",
                "art_id": "100401000",
                "skins": [{
                    "art_id": "100401000",
                    "variants": {"G": {"art_id": "100401000G"}},
                }],
                "voice": None,
                "voiceGroups": ["hmn_10040100001"],
                "live2d": [{"id": "l2d_old", "path": "live2d/old.json"}],
            }
        ],
        [
            {
                "id": "100401000",
                "name": "角色 100401000",
                "art_id": "100401000G",
                "voice": {"path": "voices/100401000.json", "count": 35},
                "voiceGroups": ["hmn_10040100001", "outv_100401000"],
                "live2d": [{"id": "l2d_new", "path": "live2d/new.json"}],
            }
        ],
    )

    assert len(merged) == 1
    assert merged[0]["id"] == "1100001"
    assert merged[0]["name"] == "シャオレイ"
    assert merged[0]["voice"] == {"path": "voices/100401000.json", "count": 35}
    assert merged[0]["voiceGroups"] == ["hmn_10040100001", "outv_100401000"]
    assert [item["id"] for item in merged[0]["live2d"]] == ["l2d_new", "l2d_old"]


def test_prune_unbacked_voice_uses_files_on_disk(tmp_path):
    """合并后的语音计数只算真实落盘音频，旧 seed 的虚报要被清掉。"""
    from games.dotabyss.module import _prune_unbacked_voice

    root = tmp_path / "dotabyss"
    present = root / "assets" / "voice" / "a" / "one.m4a"
    present.parent.mkdir(parents=True)
    present.write_bytes(b"audio")

    def doc(*paths):
        return json.dumps({
            "cues": [
                {"code": f"cue{index}", "path": path}
                for index, path in enumerate(paths)
            ],
        }).encode("utf-8")

    payloads = {
        "catalog.json": json.dumps({
            "roster": [
                {"id": "1", "voice": {"path": "voices/1.json", "count": 2}},
                {"id": "2", "voice": {"path": "voices/2.json", "count": 1}},
                {"id": "3", "voice": None},
                {"id": "4", "voice": {"path": "voices/4.json", "count": 99}},
            ],
        }).encode("utf-8"),
        "voices/1.json": doc("assets/voice/a/one.m4a", "assets/voice/a/two.m4a"),
        "voices/2.json": doc("assets/voice/b/missing.m4a"),
        "voices/4.json": doc("assets/voice/a/one.m4a"),
    }

    pruned = _prune_unbacked_voice(payloads, root)
    catalog = json.loads(pruned["catalog.json"])

    assert catalog["roster"][0]["voice"] == {"path": "voices/1.json", "count": 1}
    assert len(json.loads(pruned["voices/1.json"])["cues"]) == 1
    assert catalog["roster"][1]["voice"] is None
    assert "voices/2.json" not in pruned
    assert catalog["roster"][2]["voice"] is None
    assert catalog["roster"][3]["voice"] == {"path": "voices/4.json", "count": 1}


def test_backfill_roster_voice_from_payloads_uses_existing_documents(tmp_path):
    """合并后名册为空时，已有语音文档且音频落盘才回填，缺音频不虚报。"""
    from games.dotabyss.module import _backfill_roster_voice_from_payloads

    root = tmp_path / "dotabyss"
    present = root / "assets" / "voice" / "a" / "one.m4a"
    present.parent.mkdir(parents=True)
    present.write_bytes(b"audio")

    def doc(*paths):
        return json.dumps({
            "cues": [
                {"code": f"cue{index}", "path": path}
                for index, path in enumerate(paths)
            ],
        }).encode("utf-8")

    payloads = {
        "catalog.json": json.dumps({
            "roster": [
                {"id": "111801000", "art_id": "111801000", "voice": None},
                {"id": "111901000", "art_id": "111901000", "voice": None},
                {"id": "1100001", "art_id": "100401000",
                 "voice": {"path": "voices/1100001.json", "count": 35}},
            ],
        }).encode("utf-8"),
        "voices/111801000.json": doc(
            "assets/voice/a/one.m4a", "assets/voice/a/two.m4a"
        ),
        "voices/111901000.json": doc("assets/voice/b/missing.m4a"),
    }

    backfilled = _backfill_roster_voice_from_payloads(payloads, root)
    catalog = json.loads(backfilled["catalog.json"])

    assert catalog["roster"][0]["voice"] == {
        "path": "voices/111801000.json", "count": 1,
    }
    assert catalog["roster"][1]["voice"] is None
    assert catalog["roster"][2]["voice"] == {
        "path": "voices/1100001.json", "count": 35,
    }


def test_unit_story_metadata_falls_back_to_first_segment():
    """酒馆单元键取中段时，主数据只有首段也要沿用其标题与角色。"""
    from games.dotabyss.masterdata import StoryMeta
    from games.dotabyss.module import _unit_story_metadata

    class _Master:
        def story_for_key(self, key):
            if key == "hmr_10040100011":
                return StoryMeta(
                    key=key,
                    title="先生の役目",
                    series="tavern",
                    character_id=1100001,
                    character_name="シャオレイ",
                    art_id="100401000",
                )
            return None

    metadata = _unit_story_metadata(
        _Master(),
        "hmr_10040100012",
        ("hmr_10040100011", "hmr_10040100012", "hmr_10040100013"),
    )

    assert metadata is not None
    assert metadata.key == "hmr_10040100012"
    assert metadata.title == "先生の役目"
    assert metadata.character_id == 1100001


def test_build_derived_skips_master_stories_outside_current_catalog(tmp_path):
    """主数据比本代 catalog 新时，新版才有的章节不列成缺件条目。"""
    from games.dotabyss import load_local_snapshot
    from tests.games.dotabyss_fixtures import build_catalog, bundle_name

    known = "hmr_10010030011"
    unknown = "hmr_10010040011"
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_characters": [
            [1, known, "hmr_1001003001", "酒場の話", "", 1, 1, 0, 1, 1, 1],
            [1, unknown, "hmr_1001004001", "別の話", "", 1, 1, 0, 1, 1, 1],
        ],
    }
    catalog_raw, _layout, _names = build_catalog(
        bundle_names=[bundle_name("r18-only-novel", f"mainchara_{known}_{known}.txt", "b" * 32)]
    )
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=catalog_raw, master_raw=pack_master_data(tables)
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0012",
        source=SourceRef("123", "a" * 64),
        entries=[],
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    # catalog 收录了 known 的脚本 bundle，缺文本时仍保留受阻条目；unknown 不在本代
    # catalog 里，是主数据随游戏更新带进来的新章节，不能算成本代缺件。
    assert [story["key"] for story in catalog["stories"]] == [known]
    assert catalog["stories"][0]["playable"] is False
    assert any("剧情脚本" in blocker for blocker in catalog["stories"][0]["blockers"])


def test_build_derived_supplements_roster_when_master_data_is_stale(tmp_path):
    """主数据落后时，索引里已有立绘/图标的新 art id 也要进入鉴赏目录。"""
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [
            [10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"],
        ],
    }
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    art = "109999000"
    entries = [
        _write_index_file(
            generation_root,
            f"Assets/Project/Project.Ingame.UnitResourceAsset/Resources/{art}G.asset",
            "charastand", "texture", f"assets/{art}.png", b"png-stand",
        ),
        _write_index_file(
            generation_root,
            "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
            f"Common_CharaIcon_M_{art}G.png",
            "icon", "texture", f"assets/icon-{art}.png", b"png-icon",
        ),
    ]
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0099",
        source=SourceRef("13814", "a" * 64), entries=entries,
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    rows = {row["id"]: row for row in catalog["roster"]}
    assert "1" in rows                    # 主数据角色保留
    assert art in rows                    # 官方目录补进新 art id
    assert rows[art]["name"] == f"角色 {art}"
    assert catalog["metadataSource"] == "official_catalog"


def test_build_derived_uses_script_metadata_when_master_data_lags(tmp_path):
    """主数据没登记的新剧情，用已导出脚本的标题与角色名补进目录。"""
    from games.dotabyss import load_local_snapshot

    story_key = "men_10010010001"
    script_text = "\n".join(
        [
            "title,新しい日常",
            "charaload,chara_1,100100100G,Alice",
            "message,Alice,こんにちは",
        ]
    )
    catalog_raw, _layout, _names = build_catalog(
        bundle_names=[
            bundle_name(
                "general-novel",
                f"mainchara_{story_key}_{story_key}.txt",
                "a" * 32,
            ),
            bundle_name("r18-only-charastand", "charastand100100100g.prefab", "b" * 32),
        ],
        bundle_dependencies=[[], []],
    )
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path,
        catalog_raw=catalog_raw,
        master_raw=pack_master_data(master_tables(include_story=False)),
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root,
            story_key,
            "story",
            "text",
            "assets/story.txt",
            script_text.encode("utf-8"),
        ),
        _write_index_file(
            generation_root,
            PORTRAIT_KEY,
            "charastand",
            "texture",
            "assets/stand.png",
            b"png-stand",
        ),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0099",
        source=SourceRef("15634", "c" * 64),
        entries=entries,
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    story = next(item for item in catalog["stories"] if item["key"] == story_key)
    assert story["title"] == "新しい日常"
    assert story["playable"] is True
    assert story["character_id"] == "100100100"


def test_build_derived_roster_includes_official_voice_groups(tmp_path):
    """本机没下载语音时，角色目录仍带官方 catalog 的语音组供页面下载。"""
    from games.dotabyss import load_local_snapshot

    art = "100100100"
    voice_keys = [
        (
            "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/workunit_outgame_voice/"
            f"charavoice/outv_{art}.acb"
        ),
        (
            "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/workunit_novel_voice/"
            f"chara/chara_{art}/hmn_{art}01.acb"
        ),
        (
            "Assets/Project/LazyAssets/R18-Only/Sound/Cri/WebGL/workunit_novel_r18_voice/"
            f"chara/chara_{art}/hmr_{art}11.acb"
        ),
    ]
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=_catalog_with_keys([PORTRAIT_KEY, *voice_keys])
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, PORTRAIT_KEY, "charastand", "texture",
            "assets/chara.png", b"png-chara",
        )
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0003",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    row = next(item for item in catalog["roster"] if item["id"] == "1")
    assert row["voiceGroups"] == [
        f"hmn_{art}01",
        f"hmr_{art}11",
        f"outv_{art}",
    ]


def test_attach_official_voice_documents_builds_cues_and_preserves_existing(tmp_path):
    """官方角色的已下载 outv 语音生成文档，已有语音计数不被覆盖。"""
    from games.dotabyss.module import _attach_official_voice_documents

    art = "111801000"
    voice_key = f"Assets/Sound/outv_{art}.acb"
    cue_code = "vc_11180100001_001_01"
    root = tmp_path / "generation"
    entry = _write_index_file(
        root,
        voice_key,
        "voice",
        "audio",
        f"assets/voice/x/{cue_code}.m4a",
        b"audio",
    )
    roster = [
        {
            "id": art,
            "name": "フレア",
            "art_id": art,
            "voice": None,
        },
        {
            "id": "existing",
            "name": "已有角色",
            "art_id": art,
            "voice": {"path": "voices/existing.json", "count": 5},
        },
    ]
    identity = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "123", "catalog_hash": "a" * 64},
        "source_mode": "offline_snapshot",
    }
    payloads = {}

    _attach_official_voice_documents(roster, [entry], root, identity, payloads)

    voice = json.loads(payloads[f"voices/{art}.json"])
    assert roster[0]["voice"] == {"path": f"voices/{art}.json", "count": 1}
    assert voice["character_id"] == art
    assert voice["name"] == "フレア"
    assert voice["cues"][0]["code"] == cue_code
    assert roster[1]["voice"] == {"path": "voices/existing.json", "count": 5}


def test_build_derived_generates_voice_document_for_official_character(tmp_path):
    """官方目录新增角色已有 outv 音频时，整代派生结果包含语音文档。"""
    from games.dotabyss import load_local_snapshot

    art = "111801000"
    unit_key = (
        "Assets/Project/Project.Ingame.UnitResourceAsset/Resources/"
        f"{art}G.asset"
    )
    voice_key = (
        "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/"
        f"workunit_outgame_voice/charavoice/outv_{art}.acb"
    )
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path,
        catalog_raw=_catalog_with_keys([unit_key, voice_key]),
        master_raw=pack_master_data(master_tables(include_story=False)),
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    voice_entry = _write_index_file(
        generation_root,
        voice_key,
        "voice",
        "audio",
        "assets/voice/x/vc_11180100001_001_01.m4a",
        b"audio",
    )
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source=SourceRef("123", "a" * 64),
        entries=[voice_entry],
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    row = next(item for item in catalog["roster"] if item["id"] == art)

    assert row["voice"] == {"path": f"voices/{art}.json", "count": 1}
    document = json.loads(payloads[f"voices/{art}.json"])
    assert document["cues"][0]["code"] == "vc_11180100001_001_01"


def test_build_derived_roster_includes_official_assets_without_download(tmp_path):
    """官方目录里尚未下载的角色也要有卡片、立绘键、语音组与 Live2D 组。"""
    from games.dotabyss import load_local_snapshot

    art = "111801001"
    keys = [
        f"Assets/Project/LazyAssets/General/Ingame/Unit/{art}G.asset",
        (
            "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
            f"CharaStand{art}G.prefab"
        ),
        (
            "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
            f"Common_CharaIcon_M_{art}G.png"
        ),
        (
            "Assets/Project/LazyAssets/R18-Only/Novel/MainChara/"
            f"hmr_{art}12/l2d_{art}12/l2d_{art}12.prefab"
        ),
        (
            "Assets/Project/LazyAssets/R18-Only/Sound/Cri/WebGL/"
            f"workunit_novel_r18_voice/chara/chara_{art}/hmr_{art}11.acb"
        ),
    ]
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=_catalog_with_keys(keys)
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0099",
        source=SourceRef("123", "a" * 64),
        entries=[],
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    row = next(item for item in catalog["roster"] if item["id"] == art)
    assert row["voiceGroups"] == [f"hmr_{art}11"]
    assert row["live2dGroups"] == [f"l2d_{art}12"]
    variant = row["skins"][0]["variants"]["G"]
    assert variant["key"].endswith(f"CharaStand{art}G.prefab")
    assert variant["image"] is None
    assert variant["icon"] is None


def test_build_derived_lists_official_story_before_script_is_downloaded(tmp_path):
    """官方目录已登记的剧情脚本，未下载时也要进剧情总览并标明缺脚本。"""
    from games.dotabyss import load_local_snapshot

    story_key = "hmr_11180100112"
    catalog_raw, _layout, _names = build_catalog(
        bundle_names=[
            bundle_name(
                "r18-only-novel",
                f"mainchara_{story_key}_{story_key}.txt",
                "d" * 32,
            )
        ]
    )
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path,
        catalog_raw=catalog_raw,
        master_raw=pack_master_data(master_tables(include_story=False)),
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0099",
        source=SourceRef("123", "a" * 64),
        entries=[],
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    story = next(item for item in catalog["stories"] if item["key"] == story_key)
    assert story["title"] == f"剧情 {story_key}"
    assert story["playable"] is False
    assert any("缺少剧情脚本素材" in blocker for blocker in story["blockers"])


def _custom_module(tmp_path, tables):
    """用给定主数据表构造离线模块。"""
    from games.dotabyss import load_local_snapshot

    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, master_raw=pack_master_data(tables)
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    return module


def _assets(generation_root):
    """写入一份背景与立绘，供事件流解析出真实资源键。"""
    return [
        _write_index_file(
            generation_root, BACKGROUND_KEY, "bg", "texture", "assets/bg.png", b"png-bg"
        ),
        _write_index_file(
            generation_root, PORTRAIT_KEY, "charastand", "texture", "assets/chara.png", b"png-chara"
        ),
    ]


def _build(tmp_path, tables, script, generation="g0002", with_assets=True, extra_assets=()):
    """写入一条剧情脚本并返回派生目录与程序。"""
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [_write_index_file(
        generation_root, STORY_KEY, "story", "text", "scripts/story.txt", script.encode("utf-8")
    )]
    if with_assets:
        entries.extend(_assets(generation_root))
    for key, kind, role, relative, content in extra_assets:
        entries.append(_write_index_file(generation_root, key, kind, role, relative, content))
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation=generation,
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )
    payloads = module.build_derived(index, generation_root)
    return json.loads(payloads["catalog.json"]), json.loads(payloads[f"stories/{STORY_KEY}.json"])


def _tables():
    """返回一份只含一名角色与一条日常剧情的主数据表。"""
    return {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_homes": [[1, STORY_KEY, "Daily story", "", 1]],
    }


def test_build_derived_partial_chapters_only_compiles_requested_story(tmp_path):
    """局部下载给出章节时，只编译这些章节，其余留给上一代合并。"""
    second_key = "men_10010010002"
    tables = _tables()
    tables["m_novel_homes"] = [
        [1, STORY_KEY, "Daily story", "", 1],
        [2, second_key, "Second story", "", 2],
    ]
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text",
            f"scripts/{STORY_KEY}.txt",
            b"message,Alice,Hello.,,,chara_1\n",
        ),
        _write_index_file(
            generation_root, second_key, "story", "text",
            f"scripts/{second_key}.txt",
            b"message,Alice,Second.,,,chara_1\n",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0030",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(
        index, generation_root, partial=True, chapters=[STORY_KEY]
    )
    catalog = json.loads(payloads["catalog.json"])

    assert [story["key"] for story in catalog["stories"]] == [STORY_KEY]
    assert f"stories/{STORY_KEY}.json" in payloads
    assert f"stories/{second_key}.json" not in payloads


def test_build_derived_partial_adds_new_official_catalog_stories(tmp_path):
    """局部章节更新会编译上一代目录缺少的官方剧情单元。"""
    from games.dotabyss import load_local_snapshot

    story_keys = [
        "men_11180100001",
        "men_11180100002",
        "men_11180100003",
    ]
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    key_pairs = []
    for position, key in enumerate(story_keys, start=1):
        asset_name = f"story-asset-{position}"
        bundle_location = f"story-bundle-{position}"
        bundle = bundle_name(
            "general-novel",
            f"mainchara_{key}_{key}.txt",
            f"{position:032x}",
        )
        record = builder.add_bundle_record(bundle, f"{position:032x}")
        builder.add_location(
            bundle_location,
            bundle,
            bundle,
            bundle_provider,
            "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
            internal_id_value=record,
        )
        builder.add_location(
            asset_name, key, key, asset_provider, "UnityEngine.TextAsset"
        )
        builder.set_dependencies(asset_name, [bundle_location])
        builder.set_dependencies(bundle_location, [])
        key_pairs.append((key, [asset_name]))
    catalog_raw, _layout = builder.finish(key_pairs)
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path,
        catalog_raw=catalog_raw,
        master_raw=pack_master_data(master_tables(include_story=False)),
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root,
            key,
            "story",
            "text",
            f"scripts/{key}.txt",
            b"message,Alice,Hello.,,,chara_1\n",
        )
        for key in story_keys
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0099",
        source=SourceRef("15634", "c" * 64),
        entries=entries,
    )
    previous_row = {
        "key": story_keys[0],
        "title": "旧章节",
        "series": "home",
        "character_id": "",
        "part": 1,
        "parts": 1,
        "playable": True,
        "catalog": True,
        "blockers": [],
        "missing": [],
        "warnings": [],
        "ignored_count": 0,
        "program_path": f"stories/{story_keys[0]}.json",
    }
    previous = {
        "catalog.json": json.dumps({
            "schema": 1,
            "game": "dotabyss",
            "generation": "g0098",
            "source": {"asset_version": "15633", "catalog_hash": "b" * 64},
            "source_mode": "offline_snapshot",
            "stories": [previous_row],
            "characters": [],
            "roster": [],
            "ui": None,
            "live2d": {},
        }).encode("utf-8"),
        f"stories/{story_keys[0]}.json": b'{"events": [["m", "old"]]}',
    }
    module._reuse_previous_derived = lambda _index, _root: previous

    payloads = module.build_derived(
        index, generation_root, partial=True, chapters=[story_keys[0]]
    )
    catalog = json.loads(payloads["catalog.json"])

    assert {row["key"] for row in catalog["stories"]} == set(story_keys)
    assert all(row["catalog"] is True for row in catalog["stories"])
    assert all(f"stories/{key}.json" in payloads for key in story_keys)


def _write_base_catalog(root, stories, roster):
    """写入一份基础派生目录，供增量补丁做差集。"""
    derived = root / "derived"
    derived.mkdir(parents=True, exist_ok=True)
    (derived / "catalog.json").write_text(
        json.dumps({
            "schema": 1,
            "game": "dotabyss",
            "generation": "g0030",
            "source": {"asset_version": "123", "catalog_hash": "a" * 64},
            "source_mode": "offline_snapshot",
            "characters": [],
            "stories": stories,
            "roster": roster,
            "ui": None,
            "live2d": {},
        }, ensure_ascii=False),
        encoding="utf-8",
    )


@pytest.mark.parametrize(
    ("old_document", "replace_expected"),
    [
        (
            {"source": {"asset_version": "122", "catalog_hash": "b" * 64}},
            True,
        ),
        (
            {"source": {"asset_version": "123", "catalog_hash": "a" * 64}},
            False,
        ),
        ({"format": "dotabyss-effect"}, False),
    ],
    ids=["old-source", "same-source", "no-source"],
)
def test_build_overlay_artifacts_replaces_json_only_for_stale_source(
    tmp_path, old_document, replace_expected
):
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    current_source = {"asset_version": "123", "catalog_hash": "a" * 64}
    _write_base_catalog(root, stories=[], roster=[])
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0030",
        source=SourceRef(**current_source),
        entries=[],
    )
    relative = "effects/test-effect.json"
    payload = json.dumps({"source": current_source, "layers": []}).encode()
    built_catalog = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0030",
        "source": current_source,
        "source_mode": "offline_snapshot",
        "stories": [],
        "characters": [],
        "roster": [],
        "ui": None,
        "live2d": {},
    }
    module.build_derived = lambda *_args, **_kwargs: {
        "catalog.json": json.dumps(built_catalog).encode(),
        relative: payload,
    }
    target = root / "derived" / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(old_document), encoding="utf-8")

    result = module.build_overlay_artifacts(index, root, chapters=[])

    artifact = result["files"].get(f"derived/{relative}")
    assert (artifact is not None) is replace_expected
    if replace_expected:
        assert artifact["replace"] is True
        assert artifact["data"] == payload


def test_build_overlay_artifacts_writes_program_and_story_patch(tmp_path):
    """增量产物只带本次章节程序与目录行，不重写整份派生目录。"""
    second_key = "men_10010010002"
    tables = _tables()
    tables["m_novel_homes"] = [
        [1, STORY_KEY, "Daily story", "", 1],
        [2, second_key, "Second story", "", 2],
    ]
    module = _custom_module(tmp_path, tables)
    root = tmp_path / "dotabyss"
    entries = [
        _write_index_file(
            root, STORY_KEY, "story", "text",
            f"scripts/{STORY_KEY}.txt",
            b"message,Alice,Hello.,,,chara_1\n",
        ),
        _write_index_file(
            root, second_key, "story", "text",
            f"scripts/{second_key}.txt",
            b"message,Alice,Second.,,,chara_1\n",
        ),
        *_assets(root),
    ]
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=entries,
    )
    _write_base_catalog(
        root,
        stories=[{
            "key": STORY_KEY, "title": "Daily story", "series": "",
            "character_id": "", "part": 1, "parts": 1,
            "playable": False, "blockers": ["未下载"], "missing": [],
            "warnings": [], "ignored_count": 0,
            "program_path": f"stories/{STORY_KEY}.json",
        }],
        roster=[],
    )

    result = module.build_overlay_artifacts(index, root, chapters=[STORY_KEY])

    assert list(result["files"]) == [f"derived/stories/{STORY_KEY}.json"]
    stories = {row["key"]: row for row in result["catalog"]["stories"]}
    assert stories[STORY_KEY]["playable"] is True
    assert stories[STORY_KEY]["blockers"] == []
    assert second_key not in stories

    # 程序文件已落盘后再次下载同一章：不重复返回文件，但补丁仍保留章节行。
    program = root / "derived" / "stories" / f"{STORY_KEY}.json"
    program.parent.mkdir(parents=True, exist_ok=True)
    program.write_bytes(result["files"][f"derived/stories/{STORY_KEY}.json"]["data"])
    again = module.build_overlay_artifacts(
        index, root, chapters=[STORY_KEY],
        previous_catalog=result["catalog"],
    )
    assert again["files"] == {}
    assert [row["key"] for row in again["catalog"]["stories"]] == [STORY_KEY]


def test_build_overlay_artifacts_patches_blocked_story_with_fewer_missing(tmp_path):
    """受阻章节补齐部分素材后也要更新缺件行，并替换基础目录里的旧程序。"""
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    entries = [
        _write_index_file(
            root, STORY_KEY, "story", "text",
            f"scripts/{STORY_KEY}.txt",
            b"bg,missing_bg\n",
        ),
    ]
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=entries,
    )
    _write_base_catalog(
        root,
        stories=[{
            "key": STORY_KEY, "title": "Daily story", "series": "",
            "character_id": "", "part": 1, "parts": 1,
            "playable": False,
            "blockers": ["缺 3 项素材，先下载本章资源"],
            "missing": ["立绘:A", "立绘:B", "背景:missing_bg"],
            "warnings": [], "ignored_count": 0,
            "program_path": f"stories/{STORY_KEY}.json",
        }],
        roster=[],
    )
    old_program = root / "derived" / "stories" / f"{STORY_KEY}.json"
    old_program.parent.mkdir(parents=True, exist_ok=True)
    old_program.write_bytes(b'{"events":[],"missing":[]}')

    result = module.build_overlay_artifacts(index, root, chapters=[STORY_KEY])

    stories = {row["key"]: row for row in result["catalog"]["stories"]}
    assert stories[STORY_KEY]["playable"] is False
    assert stories[STORY_KEY]["missing"] == ["背景:missing_bg"]
    artifact = result["files"][f"derived/stories/{STORY_KEY}.json"]
    assert artifact["replace"] is True
    assert json.loads(artifact["data"])["missing"] == ["背景:missing_bg"]


def test_build_overlay_artifacts_replaces_changed_portrait_scene(tmp_path):
    """固定路径立绘场景内容变化时登记原位替换，目录引用保持不变。"""
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    scene_path = f"portraits/{hashlib.sha256(PORTRAIT_KEY.encode()).hexdigest()[:32]}.json"
    image_path = "assets/charastand/00/CharaStand100100100G.png"
    scene_file = root / "derived" / scene_path
    scene_file.parent.mkdir(parents=True, exist_ok=True)
    scene_file.write_bytes(b'{"old":true}')
    roster = [{
        "id": "1",
        "name": "Alice",
        "art_id": "100100100",
        "skins": [{
            "skin_id": "10",
            "art_id": "100100100",
            "label": "Default",
            "order": 0,
            "variants": {
                "G": {
                    "art_id": "100100100G",
                    "key": PORTRAIT_KEY,
                    "image": image_path,
                    "scene": scene_path,
                    "icon": None,
                },
            },
        }],
        "live2d": [],
        "voice": None,
    }]
    _write_base_catalog(root, stories=[], roster=roster)
    entries = [_write_multi_file_entry(root, PORTRAIT_KEY, "charastand", [
        ("texture", "CharaStand100100100G.png", b"png-composite"),
        ("image", "Pose_Body.png", _portrait_layer_png("Pose/Body", 0, -5.0, -5.0, 10, 10)),
        (
            "image",
            "Pose_Body_FaceContent_Fun.png",
            _portrait_layer_png("Pose/Body/FaceContent/Fun", 1, -1.0, -1.0, 2, 2),
        ),
    ])]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0030",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    result = module.build_overlay_artifacts(index, root, chapters=[])

    file_key = f"derived/{scene_path}"
    artifact = result["files"][file_key]
    assert artifact["replace"] is True
    scene = json.loads(artifact["data"])
    names = {layer["name"] for layer in scene["layers"]}
    assert {"Pose/Body", "Pose/Body/FaceContent/Fun"} <= names
    patched_roster = result["catalog"].get("roster", roster)
    variant = patched_roster[0]["skins"][0]["variants"]["G"]
    assert variant["scene"] == scene_path

    scene_file.write_bytes(artifact["data"])
    again = module.build_overlay_artifacts(index, root, chapters=[])
    assert again["files"] == {}


def test_build_overlay_artifacts_accepts_slim_index_entries(tmp_path):
    """增量清单还原的条目字节数为 0，剧本程序仍应编译为可播放。"""
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    entry = _write_index_file(
        root, STORY_KEY, "story", "text",
        f"scripts/{STORY_KEY}.txt",
        b"message,Alice,Hello.,,,chara_1\n",
    )
    # 观看清单只保留路径与角色，派生时必须把 0 当成「未知大小」。
    entry.files[0].bytes = 0
    entry.files[0].sha256 = ""
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=[entry, *_assets(root)],
    )
    _write_base_catalog(
        root,
        stories=[{
            "key": STORY_KEY, "title": "Daily story", "series": "",
            "character_id": "", "part": 1, "parts": 1,
            "playable": False, "blockers": ["未下载"], "missing": [],
            "warnings": [], "ignored_count": 0,
            "program_path": f"stories/{STORY_KEY}.json",
        }],
        roster=[],
    )

    result = module.build_overlay_artifacts(index, root, chapters=[STORY_KEY])

    assert list(result["files"]) == [f"derived/stories/{STORY_KEY}.json"]
    stories = {row["key"]: row for row in result["catalog"]["stories"]}
    assert stories[STORY_KEY]["playable"] is True


def test_build_overlay_artifacts_accepts_slim_charastand_entries(tmp_path):
    """增量清单还原的立绘条目字节数为 0，目录补丁仍应补出图片路径。"""
    art = "100100100"
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    entry = _write_index_file(
        root, PORTRAIT_KEY, "charastand", "texture", "assets/chara.png", b"png-chara"
    )
    # 观看清单只保留路径与角色，派生时必须把 0 当成「未知大小」。
    entry.files[0].bytes = 0
    entry.files[0].sha256 = ""
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=[entry],
    )
    _write_base_catalog(
        root,
        stories=[],
        roster=[{
            "id": "1", "name": "Alice", "art_id": art,
            "skins": [{
                "skin_id": 10, "art_id": art, "label": "Default", "order": 1,
                "variants": {"G": {
                    "art_id": art + "G", "key": PORTRAIT_KEY,
                    "image": None, "scene": None, "icon": None,
                }},
            }],
            "live2d": [], "voice": None,
            "voiceGroups": [], "live2dGroups": [],
        }],
    )

    result = module.build_overlay_artifacts(index, root, chapters=[])

    roster = {row["id"]: row for row in result["catalog"]["roster"]}
    variant = roster["1"]["skins"][0]["variants"]["G"]
    assert variant["image"] == "assets/chara.png"


def test_build_overlay_artifacts_keeps_story_rows_on_voice_download(tmp_path):
    """语音增量只更新角色行，上一轮剧情补丁不能被整份覆盖掉。"""
    art = "100100100"
    voice_key = (
        "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/workunit_outgame_voice/"
        f"charavoice/outv_{art}.acb"
    )
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    entries = [
        _write_index_file(
            root, STORY_KEY, "story", "text",
            f"scripts/{STORY_KEY}.txt",
            b"message,Alice,Hello.,,,chara_1\n",
        ),
        *_assets(root),
        _write_index_file(
            root, voice_key, "voice", "audio",
            "assets/voice/aa/vc_10010010001.m4a", b"audio",
        ),
    ]
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=entries,
    )
    base_story = {
        "key": STORY_KEY, "title": "Daily story", "series": "",
        "character_id": "", "part": 1, "parts": 1,
        "playable": False, "blockers": ["未下载"], "missing": [],
        "warnings": [], "ignored_count": 0,
        "program_path": f"stories/{STORY_KEY}.json",
    }
    _write_base_catalog(
        root,
        stories=[base_story],
        roster=[{
            "id": "1", "name": "Alice", "art_id": art,
            "skins": [], "live2d": [], "voice": None,
        }],
    )
    previous = {"stories": [{**base_story, "playable": True, "blockers": []}]}

    result = module.build_overlay_artifacts(
        index, root, chapters=[], previous_catalog=previous,
    )

    assert list(result["files"]) == ["derived/voices/1.json"]
    assert [row["key"] for row in result["catalog"]["stories"]] == [STORY_KEY]
    roster = {row["id"]: row for row in result["catalog"]["roster"]}
    assert roster["1"]["voice"]["count"] == 1

    # 再次下载后语音条数变化：固定路径不能覆盖，补丁改指带摘要的新文档。
    voice_path = root / "derived" / "voices" / "1.json"
    voice_path.parent.mkdir(parents=True, exist_ok=True)
    voice_path.write_bytes(result["files"]["derived/voices/1.json"]["data"])
    extra = _write_index_file(
        root, voice_key, "voice", "audio",
        "assets/voice/aa/vc_10010010002.m4a", b"audio2",
    )
    voice_entry = next(entry for entry in index.entries if entry.key == voice_key)
    voice_entry.files.extend(extra.files)
    again = module.build_overlay_artifacts(
        index, root, chapters=[], previous_catalog=result["catalog"],
    )
    [new_path] = again["files"]
    assert new_path.startswith("derived/voices/1.") and new_path.endswith(".json")
    row = next(item for item in again["catalog"]["roster"] if item["id"] == "1")
    assert row["voice"]["path"] == new_path.removeprefix("derived/")
    assert row["voice"]["count"] == 2


def test_build_overlay_artifacts_keeps_previous_roster_voice_counts(tmp_path):
    """全量重建丢掉语音计数后，上一轮补丁里的角色语音不能被差集删掉。"""
    art = "100100100"
    module = _custom_module(tmp_path, _tables())
    root = tmp_path / "dotabyss"
    entries = [
        _write_index_file(
            root, STORY_KEY, "story", "text",
            f"scripts/{STORY_KEY}.txt",
            b"message,Alice,Hello.,,,chara_1\n",
        ),
        *_assets(root),
    ]
    index = GenerationIndex(
        schema=1, game="dotabyss", generation="g0030",
        source=SourceRef("123", "a" * 64), entries=entries,
    )
    _write_base_catalog(
        root,
        stories=[],
        roster=[{
            "id": "1", "name": "Alice", "art_id": art,
            "skins": [], "live2d": [], "voice": None,
        }],
    )
    previous = {
        "roster": [{
            "id": "1", "name": "Alice", "art_id": art,
            "skins": [], "live2d": [],
            "voice": {"path": "voices/1.json", "count": 2},
        }],
    }

    result = module.build_overlay_artifacts(
        index, root, chapters=[], previous_catalog=previous,
    )

    roster = {row["id"]: row for row in result["catalog"].get("roster", [])}
    assert roster["1"]["voice"] == {"path": "voices/1.json", "count": 2}


def test_build_derived_fills_missing_master_character_name_from_charaload(tmp_path):
    """主数据角色名为空时，从 owner 匹配的 G/X 立绘命令回填 roster。"""
    tables = _tables()
    tables["m_characters"] = [[1, ""]]
    catalog, _program = _build(
        tmp_path,
        tables,
        "charaload,chara_1,100100100X,ローザ\nmessage,ローザ,Hello.,,,chara_1\n",
    )

    character = next(row for row in catalog["roster"] if row["id"] == "1")

    assert character["art_id"] == "100100100"
    assert character["name"] == "ローザ"


def test_build_derived_keeps_real_master_character_name_over_story_name(tmp_path):
    """主数据真实名称优先，不被剧情中的简称覆盖。"""
    tables = _tables()
    tables["m_characters"] = [[1, "【水着】クルル"]]
    catalog, _program = _build(
        tmp_path,
        tables,
        "charaload,chara_1,100100100G,クルル\nmessage,クルル,Hello.,,,chara_1\n",
    )

    character = next(row for row in catalog["roster"] if row["id"] == "1")

    assert character["name"] == "【水着】クルル"


def test_story_roster_names_filter_candidates_and_resolve_conflicts():
    """本角色名称优先；跨角色名称需重复出现，平频时按剧情 key 与命令顺序稳定选择。"""
    import json

    from games.dotabyss.module import (
        _apply_story_roster_names,
        _story_roster_name_candidates,
    )

    def program(key, *commands):
        return f"stories/{key}.json", json.dumps({
            "story_key": key,
            "commands": [
                {"op": "charaload", "args": ["chara_1", art_id, name]}
                for art_id, name in commands
            ],
        }, ensure_ascii=False).encode("utf-8")

    programs = dict([
        program(
            "hmn_10010100001",
            ("100101000G", "多数"),
            ("100101000X", "多数"),
        ),
        program("hmn_10010100002", ("100101000G", "少数")),
        program("hmn_10010200002", ("100102000X", "后名")),
        program("hmn_10010200001", ("100102000G", "先名")),
        program("hmn_10020100001", ("100299000G", "怪物名")),
        program("hmn_10010300001", ("100103000G", "<士兵>")),
        program("hmn_10010400001", ("100104000G", "unknown")),
        ("stories/hmn_10010500001.json", json.dumps({
            "story_key": "hmn_10010500001",
            "commands": [{
                "op": "objectload",
                "args": ["chara_1", "CHARA", "100105000G", "不应读取"],
            }],
        }, ensure_ascii=False).encode("utf-8")),
        ("stories/not-a-story.json", json.dumps({"commands": [
            {"op": "charaload", "args": ["chara_1", "100105000G", "不应读取"]},
        ]}).encode("utf-8")),
    ])

    candidates = _story_roster_name_candidates(programs)
    reversed_candidates = _story_roster_name_candidates(dict(reversed(list(programs.items()))))
    roster = [
        {"id": "100101000", "art_id": "100101000", "name": "角色 100101000"},
        {"id": "100102000", "art_id": "100102000", "name": ""},
        {"id": "100299000", "art_id": "100299000", "name": "角色 100299000"},
        {"id": "100103000", "art_id": "100103000", "name": "角色 100103000"},
        {"id": "100104000", "art_id": "100104000", "name": "角色 100104000"},
        {"id": "100105000", "art_id": "100105000", "name": "角色 100105000"},
        {"id": "real", "art_id": "100101000", "name": "正式名称"},
    ]

    assert candidates == {
        "100101000": "多数",
        "100102000": "先名",
    }
    assert reversed_candidates == candidates
    _apply_story_roster_names(roster, programs)
    names = {row["id"]: row["name"] for row in roster}
    assert names["100101000"] == "多数"
    assert names["100102000"] == "先名"
    assert names["100299000"] == "角色 100299000"
    assert names["100103000"] == "角色 100103000"
    assert names["100104000"] == "角色 100104000"
    assert names["100105000"] == "角色 100105000"
    assert names["real"] == "正式名称"


def test_story_roster_names_accept_cross_owner_npc_and_outfit_names():
    """跨角色剧情里的 NPC 与衣装名重复出现时采用，NPC 后缀归一。"""
    import json

    from games.dotabyss.module import (
        _apply_story_roster_names,
        _story_roster_name_candidates,
    )

    def program(key, *commands):
        return f"stories/{key}.json", json.dumps({
            "story_key": key,
            "commands": [
                {"op": "charaload", "args": ["chara_1", art_id, name]}
                for art_id, name in commands
            ],
        }, ensure_ascii=False).encode("utf-8")

    programs = dict([
        program("hmn_10020100001", ("108701000G", "アーデルハイト（NPC）")),
        program("hmn_10020100002", ("108701000G", "アーデルハイト")),
        program("hmn_10020100003", ("111601001G", "シエナ<メモリアル・ブレザー>")),
        program("hmn_10020100004", ("111601001G", "シエナ<メモリアル・ブレザー>")),
        program("hmn_10020100005", ("111801000G", "フレア")),
        program("hmn_10020100006", ("111801000G", "フレア")),
        program("hmn_10020100007", ("111901000G", "アクア")),
        program("hmn_10020100008", ("111901000G", "アクア")),
        program("hmn_10020100009", ("111701000G", "一次性别名")),
    ])

    assert _story_roster_name_candidates(programs) == {
        "108701000": "アーデルハイト",
        "111601001": "シエナ<メモリアル・ブレザー>",
        "111801000": "フレア",
        "111901000": "アクア",
    }

    roster = [
        {"id": art_id, "art_id": art_id, "name": f"角色 {art_id}"}
        for art_id in ("108701000", "111601001", "111801000", "111901000")
    ]
    _apply_story_roster_names(roster, programs)
    assert {row["id"]: row["name"] for row in roster} == {
        "108701000": "アーデルハイト",
        "111601001": "シエナ<メモリアル・ブレザー>",
        "111801000": "フレア",
        "111901000": "アクア",
    }


def test_story_roster_names_prefer_same_owner_over_frequent_cross_owner():
    """本角色剧情里的名字优先，不被跨角色剧情里的高频别名覆盖。"""
    import json

    from games.dotabyss.module import _story_roster_name_candidates

    def program(key, name):
        return f"stories/{key}.json", json.dumps({
            "story_key": key,
            "commands": [{"op": "charaload", "args": ["chara_1", "100101000G", name]}],
        }, ensure_ascii=False).encode("utf-8")

    programs = dict([
        program("hmn_10010100001", "本名"),
        program("hmn_10020100001", "别名"),
        program("hmn_10020100002", "别名"),
    ])

    assert _story_roster_name_candidates(programs) == {"100101000": "本名"}


def test_build_derived_compiles_event_stream_and_ignores_presentation_commands(tmp_path):
    """已知命令编译成事件流，动效类未知命令只计数，不阻断整章。"""
    script = (
        "bg,bg_001\n"
        "charaload,chara_1,100100100G,Alice\n"
        "message,Alice,Hello.,,,chara_1\n"
        "charamove,chara_1,0.3,x,192,y,0\n"
        "charascale,chara_1,1.5\n"
        "charaface,chara_1,FaceHappy\n"
        "charaemo,chara_1,Anger,CONT,1.0\n"
        "messagetextunder,,Narration.,,,on\n"
        "unknownfx,1\n"
        "cleanall,ALL\n"
    )
    catalog, program = _build(tmp_path, _tables(), script)

    assert catalog["stories"][0]["playable"] is True
    assert catalog["stories"][0]["blockers"] == []
    assert catalog["stories"][0]["missing"] == []
    assert catalog["stories"][0]["ignored_count"] == 1
    assert program["events"] == [
        ["b", BACKGROUND_KEY, "bg_001"],
        ["+", "chara_1", PORTRAIT_KEY, "100100100G", "Alice", 0],
        ["m", "Alice", "Hello.", "chara_1"],
        ["x", "chara_1", 60.0],
        ["s", "chara_1", 1.5],
        ["f", "chara_1", "FaceHappy"],
        ["e", "chara_1", "Anger", "CONT"],
        ["n", "Narration."],
        ["clr"],
    ]
    assert program["ignored"] == [{"command": "unknownfx", "count": 1}]
    assert program["dot_stage"] is False


def test_build_derived_resolves_objectemo_like_charaemo(tmp_path):
    """`objectemo` 与 `charaemo` 共用情绪资源解析，不能落到运行时未实现。"""
    emo_key = "Assets/Project/LazyAssets/General/UI/Emo/Emo_Anger.png"
    script = (
        "objectload,chara_1,CHARA,100100100G,Alice\n"
        "objectemo,chara_1,Anger,CONT,1.0\n"
    )
    catalog, program = _build(
        tmp_path,
        _tables(),
        script,
        extra_assets=[(emo_key, "emo", "texture", "assets/emo.png", b"png-emo")],
    )

    action = next(item for item in program["commands"] if item["op"] == "objectemo")
    assert action["resource"].endswith("assets/emo.png")
    assert action["resource_key"] == emo_key
    assert catalog["stories"][0]["ignored_count"] == 0


def test_build_derived_blocks_story_when_materials_are_missing(tmp_path):
    """缺背景或立绘的章节标为受阻，不再承诺可播放。"""
    script = (
        "bg,bg_missing\n"
        "charaload,chara_4,999999999G,Bob\n"
        "message,Bob,Hi.,,,chara_4\n"
        "futurecommand,arg\n"
    )
    catalog, program = _build(tmp_path, _tables(), script, generation="g0003")

    story = catalog["stories"][0]
    assert story["playable"] is False
    assert any("2 项素材" in blocker for blocker in story["blockers"])
    assert any("bg_missing" in item for item in story["missing"])
    assert any("999999999G" in item for item in story["missing"])
    assert story["ignored_count"] == 1
    assert program["events"][0] == ["b", "", "bg_missing"]
    assert program["events"][1][:3] == ["+", "chara_4", ""]
    assert program["events"][2] == ["m", "Bob", "Hi.", "chara_4"]


def test_build_derived_resolves_label_jumps_without_looping(tmp_path):
    """标签跳转在编译期展开，无效跳转写入 warnings 而不是静默忽略。"""
    script = (
        ":start\n"
        "message,Alice,First.,,,\n"
        "labeljump,end\n"
        "message,Alice,Skipped.,,,\n"
        ":end\n"
        "message,Alice,Last.,,,\n"
        "labeljump,nowhere\n"
    )
    catalog, program = _build(tmp_path, _tables(), script, generation="g0004")

    assert [event[2] for event in program["events"] if event[0] == "m"] == ["First.", "Last."]
    assert program["warnings"] == ["无效跳转:nowhere"]
    assert catalog["stories"][0]["playable"] is True


def test_build_derived_does_not_hang_on_self_jump(tmp_path):
    """自跳标签受步数上限保护；没有文本时按「没有可播放文本」阻断。"""
    catalog, program = _build(tmp_path, _tables(), ":loop\nlabeljump,loop\n", generation="g0005")

    assert program["events"] == []
    assert catalog["stories"][0]["playable"] is False
    assert any("没有可播放文本" in blocker for blocker in catalog["stories"][0]["blockers"])


def test_build_derived_accepts_more_than_three_character_slots(tmp_path):
    """事件流按槽位保存角色，不再把 chara_4 一类槽位当成阻断项。"""
    script = (
        "charaload,chara_1,100100100G,Alice\n"
        "charaload,chara_4,100100100G,Alice\n"
        "charashow,chara_4\n"
        "message,Alice,Hello.,,,chara_4\n"
    )
    catalog, program = _build(tmp_path, _tables(), script, generation="g0006")

    assert catalog["stories"][0]["playable"] is True
    assert [event[1] for event in program["events"] if event[0] == "+"] == ["chara_1", "chara_4"]
    assert program["events"][-1] == ["m", "Alice", "Hello.", "chara_4"]


def test_build_derived_merges_tavern_segments_into_one_chapter(tmp_path):
    """酒馆三段脚本（开场、R18 本体、收尾）合成一章，段间用 segment 分隔。"""
    first = "hmr_10010010011"
    middle = "hmr_10010010012"
    last = "hmr_10010010013"
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_characters": [[1, first, "hmr_1001001001", "酒場の話", "", 1, 1, 0, 1, 1, 1]],
    }
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    scripts = {
        first: b"charaload,chara_1,100100100G,Alice\nmessage,Alice,First.,,,chara_1\n",
        middle: b":R18\ncharaload,chara_1,100100100G,Alice\nmessage,Alice,Second.,,,chara_1\n",
        last: b"message,Alice,Last.,,,\nlabeljump,tail\nmessage,Alice,Skipped.,,,\n:tail\n",
    }
    entries = [
        _write_index_file(
            generation_root, key, "story", "text", f"scripts/{key}.txt", body
        )
        for key, body in scripts.items()
    ] + _assets(generation_root)
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0009",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    stories = {story["key"]: story for story in catalog["stories"]}

    # 只留中段键这一章，三段脚本不再各自成章。
    assert set(stories) == {middle}
    story = stories[middle]
    assert (story["part"], story["parts"]) == (1, 1)
    assert story["title"] == "酒場の話"
    assert story["series"] == "tavern"
    assert story["character_id"] == "1"
    assert story["playable"] is True

    program = json.loads(payloads[f"stories/{middle}.json"])
    assert program["story_key"] == middle
    # 对白按整章连续编号（命令流保留跳过的行，由播放层跳过去）。
    lines = [action.get("text") for action in program["commands"] if action["op"] == "message"]
    assert lines == ["First.", "Second.", "Last.", "Skipped."]
    assert [action["dialogue"] for action in program["commands"] if action["op"] == "message"] == [0, 1, 2, 3]
    # 段与段之间插入 segment，播放层据此重置舞台。
    assert [action["op"] for action in program["commands"]].count("segment") == 2
    # 各段的标签与角色槽位互相独立，跳转目标一起改名。
    assert ":s3:tail" in {action["op"] for action in program["commands"] if action.get("label")}
    jumps = [action for action in program["commands"] if action["op"] == "labeljump"]
    assert jumps[0]["target"] == "s3:tail"
    assert sorted(program["actors"]) == ["s1:chara_1", "s2:chara_1"]
    assert [event[2] for event in program["events"] if event[0] == "m"] == ["First.", "Second.", "Last."]


def test_build_derived_keeps_single_tavern_segment_as_its_own_chapter(tmp_path):
    """只有一段酒馆脚本时不改名、不合并，避免凭空造出中段键。"""
    first = "hmr_10010020011"
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_characters": [[1, first, "hmr_1001002001", "酒場の話", "", 1, 1, 0, 1, 1, 1]],
    }
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, first, "story", "text", "scripts/first.txt",
            b"message,Alice,Only.,,,chara_1\n",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0010",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    assert [story["key"] for story in catalog["stories"]] == [first]
    assert (catalog["stories"][0]["part"], catalog["stories"][0]["parts"]) == (1, 1)


def test_build_derived_compiles_continuation_scripts_as_extra_parts(tmp_path):
    """主数据只登记第一话时，非酒馆的续篇脚本仍要独立成章并记 part 序号。"""
    first = "mas_10010010011"
    second = "mas_10010010012"
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_mains": [[1, 2, "group", first, "本編の話", "", 1]],
    }
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, first, "story", "text", "scripts/first.txt",
            b"message,Alice,First.,,,chara_1\n",
        ),
        _write_index_file(
            generation_root, second, "story", "text", "scripts/second.txt",
            b"message,Alice,Second.,,,chara_1\n",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0011",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    stories = {story["key"]: story for story in catalog["stories"]}

    assert set(stories) == {first, second}
    assert stories[second]["title"] == stories[first]["title"] == "本編の話"
    assert stories[second]["series"] == stories[first]["series"] == "main"
    assert (stories[first]["part"], stories[first]["parts"]) == (1, 2)
    assert (stories[second]["part"], stories[second]["parts"]) == (2, 2)
    assert stories[second]["playable"] is True
    program = json.loads(payloads[f"stories/{second}.json"])
    assert program["story_key"] == second
    assert program["events"][0] == ["m", "Alice", "Second.", "chara_1"]


def test_build_derived_resolves_official_subimage_path(tmp_path):
    """``Novel/SubImage/*.png`` 按背景条目解析，不再报缺图。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    sub_key = (
        "Assets/Project/LazyAssets/General/Novel/SubImage/SubImage_10600020101_01.png"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            (
                "subimage,Novel/SubImage/SubImage_10600020101_01,sub,0,BACK,0,FRONT\n"
                "message,Alice,Hi.,,,chara_1\n"
            ).encode("utf-8"),
        ),
        _write_index_file(
            generation_root, sub_key, "bg", "texture", "assets/sub.png", b"png-sub"
        ),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0012",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])
    command = next(item for item in program["commands"] if item["op"] == "subimage")

    assert command["resource"] == "assets/sub.png"
    assert program["missing"] == []


def test_build_derived_resolves_ingame_bgm_cue(tmp_path):
    """``bgm0011`` 属 workunit_ingame_bgm，采到后应换成代际内路径，不再报缺曲。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            (
                "bgmplay,bgmtag1_1,bgm0011,1\n"
                "message,Alice,Hi.,,,chara_1\n"
            ).encode("utf-8"),
        ),
        _write_index_file(
            generation_root, INGAME_BGM_KEY, "bgm", "audio", "assets/bgm/abc/bgm0011.m4a",
            b"ftypxxxx",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0013",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])
    command = next(item for item in program["commands"] if item["op"] == "bgmplay")

    assert command["audio"] == "assets/bgm/abc/bgm0011.m4a"
    entry = catalog["stories"][0]
    assert not any("bgm0011" in item for item in entry["missing"])
    assert entry["playable"] is True, entry.get("blockers")


def test_build_derived_keeps_async_pixel_object_commands_out_of_ignored(tmp_path):
    """``asyncdotobjectrotate``/``asyncdotobjectskilltrigger`` 归一后要能编译。"""
    script = (
        "objectload,chara_1,CHARA,100100100G,Alice\n"
        "asyncdotobjectrotate,chara_1,0.1,45,LinearTarget,CONT,1\n"
        "asyncdotobjectskilltrigger,chara_1,Skill003\n"
        "message,Alice,Hi.,,,chara_1\n"
    )
    catalog, program = _build(tmp_path, _tables(), script, generation="g0014")

    ops = [command["op"] for command in program["commands"]]
    assert "dotobjectrotate" in ops
    assert "dotobjectskilltrigger" in ops
    assert program["ignored"] == []
    assert catalog["stories"][0]["playable"] is True


def test_build_derived_blocks_duplicate_story_scripts(tmp_path):
    """同一剧情键出现两份脚本时仍拒绝播放，避免静默挑一份。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            b"message,Alice,First.,,,\n",
        ),
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story-copy.txt",
            b"message,Alice,Other.,,,\n",
        ),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0007",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )
    catalog = json.loads(module.build_derived(index, generation_root)["catalog.json"])

    assert catalog["stories"][0]["playable"] is False
    assert any("歧义" in blocker for blocker in catalog["stories"][0]["blockers"])

SE_KEY = (
    "general-sound-cri_assets_assets_project_lazyassets_general_sound_cri_pc_"
    "workunit_novel_se_se4800018.acb_5e13310921e440ea2274daf44d9bf3d6.bundle"
)
#: 下载计划实际用的是资源路径键（bundle 键会被当作打包定位符跳过）。
SE_ASSET_KEY = "Assets/Project/LazyAssets/General/Sound/Cri/PC/workunit_novel_se/se4800018.acb"
BGM_KEY = SE_KEY.replace("workunit_novel_se_se4800018", "workunit_novel_bgm_bgm0024")
OUTGAME_SE_KEY = SE_KEY.replace("workunit_novel_se_se4800018", "workunit_outgame_se_se1000001")
INGAME_SE_KEY = "workunit_ingame_se/ba_asslt_test.acb"
INGAME_BGM_KEY = "workunit_ingame_bgm/bgm0011.acb"
VOICE_KEY = SE_KEY.replace(
    "workunit_novel_se_se4800018",
    "workunit_novel_voice/chara/chara_100401000/hmr_10040100012",
)
BGV_KEY = SE_KEY.replace(
    "workunit_novel_se_se4800018",
    "workunit_novel_r18_backgroundvoice/chara/chara_100401000/hmr_10040100012_bgv",
)


def test_classify_treats_story_se_acb_as_audio(tmp_path):
    """剧情音效的 ACB 归到 se/audio，才进得了下载计划与导出。"""
    module = _custom_module(tmp_path, _tables())

    for key in (SE_KEY, SE_ASSET_KEY):
        found = module.classify(key)
        assert found is not None, key
        assert found["kind"] == "se"
        assert found["section"] == "sound-se"
        assert found["role"] == "audio"


def test_classify_plans_story_audio_groups_and_leaves_outgame_se(tmp_path):
    """BGM、语音、背景语音的 ACB 各自归类；界面音效仍不进剧情。"""
    module = _custom_module(tmp_path, _tables())

    expected = (
        (SE_KEY, "se", "sound-se"),
        (BGM_KEY, "bgm", "sound-bgm"),
        (VOICE_KEY, "voice", "sound-voice"),
        (BGV_KEY, "bgv", "sound-bgv"),
    )
    for key, kind, section in expected:
        found = module.classify(key)
        assert found is not None, key
        assert found["kind"] == kind
        assert found["section"] == section
        assert found["role"] == "audio"

    assert module.classify(OUTGAME_SE_KEY) is None


CHARACTER_VOICE_KEY = (
    "Assets/Project/LazyAssets/General/Sound/Cri/PC/"
    "workunit_outgame_voice/charavoice/outv_100401000.acb"
)


def test_classify_marks_character_voice_as_roster_audio(tmp_path):
    """角色语音 ACB 归 voice/character-voice，与剧情语音共用音频导出。"""
    module = _custom_module(tmp_path, _tables())

    found = module.classify(CHARACTER_VOICE_KEY)

    assert found is not None
    assert found["kind"] == "voice"
    assert found["section"] == "character-voice"
    assert found["role"] == "audio"


def test_audio_index_skips_character_voice_cues():
    """角色语音的通用 cue 名不能顶掉剧情音频表里的同名条目。"""
    from games.dotabyss.module import _audio_index

    entries = [
        {
            "key": CHARACTER_VOICE_KEY,
            "kind": "voice",
            "files": [{"role": "audio", "path": "assets/voice/1/obtain.m4a"}],
        },
        {
            "key": "workunit_novel_voice/chara/chara_100401000/hmn_10040100001.acb",
            "kind": "voice",
            "files": [{"role": "audio", "path": "assets/voice/2/vc_10040100001_001_01.m4a"}],
        },
    ]

    index = _audio_index(entries)

    assert "obtain" not in index
    assert index["vc_10040100001_001_01"] == "assets/voice/2/vc_10040100001_001_01.m4a"


def test_bundle_closure_carries_remote_awb():
    """BGM 的 AWB 依赖要带进下载计划，且不能记成未解析。"""
    from games.dotabyss.catalog import (
        REMOTE_LOAD_PATH_PREFIX,
        BundleRecord,
        Catalog,
        Location,
    )
    from games.dotabyss.module import _bundle_closure

    md5_hex = hashlib.md5(b"bgm").hexdigest()
    bundle = (
        "general-sound-cri_assets_assets_project_lazyassets_general_sound_cri_pc_"
        f"workunit_novel_bgm_bgm0024.acb_{md5_hex}.bundle"
    )
    awb_path = (
        "general-sound-cri_assets_assets/project/lazyassets/general/sound/cri/pc/"
        f"workunit_novel_bgm/bgm0024.awb_{md5_hex}"
    )
    locations = {
        1: Location(1, "bgm", "bgm", "provider", "type", (2, 3), 0),
        2: Location(2, bundle, bundle, "provider", "type", (), 0),
        3: Location(
            3, awb_path, f"{REMOTE_LOAD_PATH_PREFIX}/{awb_path}",
            "CriWare.Assets.CriResourceProvider", "type", (), 0,
        ),
    }
    catalog = Catalog(
        version=2,
        locations=locations,
        key_locations={"bgm": [1]},
        bundle_records={bundle: BundleRecord(bundle, md5_hex, "0" * 32)},
    )

    refs, issues = _bundle_closure(catalog, [1], "https://cdn.example/aa/")

    assert [ref.name for ref in refs] == [bundle, awb_path]
    assert refs[1].url == "https://cdn.example/aa/" + awb_path
    assert issues == []


def test_bundle_closure_carries_webgl_awb_with_bundle_suffix():
    """WebGL 目录的 AWB 以 ``.awb_<hash>.bundle`` 登记，仍要带进下载计划。"""
    from games.dotabyss.catalog import (
        REMOTE_LOAD_PATH_PREFIX,
        BundleRecord,
        Catalog,
        Location,
    )
    from games.dotabyss.module import _bundle_closure

    md5_hex = hashlib.md5(b"webgl-bgm").hexdigest()
    bundle = (
        "general-sound-cri_assets_assets_project_lazyassets_general_sound_cri_webgl_"
        f"workunit_novel_bgm_bgm0051.acb_{md5_hex}.bundle"
    )
    awb_path = (
        "general-sound-cri_assets_assets/project/lazyassets/general/sound/cri/webgl/"
        f"workunit_novel_bgm/bgm0051.awb_{md5_hex}.bundle"
    )
    locations = {
        1: Location(1, "bgm", "bgm", "provider", "type", (2, 3), 0),
        2: Location(2, bundle, bundle, "provider", "type", (), 0),
        3: Location(
            3, awb_path, f"{REMOTE_LOAD_PATH_PREFIX}/{awb_path}",
            "CriWare.Assets.CriResourceProvider", "type", (), 0,
        ),
    }
    catalog = Catalog(
        version=2,
        locations=locations,
        key_locations={"bgm": [1]},
        bundle_records={bundle: BundleRecord(bundle, md5_hex, "0" * 32)},
    )

    refs, issues = _bundle_closure(catalog, [1], "https://cdn.example/aa/")

    assert [ref.name for ref in refs] == [bundle, awb_path]
    assert refs[1].url == "https://cdn.example/aa/" + awb_path
    assert issues == []


def test_audio_index_includes_bgm_voice_and_bgv(tmp_path):
    """派生编译要能按 cue 名查到 BGM、语音与背景语音。"""
    from games.dotabyss.module import _audio_index

    def entry(kind, *names):
        return {
            "kind": kind,
            "files": [
                {"role": "audio", "path": f"assets/{kind}/{index}/{name}.m4a"}
                for index, name in enumerate(names)
            ],
        }

    index = _audio_index([
        entry("bgm", "bgm0024"),
        entry("voice", "vc_10010100012_001_01"),
        entry("bgv", "bgv_10010100012_001_01"),
        entry("se", "se4800018"),
        entry("icon", "not-audio"),
    ])

    assert index["bgm0024"] == "assets/bgm/0/bgm0024.m4a"
    assert index["vc_10010100012_001_01"].endswith(".m4a")
    assert index["bgv_10010100012_001_01"].endswith(".m4a")
    assert index["se4800018"].endswith(".m4a")
    assert "not-audio" not in index


def test_build_derived_reports_voice_missing_only_for_collected_banks(tmp_path):
    """语音按 bank 判定：只给已采集 bank 的缺口报缺件，没采的 bank 不逐条刷屏。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    script = (
        "message,Alice,Hello.,401301000,vc_10010100012_001_01,chara_1\n"
        "message,Alice,Second.,401301000,vc_10010100012_002_01,chara_1\n"
        "message,Alice,Other.,401301000,vc_10010100099_001_01,chara_1\n"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_index_file(
            generation_root, VOICE_KEY, "voice", "audio",
            "assets/voice/abc/vc_10010100012_001_01.wav", b"RIFFxxxx",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0008",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])

    assert program["commands"][0]["voice"] == "assets/voice/abc/vc_10010100012_001_01.wav"
    story = catalog["stories"][0]
    missing = story["missing"]
    # 已采集的那套 bank 缺第二句，要报；另一套 bank 整包没采，不报。
    assert "语音:vc_10010100012_002_01" in missing
    assert not any("10010100099" in item for item in missing)
    # 缺的只是语音：文字与画面能播放，不能把整章标成受阻。
    assert story["playable"] is True
    assert story["blockers"] == []


def test_build_derived_resolves_story_sound_effects_and_reports_missing_cues(tmp_path):
    """asyncseplay 查到 WAV 就生成 se 事件，查不到的真实 cue 必须记入 missing。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        "asyncseplay,setag1_1,se4800018,0,1,CONT,0\n"
        "message,Alice,Again.,,,chara_1\n"
        "asyncseplay,setag1_1,SE_DUMMY,0,1,CONT,0\n"
        "asyncseplay,setag1_1,se9999999,0,1,CONT,0\n"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_index_file(
            generation_root, SE_KEY, "se", "audio", "assets/se/abc/se4800018.wav",
            b"RIFFxxxx",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0008",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])

    assert program["events"][1] == ["se", "assets/se/abc/se4800018.wav"]
    assert "音效:se9999999" in catalog["stories"][0]["missing"]
    assert not any("SE_DUMMY" in item for item in catalog["stories"][0]["missing"])
    # 占位 cue 不是缺件，也不是未实现：既不进 missing，也不进 ignored。
    assert program["ignored"] == []
    assert catalog["stories"][0]["playable"] is True
    assert catalog["stories"][0]["blockers"] == []


def test_build_derived_resolves_ingame_sound_effects_without_counting_ignored(tmp_path):
    """asyncseplayIngame 的 cue 在第四个参数；查到音频要生成 se，查不到不记未实现。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        "asyncseplayIngame,setag1_1,ene_test,ba_asslt_test,0,1,CONT,0\n"
        "asyncseplayIngame,setag1_1,ene_test,ba_missing_01,0,1,CONT,0\n"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_index_file(
            generation_root, INGAME_SE_KEY, "se", "audio", "assets/se/abc/ba_asslt_test.wav",
            b"RIFFxxxx",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0008",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])

    assert program["events"][1] == ["se", "assets/se/abc/ba_asslt_test.wav"]
    # 游戏内音效没采到时不能逐条报缺件，也不能一直算成未实现。
    assert program["ignored"] == []
    assert not any("ba_missing_01" in item for item in catalog["stories"][0]["missing"])
    assert catalog["stories"][0]["playable"] is True


def test_build_derived_treats_bgm_off_as_stop_not_missing(tmp_path):
    """``bgmplay`` 里的 BGM_OFF 是停乐标记，要转成 bgmstop，不能记成缺曲。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        "bgmplay,bgmtag1_1,bgm0024,1\n"
        "bgmplay,bgmtag1_1,BGM_OFF,0.5\n"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_index_file(
            generation_root, BGM_KEY, "bgm", "audio", "assets/bgm/abc/bgm0024.wav",
            b"RIFFxxxx",
        ),
        *_assets(generation_root),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0008",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])
    commands = program["commands"]

    assert commands[1]["op"] == "bgmplay"
    assert commands[1]["audio"] == "assets/bgm/abc/bgm0024.wav"
    assert commands[2]["op"] == "bgmstop"
    assert commands[2]["args"] == ["bgmtag1_1", "0.5"]
    assert catalog["stories"][0]["missing"] == []


def _write_multi_file_entry(root, key, kind, files):
    """写入一个含多份文件的索引条目（立绘的合成图与分层图）。"""
    records = []
    for index, (role, name, content) in enumerate(files):
        relative = f"assets/{kind}/{index:02d}/{name}"
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        records.append(LibraryFile(
            path=relative,
            role=role,
            bytes=len(content),
            sha256=hashlib.sha256(content).hexdigest(),
        ))
    return IndexEntry(
        key=key,
        kind=kind,
        group="synthetic",
        tags=[],
        files=records,
        source_bundles=[],
        depends_on=[],
        complete=True,
        ext={},
    )


def test_build_derived_links_spine_actor_without_portrait_missing(tmp_path):
    """剧情角色可使用完整 Spine 文件组，不伪装成整身立绘。"""
    from io import BytesIO

    from PIL import Image

    tables = _tables()
    tables["m_character_skins"] = [
        [10, 1, "", "", "Default", "", "", "", "", "", "", "300101000G", "bg_001"]
    ]
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    spine_key = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit300101000/Prefabs/Chara300101000.prefab"
    )
    image_buffer = BytesIO()
    Image.new("RGBA", (2, 2), (10, 20, 30, 255)).save(image_buffer, format="PNG")
    image_bytes = image_buffer.getvalue()
    script = (
        "charaload,chara_1,300101000,Alice\n"
        "objectload,chara_2,CHARA,300101000,Alice\n"
        "message,Alice,Hello.,,,chara_1\n"
    )
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_multi_file_entry(generation_root, spine_key, "spine", [
            ("skel", "Chara300101000.skel", b"skel"),
            ("atlas", "Chara300101000.atlas", b"atlas"),
            ("texture", "SpineSD.png", image_bytes),
        ]),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0021",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])
    catalog = json.loads(payloads["catalog.json"])
    actor = program["actors"]["chara_1"]
    story = catalog["stories"][0]

    assert actor["resource_key"] == spine_key
    assert actor["spine"] == {
        "skel": "assets/spine/00/Chara300101000.skel",
        "atlas": "assets/spine/01/Chara300101000.atlas",
        "images": ["assets/spine/02/SpineSD.png"],
    }
    assert "file" not in actor
    assert program["actors"]["chara_2"]["resource_key"] == spine_key
    assert program["actors"]["chara_2"]["spine"] == actor["spine"]
    assert not any(item.startswith("立绘:") for item in program["missing"])
    assert all("portrait_key" not in character for character in catalog["characters"])
    assert story["blockers"] == []
    assert story["missing"] == []


def _portrait_layer_png(name, order, x, y, width, height, active=True):
    """构造一张带图层元数据的小 PNG。"""
    from PIL import Image

    from games.dotabyss.portraits import PortraitLayer, _encode_layer

    layer = PortraitLayer(order, name, x, y, width, height, active)
    return _encode_layer(Image.new("RGBA", (width, height)), layer)


def test_export_bundle_emits_composite_and_layers(monkeypatch):
    """立绘导出：合成图占唯一 texture，分层图用 image 角色。"""
    import games.dotabyss.portraits as portraits
    from games.dotabyss import DotabyssModule
    from games.dotabyss.portraits import PortraitExport, PortraitLayer

    layers = (
        (PortraitLayer(0, "Pose/Body", -5.0, -5.0, 10, 10, True), b"png-body"),
        (PortraitLayer(1, "Pose/Body/FaceContent/Normal", -1.0, -1.0, 2, 2, True), b"png-face"),
    )
    monkeypatch.setattr(
        portraits, "export_portrait",
        lambda raw: PortraitExport(b"png-composite", layers, 10.0),
    )
    key = PORTRAIT_KEY
    result = DotabyssModule().export_bundle(b"bundle", [{"key": key, "role": "texture"}])

    assert [(role, name) for _key, role, name, _data in result.files] == [
        ("texture", "CharaStand100100100G.png"),
        ("image", "Pose_Body.png"),
        ("image", "Pose_Body_FaceContent_Normal.png"),
    ]
    assert result.failures == []


def test_export_bundle_falls_back_to_composite_when_layering_fails(monkeypatch):
    """分层失败时仍导出合成图，角色可上台；合成也失败才记缺失。"""
    import games.dotabyss.portraits as portraits
    from games.dotabyss import DotabyssModule
    from games.dotabyss.portraits import PortraitError

    def broken(raw):
        raise PortraitError("图层读取失败")

    monkeypatch.setattr(portraits, "export_portrait", broken)
    monkeypatch.setattr(portraits, "render_portrait", lambda raw: b"png-fallback")

    result = DotabyssModule().export_bundle(
        b"bundle", [{"key": PORTRAIT_KEY, "role": "texture"}]
    )
    assert [(role, name) for _key, role, name, _data in result.files] == [
        ("texture", "CharaStand100100100G.png"),
    ]
    assert result.failures == []

    monkeypatch.setattr(portraits, "render_portrait", broken)
    failed = DotabyssModule().export_bundle(
        b"bundle", [{"key": PORTRAIT_KEY, "role": "texture"}]
    )
    assert failed.files == []
    assert failed.failures and "图层读取失败" in failed.failures[0]


def test_build_derived_writes_portrait_scene_and_links_actor(tmp_path):
    """带分层图的立绘生成场景文档，剧情 actors 指到该文档。"""
    module = _custom_module(tmp_path, _tables())
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    script = "charaload,chara_1,100100100G,Alice\nmessage,Alice,Hello.,,,chara_1\n"
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_multi_file_entry(generation_root, PORTRAIT_KEY, "charastand", [
            ("texture", "CharaStand100100100G.png", b"png-composite"),
            ("image", "Pose_Body.png", _portrait_layer_png("Pose/Body", 0, -50.0, -100.0, 100, 200)),
            ("image", "Pose_Body_FaceContent_Normal.png", _portrait_layer_png(
                "Pose/Body/FaceContent/Normal", 1, -10.0, -10.0, 20, 20,
            )),
            ("image", "Pose_Body_FaceContent_Happy.png", _portrait_layer_png(
                "Pose/Body/FaceContent/Happy", 2, -10.0, -10.0, 20, 20, False,
            )),
        ]),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0013",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    scenes = [path for path in payloads if path.startswith("portraits/")]
    assert len(scenes) == 1
    scene = json.loads(payloads[scenes[0]])
    assert scene["format"] == "dotabyss-portrait"
    assert scene["version"] == 1
    assert scene["generation"] == "g0013"
    assert scene["source"] == {"asset_version": "123", "catalog_hash": "a" * 64}
    assert scene["source_mode"] == "offline_snapshot"
    assert (scene["width"], scene["height"]) == (100, 200)
    assert [layer["name"] for layer in scene["layers"]] == [
        "Pose/Body", "Pose/Body/FaceContent/Normal", "Pose/Body/FaceContent/Happy",
    ]
    assert scene["layers"][2]["active"] is False
    assert scene["layers"][0]["file"].startswith("assets/charastand/")

    program = json.loads(payloads[f"stories/{STORY_KEY}.json"])
    assert program["actors"]["chara_1"]["scene"] == scenes[0]
    assert program["actors"]["chara_1"]["file"].endswith("CharaStand100100100G.png")


def test_build_derived_skips_scene_without_layers(tmp_path):
    """只有合成图时不生成场景文档，播放层退回整图。"""
    catalog, program = _build(
        tmp_path, _tables(), "charaload,chara_1,100100100G,Alice\nmessage,Alice,Hi.,,,chara_1\n",
        generation="g0014",
    )

    assert catalog["stories"][0]["playable"] is True
    assert "scene" not in program["actors"]["chara_1"]

def _web_data(files):
    """按 UnityWebData1.0 布局打包若干文件，供客户端数据解析测试使用。"""
    import struct

    encoded = [(name.encode("utf-8"), data) for name, data in files.items()]
    header = 20 + sum(12 + len(name) for name, _ in encoded)
    out = bytearray(b"UnityWebData1.0\0" + struct.pack("<I", header))
    offset = header
    for name, data in encoded:
        out.extend(struct.pack("<III", offset, len(data), len(name)))
        out.extend(name)
        offset += len(data)
    for _, data in encoded:
        out.extend(data)
    return bytes(out)


def test_unity_web_data_reads_named_files_and_rejects_broken_layouts():
    """容器解析按目录表取 data.unity3d；越界、缺文件与坏魔数返回空字节。"""
    from games.dotabyss.module import _unity_web_data

    payload = _web_data({"data.unity3d": b"UNITY", "other": b"X" * 8})
    assert payload.startswith(b"UnityWebData1.0\0")
    assert _unity_web_data(payload) == b"UNITY"

    # 只有别的文件、空字节、旧魔数、头部越界都不能猜出一份数据。
    assert _unity_web_data(_web_data({"other": b"X"})) == b""
    assert _unity_web_data(b"") == b""
    assert _unity_web_data(b"UnityWebData1.0\0") == b""
    bad = bytearray(payload)
    bad[16:20] = (len(bad) + 1).to_bytes(4, "little")
    assert _unity_web_data(bytes(bad)) == b""
    short = bytearray(payload)
    short[16:20] = (10).to_bytes(4, "little")
    assert _unity_web_data(bytes(short)) == b""

    # 目录表声明了超长文件名或目标文件越界时同样拒绝，不切出半截数据。
    import struct

    broken = bytearray(_web_data({"data.unity3d": b"UNITY"}))
    struct.pack_into("<I", broken, 20, 4096)
    struct.pack_into("<I", broken, 28, 4097)
    assert _unity_web_data(bytes(broken)) == b""
    out_of_range = bytearray(_web_data({"data.unity3d": b"UNITY"}))
    struct.pack_into("<I", out_of_range, 20, 1 << 30)
    assert _unity_web_data(bytes(out_of_range)) == b""


class _FakeResponse:
    """最小可用的 urllib 响应替身。"""

    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, limit=-1):
        return self.payload if limit is None or limit < 0 else self.payload[:limit]


class _FakeOpener:
    """记录请求并返回固定响应；异常由构造参数决定。"""

    def __init__(self, payload=None, error=None):
        self.payload = payload
        self.error = error
        self.calls = []

    def open(self, url, timeout=None):
        self.calls.append((url, timeout))
        if self.error is not None:
            raise self.error
        return _FakeResponse(self.payload)


def test_client_resources_prefers_cache_and_only_downloads_when_allowed(tmp_path, monkeypatch):
    """离线只读缓存；允许联网时下载一次并落盘，失败不阻断采集。"""
    from games.dotabyss import module

    cache = tmp_path / "cache"
    assert module._client_resources(cache, allow_network=False) == ()
    cached = cache / "client" / "data.unity3d"
    cached.parent.mkdir(parents=True)
    cached.write_bytes(b"CACHED")
    assert module._client_resources(cache, allow_network=False) == (b"CACHED",)

    # 缓存命中时即使允许联网也不再请求。
    opener = _FakeOpener(_web_data({"data.unity3d": b"FRESH"}))
    monkeypatch.setattr("collector.fetch.tls13_opener", lambda: opener)
    assert module._client_resources(cache, allow_network=True) == (b"CACHED",)
    assert opener.calls == []

    # 无缓存时下载、解容器并落盘；第二次走缓存。
    fresh = tmp_path / "fresh"
    assert module._client_resources(fresh, allow_network=True) == (b"FRESH",)
    assert len(opener.calls) == 1
    assert (fresh / "client" / "data.unity3d").read_bytes() == b"FRESH"
    assert module._client_resources(fresh, allow_network=False) == (b"FRESH",)

    # 传输失败、容器不认识、超过体积上限都返回空元组，不抛给导出流程。
    failing = _FakeOpener(error=OSError("boom"))
    monkeypatch.setattr("collector.fetch.tls13_opener", lambda: failing)
    assert module._client_resources(tmp_path / "fail", allow_network=True) == ()
    assert module._client_resources(tmp_path / "bad", allow_network=True) == ()

    garbage = _FakeOpener(b"not a container")
    monkeypatch.setattr("collector.fetch.tls13_opener", lambda: garbage)
    assert module._client_resources(tmp_path / "garbage", allow_network=True) == ()

    huge = _FakeOpener(b"X" * 32)
    monkeypatch.setattr("collector.fetch.tls13_opener", lambda: huge)
    monkeypatch.setattr(module, "CLIENT_DATA_MAX_BYTES", 16)
    assert module._client_resources(tmp_path / "huge", allow_network=True) == ()

    # 缓存文件超过上限时也不读进内存。
    big = tmp_path / "big"
    target = big / "client" / "data.unity3d"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"Y" * 32)
    monkeypatch.setattr(module, "CLIENT_DATA_MAX_BYTES", 16)
    assert module._client_resources(big, allow_network=False) == ()


def _collect_index(tmp_path, module, **overrides):
    """写一份服务端采集用的最小下载清单。"""
    doc = {
        "game": "dotabyss",
        "catalog_hash": module.catalog_hash,
        "source_asset_version": module.source_asset_version,
        "source_mode": module.source_mode,
    }
    doc.update(overrides)
    path = tmp_path / "collect-index.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def test_build_collect_module_binds_matching_catalog(monkeypatch, tmp_path):
    """服务端采集钩子按清单身份装配模块;身份一致时直接复用快照。"""
    from games.dotabyss import module as dotabyss_module

    doc, module = _snapshot(tmp_path)
    index = _collect_index(tmp_path, module, source_mode="official_cdn")
    calls = {}

    def fake_snapshot(**kwargs):
        calls.update(kwargs)
        return doc, module

    monkeypatch.setattr(dotabyss_module, "load_local_snapshot", fake_snapshot)
    built = module.build_collect_module(
        index_path=index, cache_dir=tmp_path / "cache", cdn="https://cdn.invalid/"
    )
    assert built is module
    assert calls["cdn_base"] == "https://cdn.invalid/"
    assert calls["export_cache_dir"] == tmp_path / "cache"


def test_build_collect_module_uses_parsed_document(monkeypatch, tmp_path):
    """调用方已解析清单时不再读盘,直接用同一份对象。"""
    from games.dotabyss import module as dotabyss_module

    doc, module = _snapshot(tmp_path)
    index = _collect_index(tmp_path, module, source_mode="official_cdn")
    document = json.loads(index.read_text(encoding="utf-8"))
    index.unlink()
    monkeypatch.setattr(
        dotabyss_module, "load_local_snapshot", lambda **kwargs: (doc, module)
    )

    built = module.build_collect_module(
        index_path=index,
        cache_dir=tmp_path / "cache",
        cdn="https://cdn.invalid/",
        document=document,
    )

    assert built is module


def test_build_collect_module_finds_official_catalog_in_cache_subdir(
    monkeypatch, tmp_path,
):
    """公开 catalog 在默认缓存的 catalog/ 子目录时也能装配模块。"""
    from games.dotabyss import module as dotabyss_module

    doc, module = _snapshot(tmp_path)
    catalog_root = tmp_path / "catalog-root"
    catalog_file = catalog_root / "catalog" / "catalog_14334.bin"
    catalog_file.parent.mkdir(parents=True)
    catalog_file.write_bytes(b"catalog")
    index = _collect_index(
        tmp_path, module, source_mode="official_cdn",
        catalog_file="catalog_14334.bin",
    )
    calls = {}

    def fake_snapshot(**kwargs):
        calls.update(kwargs)
        return doc, module

    monkeypatch.setattr(dotabyss_module, "load_local_snapshot", fake_snapshot)
    monkeypatch.setattr(
        core_paths, "default_catalog_cache_root", lambda game: catalog_root,
    )

    built = module.build_collect_module(
        index_path=index, cache_dir=tmp_path / "bundle", cdn="https://cdn.invalid/",
    )

    assert built is module
    assert calls["catalog_path"] == catalog_file


def test_build_collect_module_rejects_mismatched_identity(monkeypatch, tmp_path):
    """本机 catalog 与清单对不上时给可读错误,而不是等第一条包失败。"""
    from games.dotabyss import module as dotabyss_module

    doc, module = _snapshot(tmp_path)
    monkeypatch.setattr(dotabyss_module, "load_local_snapshot", lambda **kwargs: (doc, module))
    index = _collect_index(tmp_path, module, catalog_hash="0" * 64)
    with pytest.raises(ValueError, match="catalog"):
        module.build_collect_module(index_path=index, cache_dir=tmp_path, cdn="")


def test_build_collect_module_rejects_bad_index(tmp_path):
    """清单缺源身份或游戏不对时早失败。"""
    _, module = _snapshot(tmp_path)
    index = tmp_path / "bad-index.json"
    index.write_text(json.dumps({"game": "dotabyss"}), encoding="utf-8")
    with pytest.raises(ValueError, match="源身份"):
        module.build_collect_module(index_path=index, cache_dir=tmp_path, cdn="")
    index.write_text(
        json.dumps({"game": "tskx", "catalog_hash": "a", "source_asset_version": "v"}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="game"):
        module.build_collect_module(index_path=index, cache_dir=tmp_path, cdn="")


def _voice_entry(key, root, cues):
    """写入一个角色语音条目的全部 cue 文件，返回索引条目。"""
    files = []
    for position, code in enumerate(cues):
        content = f"audio-{code}".encode("utf-8")
        relative = f"assets/voice/{position}/{code}.m4a"
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        files.append(LibraryFile(
            path=relative,
            role="audio",
            bytes=len(content),
            sha256=hashlib.sha256(content).hexdigest(),
        ))
    return IndexEntry(
        key=key,
        kind="voice",
        group="synthetic",
        tags=[],
        files=files,
        source_bundles=[],
        depends_on=[],
        complete=True,
        ext={},
    )


def test_build_derived_builds_character_roster_with_skins_and_voice(tmp_path):
    """角色目录覆盖全部主数据角色，皮肤按 G/X 合并，语音按角色落一份 cue 表。"""
    tables = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [
            [10, 1, 1, 1, "Base", "", "", 0, 0, 0, 0, "100100100G", "bg"],
            [11, 1, 2, 1, "Work", "", "", 0, 0, 0, 0, "100100100X", "bg"],
            [12, 1, 1, 2, "Summer", "", "", 0, 0, 0, 0, "100100101G", "bg"],
        ],
    }
    module = _custom_module(tmp_path, tables)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    x_key = PORTRAIT_KEY.replace("/G/", "/X/").replace("100100100G", "100100100X")
    summer_key = PORTRAIT_KEY.replace("100100100G", "100100101G")
    icon_key = "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/Common_CharaIcon_M_100100100G.png"
    entries = [
        _write_index_file(
            generation_root, PORTRAIT_KEY, "charastand", "texture", "assets/chara_g.png", b"png-g"
        ),
        _write_index_file(
            generation_root, x_key, "charastand", "texture", "assets/chara_x.png", b"png-x"
        ),
        _write_index_file(
            generation_root, summer_key, "charastand", "texture", "assets/chara_s.png", b"png-s"
        ),
        _write_index_file(
            generation_root, icon_key, "icon", "texture", "assets/icon_g.png", b"png-icon"
        ),
        _voice_entry(
            CHARACTER_VOICE_KEY.replace("100401000", "100100100"),
            generation_root,
            ["obtain", "touch_voice_01", "battle_victory", "brothel_reward_01"],
        ),
    ]
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )

    payloads = module.build_derived(index, generation_root)
    catalog = json.loads(payloads["catalog.json"])

    assert catalog["characters"] == []
    assert [item["id"] for item in catalog["roster"]] == ["1"]
    hero = catalog["roster"][0]
    assert hero["name"] == "Alice"
    assert hero["art_id"] == "100100100"
    assert [skin["art_id"] for skin in hero["skins"]] == ["100100100", "100100101"]
    base = hero["skins"][0]
    assert base["label"] == "Base"
    assert set(base["variants"]) == {"G", "X"}
    assert base["variants"]["G"]["image"] == "assets/chara_g.png"
    assert base["variants"]["X"]["image"] == "assets/chara_x.png"
    assert base["variants"]["G"]["icon"] == "assets/icon_g.png"
    # 没有分层 PNG 元数据时不编造场景，界面退回合成图。
    assert base["variants"]["G"]["scene"] is None
    assert set(hero["skins"][1]["variants"]) == {"G"}
    assert hero["voice"] == {"path": "voices/1.json", "count": 4}

    voice = json.loads(payloads["voices/1.json"])
    assert voice["format"] == "dotabyss-character-voice"
    assert voice["character_id"] == "1"
    assert [cue["code"] for cue in voice["cues"]] == [
        "obtain", "touch_voice_01", "battle_victory", "brothel_reward_01",
    ]
    assert [cue["group"] for cue in voice["cues"]] == [
        "daily", "touch", "battle", "tavern",
    ]
    assert [cue["label"] for cue in voice["cues"]] == [
        "获得", "触摸 1", "战斗胜利", "酒馆报酬 1",
    ]
    assert voice["cues"][0]["path"] == "assets/voice/0/obtain.m4a"


def test_voice_labels_cover_numbered_and_unknown_cues():
    """编号 cue 拼前缀标签，未登记的 cue 保留原名，不编造中文。"""
    from games.dotabyss.module import _voice_label

    assert _voice_label("cast_detail_02") == "角色介绍 2"
    assert _voice_label("affection_up_03") == "好感度提升 3"
    assert _voice_label("brand_new_cue") == "brand_new_cue"


def test_live2d_models_group_by_nine_digit_art():
    """动态模型按九位立绘 id 归组，尾段序号不影响归属。"""
    from games.dotabyss.module import _models_by_art

    grouped = _models_by_art({
        "l2d_10040100022": "live2d/b.json",
        "l2d_10040100012": "live2d/a.json",
        "l2d_9999011002": "live2d/c.json",
        "not_a_model": "live2d/d.json",
    })

    assert [item["id"] for item in grouped["100401000"]] == [
        "l2d_10040100012", "l2d_10040100022",
    ]
    assert grouped["999901100"] == [{"id": "l2d_9999011002", "path": "live2d/c.json"}]
    assert "not_a_model" not in grouped


def test_official_catalog_roster_keeps_unknown_skin_id_null(tmp_path):
    """官方目录补充的衣装没有主数据 skin_id，写 null 而不是字符串 art id。"""
    from games.dotabyss.module import _official_catalog_roster

    entries = [{
        "key": "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/Common_CharaIcon_M_108701000G.png",
        "kind": "icon",
    }]
    roster = _official_catalog_roster(entries, tmp_path, [])
    assert roster[0]["id"] == "108701000"
    assert roster[0]["skins"][0]["skin_id"] is None
    assert roster[0]["skins"][0]["art_id"] == "108701000"
    assert roster[0]["skins"][0]["order"] == 1

    previous = [{
        "id": "108701000",
        "name": "旧名",
        "art_id": "108701000",
        "skins": [],
        "live2d": [],
        "voice": None,
    }]
    supplemented = _official_catalog_roster(entries, tmp_path, previous)
    assert supplemented[0]["skins"][0]["skin_id"] is None


def test_official_catalog_roster_links_downloaded_stand_and_scene(tmp_path):
    """官方目录补充的立绘要关联实际纹理与分层场景,不能只剩图标。"""
    from games.dotabyss.module import _official_catalog_roster

    texture = tmp_path / "assets" / "charastand" / "stand.png"
    texture.parent.mkdir(parents=True)
    texture.write_bytes(b"png")
    key = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
        "CharaStand111801001G.prefab"
    )
    icon = (
        "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
        "Common_CharaIcon_M_111801001G.png"
    )
    entries = [
        {
            "key": key,
            "kind": "charastand",
            "group": "CharaStand111801001G",
            "complete": True,
            "closure_issues": [],
            "files": [{
                "path": "assets/charastand/stand.png",
                "role": "texture",
                "bytes": 3,
                "sha256": "a" * 64,
            }],
        },
        {"key": icon, "kind": "icon"},
    ]

    roster = _official_catalog_roster(
        entries, tmp_path, [], portrait_scenes={key: "portraits/x.json"},
    )

    variant = roster[0]["skins"][0]["variants"]["G"]
    assert variant["image"] == "assets/charastand/stand.png"
    assert variant["scene"] == "portraits/x.json"


def test_dedupe_roster_drops_masterdata_row_covered_by_official_family():
    """同一人物七位主数据行与九位官方家族行并存时只留官方行,无官方基行时保留主数据行。"""
    from games.dotabyss.module import _dedupe_roster_by_official_family

    roster = [
        {
            "id": "1300065",
            "art_id": "111801000",
            "skins": [{"art_id": "111801000"}, {"art_id": "111801001"}],
        },
        {"id": "111801000", "art_id": "111801000", "skins": [{"art_id": "111801000"}]},
        {"id": "111801001", "art_id": "111801001", "skins": [{"art_id": "111801001"}]},
        {"id": "1100001", "art_id": "100401000", "skins": [{"art_id": "100401000"}]},
    ]
    result = _dedupe_roster_by_official_family(roster)
    assert [row["id"] for row in result] == ["111801000", "111801001", "1100001"]

    # 主数据行没有 skins 时,自身的 art_id 也足以认出被官方行覆盖。
    bare = [
        {"id": "1300066", "art_id": "111901000", "skins": []},
        {"id": "111901000", "art_id": "111901000", "skins": []},
    ]
    assert [row["id"] for row in _dedupe_roster_by_official_family(bare)] == ["111901000"]


def test_plan_delete_uses_existing_roster_base_for_character_family(tmp_path):
    """角色删除只按 roster 里真实存在的 ...000 根归并家族成员。"""
    from games.dotabyss.module import _plan_delete

    roster = [
        {
            "id": "111801000", "art_id": "111801000",
            "skins": [{"art_id": "111801000"}, {"art_id": "111801001"}],
        },
        {"id": "111801001", "art_id": "111801001", "skins": [{"art_id": "111801001"}]},
        {"id": "116501001", "art_id": "116501001", "skins": [{"art_id": "116501001"}]},
        {"id": "116501002", "art_id": "116501002", "skins": [{"art_id": "116501002"}]},
    ]
    story_keys = ["hmn_11180100001", "hmn_11180100101", "hmn_11650100101", "hmn_11650100201"]
    entries = [
        {"key": "CharaStand111801000G.prefab", "kind": "charastand"},
        {"key": "CharaStand111801001G.prefab", "kind": "charastand"},
        {"key": "CharaStand116501001G.prefab", "kind": "charastand"},
        {"key": "CharaStand116501002G.prefab", "kind": "charastand"},
        *({"key": key, "kind": "story", "group": key} for key in story_keys),
    ]
    index = GenerationIndex(
        1, "dotabyss", "g0001", SourceRef("v1", "catalog"),
        [IndexEntry.from_dict({
            "key": item["key"], "kind": item["kind"], "group": item.get("group", "g"),
            "tags": [], "files": [], "source_bundles": [], "depends_on": [],
            "complete": False, "ext": {},
        }) for item in entries],
    )
    catalog = {
        "roster": roster,
        "characters": [],
        "stories": [
            {"key": key, "character_id": key.split("_")[1][:-2]}
            for key in story_keys
        ],
    }

    plan = _plan_delete(["111801000"], [], index, catalog, None, generation_root=tmp_path)

    assert "CharaStand111801000G.prefab" in plan["keys"]
    assert "CharaStand111801001G.prefab" in plan["keys"]
    assert "CharaStand116501001G.prefab" not in plan["keys"]
    assert "CharaStand116501002G.prefab" not in plan["keys"]
    assert "hmn_11180100001" in plan["story_keys"]
    assert "hmn_11180100101" in plan["story_keys"]
    assert "hmn_11650100101" not in plan["story_keys"]


def test_plan_delete_story_removes_tavern_episode_segments_and_their_groups(tmp_path):
    """酒馆单集按中段选择时删除三段脚本及各自语音组，不碰相邻单集。"""
    from games.dotabyss.module import _plan_delete

    selected = "hmr_11650100112"
    segments = ["hmr_11650100111", selected, "hmr_11650100113"]
    adjacent = "hmr_11650100121"
    selected_normal = "hmn_11650100101"
    prefix_similar = "hmn_116501001010"
    entries = [
        {"key": key, "kind": "story", "group": key}
        for key in [*segments, adjacent, selected_normal, prefix_similar]
    ]
    entries.extend(
        {"key": f"voice-{index}", "kind": "voice", "group": key}
        for index, key in enumerate(segments)
    )
    entries.extend(
        {"key": f"bgv-{index}", "kind": "bgv", "group": f"{key}_bgv"}
        for index, key in enumerate(segments)
    )
    index = GenerationIndex(
        1, "dotabyss", "g0001", SourceRef("v1", "catalog"),
        [IndexEntry.from_dict({
            "key": item["key"], "kind": item["kind"], "group": item["group"],
            "tags": [], "files": [], "source_bundles": [], "depends_on": [],
            "complete": False, "ext": {},
        }) for item in entries],
    )
    catalog = {
        "roster": [],
        "characters": [],
        "stories": [{"key": key} for key in [*segments, adjacent, selected_normal, prefix_similar]],
    }

    plan = _plan_delete(
        [], [selected, selected_normal], index, catalog, None, generation_root=tmp_path
    )

    assert set(segments).issubset(plan["story_keys"])
    assert adjacent not in plan["story_keys"]
    assert selected_normal in plan["story_keys"]
    assert prefix_similar not in plan["story_keys"]
    assert {f"voice-{index}" for index in range(3)}.issubset(plan["keys"])
    assert {f"bgv-{index}" for index in range(3)}.issubset(plan["keys"])
    assert adjacent not in plan["keys"]
    assert prefix_similar not in plan["keys"]

    from games.dotabyss.module import _filter_delete_artifacts, _filter_delete_overlay

    filtered = _filter_delete_artifacts({
        "catalog.json": json.dumps(catalog).encode("utf-8"),
        **{f"stories/{key}.json": b"{}" for key in [*segments, adjacent, selected_normal, prefix_similar]},
    }, plan)
    filtered_catalog = json.loads(filtered["catalog.json"])
    # 主目录保留剧情行：删掉的单集仍显示为未下载，可以重新下载。
    assert [row["key"] for row in filtered_catalog["stories"]] == [
        *segments, adjacent, selected_normal, prefix_similar,
    ]
    assert f"stories/{adjacent}.json" in filtered
    assert f"stories/{prefix_similar}.json" in filtered
    assert not any(f"stories/{key}.json" in filtered for key in [*segments, selected_normal])

    overlay = _filter_delete_overlay({
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "entries": [{"key": key} for key in [*plan["keys"], adjacent, prefix_similar]],
        "catalog": {"stories": catalog["stories"], "roster": [], "characters": []},
    }, plan)
    assert overlay is not None
    assert {row["key"] for row in overlay["entries"]} == {adjacent, prefix_similar}
    assert {row["key"] for row in overlay["catalog"]["stories"]} == {
        adjacent, prefix_similar,
    }


def test_safe_generation_path_reuses_resolved_paths(tmp_path):
    """同一路径重复解析命中缓存，不再重复 realpath。"""
    from games.dotabyss.module import (
        _resolved_generation_file,
        _resolved_generation_root,
        _safe_generation_path,
    )

    root = tmp_path / "generation"
    (root / "assets").mkdir(parents=True)
    (root / "assets" / "a.png").write_bytes(b"x")
    _resolved_generation_root.cache_clear()
    _resolved_generation_file.cache_clear()

    first = _safe_generation_path(root, "assets/a.png")
    second = _safe_generation_path(root, "assets/a.png")

    assert first == second == (root / "assets" / "a.png").resolve()
    assert _resolved_generation_root.cache_info().misses == 1
    assert _resolved_generation_file.cache_info().hits == 1


def test_safe_generation_path_rejects_escaping_paths(tmp_path):
    """绝对路径、反斜杠与 .. 不得解析到代际根外。"""
    from games.dotabyss.module import _safe_generation_path

    root = tmp_path / "generation"
    root.mkdir()
    assert _safe_generation_path(root, "../outside.png") is None
    assert _safe_generation_path(root, "/etc/passwd") is None
    assert _safe_generation_path(root, "assets\\a.png") is None
    assert _safe_generation_path(root, 42) is None


def test_find_material_key_prefers_g_variant_on_ambiguity(tmp_path):
    """同一素材的 G/X 两个变体同时命中时优先常规 G 变体。"""
    from games.dotabyss.module import _find_material_key

    (tmp_path / "layer.png").write_bytes(b"png")

    def art(key):
        return IndexEntry(
            key=key,
            kind="charastand",
            group="CharaStand111501000",
            tags=[],
            files=[LibraryFile("layer.png", "texture", 3, "0" * 64)],
            source_bundles=[],
            depends_on=[],
            complete=True,
            ext={},
        )

    entries = [
        art("Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand111501000G.prefab"),
        art("Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/X/CharaStand111501000X.prefab"),
    ]
    assert _find_material_key(entries, tmp_path, "111501000", {"charastand"}) == entries[0].key


def test_merge_duplicate_characters_prefers_referenced_and_usable():
    """同名角色只留一行：优先剧情引用，其次立绘可用。"""
    from games.dotabyss.module import _merge_duplicate_characters

    characters = {
        "1300067": {
            "id": "1300067", "name": "チィ",
            "portrait_key": "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand111501000G.prefab",
        },
        "111501000": {
            "id": "111501000", "name": "チィ",
            "portrait_key": "missing/character/111501000/portrait",
        },
        "999": {"id": "999", "name": "唯一", "portrait_key": "missing/x"},
    }
    assert set(_merge_duplicate_characters(characters, {"1300067"})) == {"1300067", "999"}
    assert set(_merge_duplicate_characters(characters, set())) == {"1300067", "999"}


def test_merge_duplicate_characters_keeps_different_art_families():
    """同名但立绘家族不同的角色不合并，剧情不能改挂。"""
    from games.dotabyss.module import _merge_duplicate_characters

    characters = {
        "1200002": {
            "id": "1200002", "name": "ベリサ",
            "portrait_key": "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand100201000G.prefab",
        },
        "115301000": {
            "id": "115301000", "name": "ベリサ",
            "portrait_key": "missing/character/115301000/portrait",
        },
    }
    assert set(_merge_duplicate_characters(characters, {"115301000"})) == {
        "1200002", "115301000",
    }


def test_dedupe_catalog_characters_after_merge():
    """合并旧代际后同名角色仍只留一行。"""
    from games.dotabyss.module import _dedupe_catalog_characters

    doc = {
        "characters": [
            {
                "id": "1300067", "name": "チィ",
                "portrait_key": "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand111501000G.prefab",
            },
            {"id": "111501000", "name": "チィ", "portrait_key": "missing/x"},
        ],
        "stories": [{"key": "x", "character_id": "1300067"}],
    }
    payload = json.dumps(doc, ensure_ascii=False).encode("utf-8")
    out = _dedupe_catalog_characters({"catalog.json": payload})
    rows = json.loads(out["catalog.json"].decode("utf-8"))["characters"]
    assert [row["id"] for row in rows] == ["1300067"]


def test_attach_orphan_character_stories_uses_owner_family():
    """缺 charaload 的角色剧情按 key 前九位挂回已有同族角色。"""
    from games.dotabyss.module import _attach_orphan_character_stories

    characters = {"106601000": {"id": "106601000", "name": "ヒマリ", "portrait_key": "p"}}
    stories = [
        {"key": "hmn_10660100201", "character_id": ""},
        {"key": "hmn_10660100202", "character_id": "106601000"},
        {"key": "mas_1001000101", "character_id": ""},
    ]
    _attach_orphan_character_stories(stories, characters)
    assert [row["character_id"] for row in stories] == ["106601000", "106601000", ""]


def test_dedupe_catalog_characters_keeps_different_art_families():
    """同名但立绘家族不同的角色去重时不合并，剧情引用保持原 id。"""
    from games.dotabyss.module import _dedupe_catalog_characters

    doc = {
        "characters": [
            {
                "id": "1200002", "name": "ベリサ",
                "portrait_key": "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand100201000G.prefab",
            },
            {
                "id": "115301000", "name": "ベリサ",
                "portrait_key": "missing/character/115301000/portrait",
            },
        ],
        "stories": [{"key": "hmn_11530100001", "character_id": "115301000"}],
    }
    payload = json.dumps(doc, ensure_ascii=False).encode("utf-8")
    out = _dedupe_catalog_characters({"catalog.json": payload})
    document = json.loads(out["catalog.json"].decode("utf-8"))
    assert [row["id"] for row in document["characters"]] == ["1200002", "115301000"]
    assert [row["character_id"] for row in document["stories"]] == ["115301000"]


def test_apply_story_character_names_prefers_more_specific_name():
    """日常脚本的基础名不覆盖角色剧情给出的完整衣装名。"""
    from games.dotabyss.module import _apply_story_character_names

    characters = {
        "115301000": {"id": "115301000", "name": "ベリサ", "portrait_key": "missing"},
        "1200002": {"id": "1200002", "name": "ベリサ", "portrait_key": "a/100201000G"},
        "116501001": {"id": "116501001", "name": "角色 116501001", "portrait_key": "missing"},
    }
    _apply_story_character_names(
        characters, {"115301000": "【アビスルート】ベリサ", "100201000": "ベリサ"}
    )
    assert characters["115301000"]["name"] == "【アビスルート】ベリサ"
    assert characters["1200002"]["name"] == "ベリサ"
    assert characters["116501001"]["name"] == "角色 116501001"


def test_dedupe_catalog_characters_remaps_story_references():
    """同名角色被合并后，剧情里的旧 id 要改指向保留角色。"""
    from games.dotabyss.module import _dedupe_catalog_characters

    doc = {
        "characters": [
            {"id": "100901000", "name": "レヴィエーヌ", "portrait_key": "a/prefab"},
            {
                "id": "100901001",
                "name": "レヴィエーヌ",
                "portrait_key": "missing/character/100901001/portrait",
            },
        ],
        "stories": [
            {"key": "s1", "character_id": "100901001"},
            {"key": "s2", "character_id": "100901000"},
        ],
    }
    payload = json.dumps(doc, ensure_ascii=False).encode("utf-8")
    out = _dedupe_catalog_characters({"catalog.json": payload})
    document = json.loads(out["catalog.json"].decode("utf-8"))
    assert [row["id"] for row in document["characters"]] == ["100901000"]
    assert [row["character_id"] for row in document["stories"]] == [
        "100901000",
        "100901000",
    ]


def test_prune_stale_roster_assets_clears_missing_icon_image_and_scene(tmp_path):
    """目录里已不在活树上的图标、立绘与分层场景路径写盘前清空。"""
    from games.dotabyss.module import _prune_stale_roster_assets

    root = tmp_path / "dotabyss"
    (root / "assets/icon").mkdir(parents=True)
    (root / "assets/icon/present.png").write_bytes(b"png")
    (root / "assets/chara.png").write_bytes(b"png")
    (root / "derived/portraits").mkdir(parents=True)
    (root / "derived/portraits/present.json").write_bytes(b"{}")
    doc = {"roster": [
        {"id": "1", "skins": [{"variants": {
            "G": {
                "icon": "assets/icon/present.png",
                "image": "assets/chara.png",
                "scene": "portraits/present.json",
            },
            "X": {
                "icon": "assets/icon/gone.png",
                "image": "assets/gone.png",
                "scene": "portraits/gone.json",
            },
        }}]},
        {"id": "2", "skins": [{"variants": {"G": {
            "icon": "assets/icon/gone.png", "image": None, "scene": None,
        }}}]},
        {"id": "3", "skins": [{"variants": {"G": {
            "icon": "../outside.png",
            "image": "assets/icon/present.png",
            "scene": "../../outside.json",
        }}}]},
    ]}
    payloads = {
        "catalog.json": json.dumps(doc).encode("utf-8"),
        "stories/s.json": b"{}",
    }

    out = _prune_stale_roster_assets(payloads, root)
    merged = json.loads(out["catalog.json"])
    kept = merged["roster"][0]["skins"][0]["variants"]
    assert kept["G"] == {
        "icon": "assets/icon/present.png",
        "image": "assets/chara.png",
        "scene": "portraits/present.json",
    }
    assert kept["X"] == {"icon": None, "image": None, "scene": None}
    assert merged["roster"][1]["skins"][0]["variants"]["G"]["icon"] is None
    assert merged["roster"][2]["skins"][0]["variants"]["G"] == {
        "icon": None,
        "image": "assets/icon/present.png",
        "scene": None,
    }
    assert out["stories/s.json"] == b"{}"

    # 路径全部有效时原样返回，不重写目录。
    clean = {
        "catalog.json": json.dumps({"roster": [{"id": "1", "skins": [{
            "variants": {"G": {"icon": "assets/icon/present.png"}},
        }]}]}).encode("utf-8"),
    }
    assert _prune_stale_roster_assets(clean, root) is clean
    # 缺目录或不是合法 JSON 时不改原样返回。
    assert _prune_stale_roster_assets({"catalog.json": b"not json"}, root) == {
        "catalog.json": b"not json",
    }
