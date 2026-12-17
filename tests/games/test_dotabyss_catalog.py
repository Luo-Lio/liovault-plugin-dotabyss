"""Addressables v2 解析、分类、依赖闭包与本地包读取测试。"""

from __future__ import annotations

import hashlib
import importlib
import os
import struct
from pathlib import Path

import pytest

from collector.fetch import cache_file

from tests.games.dotabyss_fixtures import (
    BACKGROUND_KEY,
    CHAIN_FLAG,
    NIL,
    PORTRAIT_KEY,
    STORY_KEY,
    BinaryCatalogBuilder,
    build_catalog,
    bundle_name,
    unityfs_bytes,
    write_snapshot_files,
)


def _api():
    """导入专属模块；未实现时将缺失 API 转成可读断言失败。"""
    try:
        return importlib.import_module("games.dotabyss")
    except ModuleNotFoundError:
        pytest.fail("缺少 DOTABYSS 离线 API", pytrace=False)


def _load_module(tmp_path, catalog_raw: bytes):
    """用合成文件初始化模块及其本地缓存路径。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path, catalog_raw=catalog_raw)
    _manifest, module = _api().load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    return module, bundle_dir


def _remote_profile_catalog(metadata_damage: str | None = None):
    """构造带 RemoteLoadPath 链和真实缓存元数据布局的最小 catalog。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    builder.add_location("asset", BACKGROUND_KEY, BACKGROUND_KEY, asset_provider, "UnityEngine.Texture2D")
    md5_hex = hashlib.md5(b"remote-bundle").hexdigest()
    leaf_name = bundle_name("r18-only-bg-novel", "bg_001.png", md5_hex)
    prefix_id = builder.add_auto_string(
        "{Absf.Asset.AddressableAssets.AddressablesProfileDefine.RemoteLoadPath}"
    )
    leaf_id = builder.add_bundle_record(leaf_name, "9" * 32)
    metadata_offset = leaf_id + len(leaf_name.encode("ascii")) + 8
    if metadata_damage == "md5":
        builder.data[metadata_offset:metadata_offset + 16] = b"0" * 16
    elif metadata_damage == "separator":
        builder.data[metadata_offset + 16:metadata_offset + 20] = b"BAD!"
    elif metadata_damage == "cdn_id":
        builder.data[metadata_offset + 20:metadata_offset + 52] = b"x" * 32
    prefix_offset = len(builder.data)
    builder.data.extend(struct.pack("<II", prefix_id, NIL))
    chain_offset = len(builder.data)
    builder.data.extend(struct.pack("<II", leaf_id, CHAIN_FLAG | prefix_offset))
    full_internal_id = "{Absf.Asset.AddressableAssets.AddressablesProfileDefine.RemoteLoadPath}/" + leaf_name
    builder.add_location(
        "remote-bundle", leaf_name, full_internal_id, bundle_provider,
        "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
        internal_id_value=CHAIN_FLAG | chain_offset,
    )
    builder.set_dependencies("asset", ["remote-bundle"])
    builder.set_dependencies("remote-bundle", [])
    raw, _layout = builder.finish([(BACKGROUND_KEY, ["asset"])])
    return raw, full_internal_id, leaf_name


def test_parser_decodes_v2_header_keys_locations_and_bundle_record():
    """有效 catalog 应还原资源键、location 和 bundle 内容标识。"""
    raw, _layout, names = build_catalog()
    catalog = _api().DotabyssModule.parse_catalog(raw)

    assert catalog.version == 2
    assert catalog.key_locations[PORTRAIT_KEY]
    location = catalog.locations[catalog.key_locations[PORTRAIT_KEY][0]]
    assert location.address == PORTRAIT_KEY
    assert location.resource_type == "UnityEngine.GameObject"
    assert catalog.bundle_records[names[0]].md5_hex == names[0].rsplit("_", 1)[1][:-7]


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"\x42\x89",
        struct.pack("<I", 0x01020304) + b"\x00" * 8,
        struct.pack("<II", 0x0DE38942, 99) + b"\x00" * 4,
    ],
    ids=["empty", "truncated", "wrong-magic", "wrong-version"],
)
def test_parser_rejects_empty_truncated_magic_and_version(raw):
    """空、截断、错误 magic 或版本的 catalog 必须失败关闭。"""
    with pytest.raises(ValueError):
        _api().DotabyssModule.parse_catalog(raw)


def test_parser_rejects_array_offset_outside_catalog():
    """根数组偏移越界不能被解释为空 catalog。"""
    raw, _layout, _names = build_catalog()
    corrupted = bytearray(raw)
    struct.pack_into("<I", corrupted, 8, len(raw) + 100)

    with pytest.raises(ValueError, match="偏移|数组|catalog"):
        _api().DotabyssModule.parse_catalog(bytes(corrupted))


def test_parser_rejects_string_pointer_outside_catalog():
    """location 字符串 id 越界必须报告损坏位置。"""
    raw, layout, _names = build_catalog()
    corrupted = bytearray(raw)
    struct.pack_into("<I", corrupted, layout["locations"]["asset"], 0x3FFFFFFF)

    with pytest.raises(ValueError, match="偏移|字符串|catalog"):
        _api().DotabyssModule.parse_catalog(bytes(corrupted))


def test_parser_rejects_cyclic_string_chain():
    """循环引用的分段字符串链必须报告，不能无限遍历。"""
    raw, layout, _names = build_catalog()
    corrupted = bytearray(raw)
    node = layout["chain_nodes"][0]
    struct.pack_into("<I", corrupted, node + 4, CHAIN_FLAG | node)

    with pytest.raises(ValueError, match="字符串链|链"):
        _api().DotabyssModule.parse_catalog(bytes(corrupted))


def test_parser_rejects_dependency_array_outside_catalog():
    """依赖数组本身越界属于损坏 catalog，而非空依赖。"""
    raw, layout, _names = build_catalog()
    corrupted = bytearray(raw)
    struct.pack_into("<I", corrupted, layout["locations"]["asset"] + 12, len(raw) + 4)

    with pytest.raises(ValueError, match="偏移|数组|catalog"):
        _api().DotabyssModule.parse_catalog(bytes(corrupted))


def test_parser_records_conflicting_duplicate_location_keys():
    """同一资源键指向不同 location 时必须保留冲突诊断。"""
    raw, _layout, _names = build_catalog(duplicate_key_locations=["bundle-0"])
    catalog = _api().DotabyssModule.parse_catalog(raw)

    assert PORTRAIT_KEY in catalog.key_conflicts


def test_profile_based_local_bundle_is_unresolved_not_a_catalog_parse_failure():
    """Addressables profile 路径不是缓存 bundle 记录，保留成未决依赖而非崩溃。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    builder.add_location("asset", BACKGROUND_KEY, BACKGROUND_KEY, asset_provider, "UnityEngine.Texture2D")
    local_name = "{Absf.Asset.AddressableAssets.AddressablesProfileDefine.LocalLoadPath}/StandaloneWindows64/defaultlocalgroup_assets_all.bundle"
    builder.add_location("local-bundle", local_name, local_name, bundle_provider, "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource")
    builder.set_dependencies("asset", ["local-bundle"])
    builder.set_dependencies("local-bundle", [])
    raw, _layout = builder.finish([(BACKGROUND_KEY, ["asset"])])

    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = DotabyssModule(catalog).plan_dependencies(catalog)

    assert local_name not in catalog.bundle_records
    assert any("unresolved:" in issue for issue in plan.entries[0].closure_issues)


def test_profile_remote_bundle_extracts_cache_leaf_and_metadata():
    """RemoteLoadPath 链式 internal ID 应解析末段安全包名及其缓存身份。"""
    raw, full_internal_id, leaf_name = _remote_profile_catalog()

    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = DotabyssModule(catalog).plan_dependencies(catalog)

    assert catalog.bundle_records[full_internal_id].name == leaf_name
    assert catalog.bundle_records[leaf_name].cdn_id == "9" * 32
    assert [ref.name for ref in plan.entries[0].bundle_refs] == [leaf_name]
    assert plan.entries[0].closure_issues == []


def test_story_script_bundle_is_planned_even_without_a_catalog_asset_key(tmp_path):
    """由 bundle asset_hint 识别剧情文本，不能只依赖 catalog 的资源键。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    builder.add_location("asset", BACKGROUND_KEY, BACKGROUND_KEY, asset_provider, "UnityEngine.Texture2D")
    script_hash = hashlib.md5(b"story-script").hexdigest()
    script_name = bundle_name("general-novel", f"{STORY_KEY}_{STORY_KEY}.txt", script_hash)
    script_record = builder.add_bundle_record(script_name, "8" * 32)
    builder.add_location(
        "script-bundle", script_name, script_name, bundle_provider,
        "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
        internal_id_value=script_record,
    )
    builder.set_dependencies("asset", ["script-bundle"])
    builder.set_dependencies("script-bundle", [])
    raw, _layout = builder.finish([(BACKGROUND_KEY, ["asset"])])
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path, catalog_raw=raw)
    manifest, module = _api().load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    catalog = module.catalog
    assert catalog.bundle_records[script_name].asset_hint == f"{STORY_KEY}_{STORY_KEY}.txt"

    plan = module.plan_dependencies(catalog)
    story_entry = next(entry for entry in plan.entries if entry.key == STORY_KEY)

    assert story_entry.kind == "story"
    assert story_entry.section == "story-script"
    assert story_entry.role == "text"
    assert [ref.name for ref in story_entry.bundle_refs] == [script_name]
    assert story_entry.closure_issues == []
    assert manifest["skipped_keys"] == 0


def test_story_script_bundle_is_not_duplicated_when_story_key_is_addressable():
    """已有同 key 资源条目时复用它，不生成会破坏索引唯一性的重复项。"""
    script_hash = hashlib.md5(b"story-script").hexdigest()
    script_name = bundle_name("general-novel", f"{STORY_KEY}_{STORY_KEY}.txt", script_hash)
    raw, _layout, _names = build_catalog(bundle_names=[script_name], asset_key=STORY_KEY)
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = DotabyssModule(catalog).plan_dependencies(catalog)

    assert [entry.key for entry in plan.entries].count(STORY_KEY) == 1


def test_duplicate_story_script_bundles_are_reported_as_ambiguous():
    """同一剧情键对应多个 bundle 时不按遍历顺序猜选其中之一。"""
    names = [
        bundle_name("general-novel", f"{STORY_KEY}_{STORY_KEY}.txt", hashlib.md5(value).hexdigest())
        for value in (b"story-one", b"story-two")
    ]
    raw, _layout, _names = build_catalog(
        bundle_names=names,
        asset_dependencies=["bundle-0", "bundle-1"],
        bundle_dependencies=[[], []],
    )
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = _api().DotabyssModule(catalog).plan_dependencies(catalog)
    story_entry = next(entry for entry in plan.entries if entry.key == STORY_KEY)

    assert story_entry.bundle_refs == []
    assert story_entry.closure_issues == [f"ambiguous:story-bundle:{STORY_KEY}"]


def test_story_script_continuations_are_planned_through_the_masterdata_parent():
    """主数据只登记第一话时，末位 2/3 的续篇脚本也必须进下载计划。"""
    first = "hmr_10010010011"
    second = "hmr_10010010012"
    names = [
        bundle_name("general-novel", f"{key}_{key}.txt", hashlib.md5(key.encode()).hexdigest())
        for key in (first, second)
    ]
    raw, _layout, _names = build_catalog(
        bundle_names=names,
        asset_dependencies=["bundle-0", "bundle-1"],
        bundle_dependencies=[[], []],
    )
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule
    from games.dotabyss.masterdata import MasterData

    tables = {
        "m_characters": [[1, "Alice"]],
        "m_novel_characters": [
            [1, first, "hmr_1001001001", "酒場の話", "", 1, 1, 0, 1, 1, 1],
        ],
    }
    plan = DotabyssModule(catalog, master_data=MasterData(tables)).plan_dependencies(catalog)
    story_keys = {entry.key for entry in plan.entries if entry.section == "story-script"}

    assert story_keys == {first, second}


def test_story_scripts_outside_masterdata_are_not_added_to_the_plan():
    """载入主数据后只把其中声明的剧情键纳入下载计划。"""
    script_hash = hashlib.md5(b"story-script").hexdigest()
    script_name = bundle_name("general-novel", f"{STORY_KEY}_{STORY_KEY}.txt", script_hash)
    raw, _layout, _names = build_catalog(bundle_names=[script_name])
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule
    from games.dotabyss.masterdata import MasterData

    plan = DotabyssModule(catalog, master_data=MasterData({})).plan_dependencies(catalog)

    assert all(entry.key != STORY_KEY for entry in plan.entries)


def test_official_plan_includes_story_scripts_missing_from_stale_masterdata():
    """官方更新不能拿落后的主数据过滤公开目录里的新剧情。"""
    script_hash = hashlib.md5(b"new-story").hexdigest()
    script_name = bundle_name("general-novel", f"{STORY_KEY}_{STORY_KEY}.txt", script_hash)
    raw, _layout, _names = build_catalog(bundle_names=[script_name])
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule
    from games.dotabyss.masterdata import MasterData

    module = DotabyssModule(
        catalog, master_data=MasterData({}), source_mode="official_cdn"
    )
    filtered = {
        entry.key for entry in module.plan_dependencies(catalog).entries
    }
    official = {
        entry.key
        for entry in module.plan_dependencies(
            catalog, include_unlisted_stories=True
        ).entries
    }

    assert STORY_KEY not in filtered
    assert STORY_KEY in official


def test_official_supplement_keeps_new_story_outside_stale_masterdata(tmp_path):
    """有本机基线时，公开补充目录里的新剧情仍要进清单。"""
    from tests.games.dotabyss_fixtures import master_tables, pack_master_data

    base_raw, _layout, _names = build_catalog()
    script_hash = hashlib.md5(b"supplement-story").hexdigest()
    public_raw, _public_layout, _public_names = build_catalog(
        bundle_names=[
            bundle_name(
                "general-novel",
                f"mainchara_{STORY_KEY}_{STORY_KEY}.txt",
                script_hash,
            )
        ]
    )
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path,
        catalog_raw=base_raw,
        master_raw=pack_master_data(master_tables(include_story=False)),
    )
    supplement = tmp_path / "catalog_15634.bin"
    supplement.write_bytes(public_raw)

    manifest, _module = _api().load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base="https://base.invalid/",
        supplement_catalog_path=supplement,
        supplement_cdn_base="https://public.invalid/",
        asset_version="15634",
    )

    entry = next(
        (item for item in manifest["entries"] if item["key"] == STORY_KEY), None
    )
    assert entry is not None
    assert entry["section"] == "story-script"


@pytest.mark.parametrize("hint", ["men_1001.txt", "evs_1001_hmn_1001.txt", "evs_1001_evs_1002.txt", "not-script.bytes"])
def test_nonmatching_bundle_hints_do_not_create_story_entries(hint):
    """非重复剧情键文件名不得被误分类成脚本 bundle。"""
    file_hash = hashlib.md5(hint.encode("ascii")).hexdigest()
    raw, _layout, _names = build_catalog(
        bundle_names=[bundle_name("general-novel", hint, file_hash)]
    )
    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = DotabyssModule(catalog).plan_dependencies(catalog)

    assert all(entry.section != "story-script" for entry in plan.entries)


@pytest.mark.parametrize("metadata_damage", ["md5", "separator", "cdn_id"])
def test_profile_remote_bundle_with_unrecognized_metadata_stays_unresolved(metadata_damage):
    """profile remote 中不符合缓存格式的系统包必须成为闭包 blocker。"""
    raw, full_internal_id, leaf_name = _remote_profile_catalog(metadata_damage)

    catalog = _api().parse_catalog(raw)
    from games.dotabyss import DotabyssModule

    plan = DotabyssModule(catalog).plan_dependencies(catalog)

    assert full_internal_id not in catalog.bundle_records
    assert leaf_name not in catalog.bundle_records
    assert any("unresolved:" in issue for issue in plan.entries[0].closure_issues)


def test_parser_detects_duplicate_key_when_second_mapping_extends_first():
    """重复键的第二份 location 集合即使包含首份集合也属于冲突。"""
    raw, _layout, _names = build_catalog(duplicate_key_locations=["asset", "bundle-0"])

    catalog = _api().DotabyssModule.parse_catalog(raw)

    assert PORTRAIT_KEY in catalog.key_conflicts


@pytest.mark.parametrize(
    "group,hint,expected",
    [
        ("r18-only-charastand", "charastand100100100g.prefab", "charastand"),
        ("r18-only-characutin", "characutin100100100g.prefab", "cutin"),
        ("r18-only-bg-novel", "bg_001.png", "bg"),
        ("r18-only-story-s", "story_s_hmr_10010010011.png", "story"),
        ("general-icon-ability", "m_ability_attack_01.png", "icon"),
        ("general-ui", "variantsdemotion_sdemo_anger.prefab", "emo"),
    ],
)
def test_classify_uses_confirmed_bundle_group_and_path_semantics(group, hint, expected):
    """六类资源只按已核实的 catalog 分组及路径片段分类。"""
    key = bundle_name(group, hint, "a" * 32)

    assert _api().DotabyssModule().classify(key)["kind"] == expected


def test_classify_collects_novel_subimage_and_ingame_bgm():
    """副图按背景收，剧情复用的游戏内 BGM 按 BGM 收。"""
    module = _api().DotabyssModule()

    subimage = module.classify(
        "Assets/Project/LazyAssets/General/Novel/SubImage/SubImage_10600020101_01.png"
    )
    ingame = module.classify(
        "Assets/Project/LazyAssets/General/Sound/Cri/PC/workunit_ingame_bgm/bgm0011.acb"
    )

    assert subimage["kind"] == "bg" and subimage["section"] == "bg-novel"
    assert ingame["kind"] == "bgm" and ingame["section"] == "sound-bgm"


def test_classify_recognizes_spine_prefab_ids_with_optional_letter_suffix():
    """Spine Unit/Chara 编号可带字母后缀，bundle 键仍不是资源键。"""
    from games.dotabyss import DotabyssModule

    module = DotabyssModule()
    suffixed = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit100201000G/Prefabs/Chara100201000G.prefab"
    )
    numeric = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit550100006/Prefabs/Chara550100006.prefab"
    )
    bundle_key = (
        "general-novel-spine_assets_assets_project_lazyassets_general_novel_spine_"
        "chara_unit100201000g_prefabs_chara100201000g.prefab_"
        + "a" * 32
        + ".bundle"
    )

    for key in (suffixed, numeric):
        classification = module.classify(key)
        assert classification["kind"] == "spine"
        assert classification["section"] == "spine"
        assert classification["role"] == "skel"
    assert module.classify(bundle_key) is None


def test_classify_rejects_unknown_asset_paths_without_name_guessing():
    """未知路径和任意名称不得自动落入支持类别。"""
    module = _api().DotabyssModule()

    assert module.classify("misc_assets_assets_project_lazyassets_other/thing.bin_" + "a" * 32 + ".bundle") is None
    assert module.classify("Assets/Project/LazyAssets/Other/charastand-like.png") is None
    assert module.known_sections() >= {
        "charastand", "cutin", "bg-novel", "story-s", "icon", "variantsdemotion", "spine"
    }


def test_plan_skips_bundle_path_keys_because_they_are_not_assets():
    """catalog 里的 bundle 路径键是打包定位符，不能当成可导出素材条目。"""
    from types import SimpleNamespace

    from games.dotabyss import DotabyssModule

    bundle_key = (
        "r18-only-icon-story-s_assets_assets_project_lazyassets_r18-only_icon_story_s_"
        "story_s_hmr_1012010003.png_" + "a" * 32 + ".bundle"
    )
    asset_key = "Assets/Project/LazyAssets/BG/Novel/bg_001.png"
    catalog = SimpleNamespace(
        key_locations={bundle_key: [], asset_key: []},
        key_conflicts={},
        locations={},
        bundle_records={},
    )

    plan = DotabyssModule(catalog).plan_dependencies()

    assert [entry.key for entry in plan.entries] == [asset_key]
    assert plan.entries[0].kind == "bg"


def test_closure_skips_unity_builtin_dependencies_but_keeps_real_missing():
    """Unity 内置包不是可下载资源；真实未解析依赖仍要报告。"""
    from types import SimpleNamespace

    from games.dotabyss.module import _bundle_closure

    builtin = SimpleNamespace(
        internal_id="{Absf.Asset.AddressableAssets.AddressablesProfileDefine.RemoteLoadPath}"
        "/0.1.0_unitybuiltinassets_e2e76052440164a351f9f860914def9d.bundle",
        dependencies=[],
    )
    scripts = SimpleNamespace(
        internal_id="general/0.1.0_monoscripts_d661dae5697c2680f1788ea9e3df9411.bundle",
        dependencies=[],
    )
    missing = SimpleNamespace(internal_id="genuine-missing.bundle", dependencies=[])
    catalog = SimpleNamespace(locations={1: builtin, 2: scripts, 3: missing}, bundle_records={})

    refs, issues = _bundle_closure(catalog, [1, 2, 3])

    assert refs == []
    assert issues == ["unresolved:genuine-missing.bundle"]


def test_plan_skips_entries_without_exportable_role():
    """角色不可导出的 UI 数据资产不进入计划，避免全量采集被永久卡住。"""
    from types import SimpleNamespace

    from games.dotabyss import DotabyssModule

    asset_key = "Assets/Project/LazyAssets/General/Icon/BannerL/EventTips/1020001/1020001.asset"
    catalog = SimpleNamespace(
        key_locations={asset_key: []},
        key_conflicts={},
        locations={},
        bundle_records={},
    )

    plan = DotabyssModule(catalog).plan_dependencies()

    assert plan.entries == []
    assert DotabyssModule().classify(asset_key)["role"] == "other"


def test_export_bundle_composites_portrait_prefabs_and_renames_to_png(monkeypatch):
    """立绘预制体交给分层导出器，合成图与分层图都落成 .png，其余角色仍走通用导出器。"""
    from games.dotabyss import DotabyssModule
    from games.dotabyss.portraits import PortraitExport, PortraitLayer

    png = b"\x89PNG\r\n\x1a\nportrait"
    body = b"\x89PNG\r\n\x1a\nbody"
    monkeypatch.setattr(
        "games.dotabyss.portraits.export_portrait",
        lambda raw: PortraitExport(
            png, ((PortraitLayer(0, "Pose/Body", -5.0, -5.0, 10, 10, True), body),), 10.0
        ),
    )
    key = "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand100101000G.prefab"
    generic_key = "Assets/Project/LazyAssets/BG/Novel/bg_001.png"

    result = DotabyssModule().export_bundle(b"raw", [
        {"key": key, "role": "texture"},
        {"key": generic_key, "role": "other"},
    ])

    assert result.files == [
        (key, "texture", "CharaStand100101000G.png", png),
        (key, "image", "Pose_Body.png", body),
    ]
    assert result.failures == []
    assert result.not_exportable == [generic_key]


def test_export_bundle_reports_portrait_failure_without_dropping_bundle(monkeypatch):
    """分层与合成都失败时写进 failures 并带上键名，不静默产出空图。"""
    from games.dotabyss import DotabyssModule
    from games.dotabyss.portraits import PortraitError

    def broken(raw):
        """模拟预制体结构异常。"""
        raise PortraitError("预制体中找不到 Body 图层")

    monkeypatch.setattr("games.dotabyss.portraits.export_portrait", broken)
    monkeypatch.setattr("games.dotabyss.portraits.render_portrait", broken)
    key = "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand100101000G.prefab"

    result = DotabyssModule().export_bundle(b"raw", [{"key": key, "role": "texture"}])

    assert result.files == []
    assert len(result.failures) == 1
    assert result.failures[0].startswith(f"{key}: ")
    assert "预制体中找不到 Body 图层" in result.failures[0]
    assert "合成回退失败" in result.failures[0]


def test_export_bundle_returns_generic_result_when_no_prefab(monkeypatch):
    """没有立绘预制体与图片条目时完全沿用通用导出器行为。"""
    from games.dotabyss import DotabyssModule

    seen: list[tuple[bytes, list[dict]]] = []

    def generic(raw, entries):
        """记录入参并拒绝继续。"""
        seen.append((raw, entries))
        raise AssertionError("应直接调用 collector.unity.export_entries")

    monkeypatch.setattr("collector.unity.export_entries", generic)

    with pytest.raises(AssertionError):
        DotabyssModule().export_bundle(b"raw", [{"key": "story/key", "role": "text"}])
    assert seen == [(b"raw", [{"key": "story/key", "role": "text"}])]


def test_plan_dependencies_expands_bundle_dependency_closure(tmp_path):
    """计划应包含资源本包和递归依赖包，并保持确定顺序。"""
    md5_a = hashlib.md5(b"bundle-a").hexdigest()
    md5_b = hashlib.md5(b"bundle-b").hexdigest()
    names = [
        bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_a),
        bundle_name("general-icon-ability", "ability.png", md5_b),
    ]
    raw, _layout, _names = build_catalog(
        bundle_names=names,
        bundle_dependencies=[["bundle-1"], []],
    )
    module, _bundle_dir = _load_module(tmp_path=tmp_path, catalog_raw=raw)
    plan = module.plan_dependencies(module.catalog)

    assert len(plan.entries) == 1
    assert {ref.name for ref in plan.entries[0].bundle_refs} == set(names)
    assert plan.entries[0].closure_issues == []


def test_plan_dependencies_skips_chara_asset_dummy_placeholders(tmp_path):
    """UI 模板占位立绘不进下载计划：预制体没有 Body 图层，导出必然失败。"""
    dummy = (
        "Assets/Project/LazyAssets/General/UI/CommonUI/Untouched/CopyTemplate/"
        "CharaAssetDummySet/MainCopy/CharaStand199901000X.prefab"
    )
    raw, _layout, _names = build_catalog(asset_key=dummy)
    module, _bundle_dir = _load_module(tmp_path=tmp_path, catalog_raw=raw)

    assert module.plan_dependencies(module.catalog).entries == []


def test_plan_dependencies_reports_missing_dependency_cycle_and_unsafe_bundle(tmp_path):
    """缺依赖、环和危险 bundle 名都必须让条目带 closure issue。"""
    md5 = hashlib.md5(b"synthetic-bundle").hexdigest()
    normal = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5)
    cycle_raw, _layout, _names = build_catalog(
        bundle_names=[normal, bundle_name("general-icon-ability", "ability.png", "b" * 32)],
        bundle_dependencies=[["bundle-1"], ["bundle-0"]],
    )
    cycle_module, _ = _load_module(tmp_path / "cycle", cycle_raw)
    cycle_plan = cycle_module.plan_dependencies(cycle_module.catalog)
    assert any("cycle" in issue for issue in cycle_plan.entries[0].closure_issues)

    missing_raw, _layout, _names = build_catalog(asset_dependencies=[NIL])
    missing_module, _ = _load_module(tmp_path / "missing", missing_raw)
    missing_plan = missing_module.plan_dependencies(missing_module.catalog)
    assert any("missing" in issue or "unresolved" in issue for issue in missing_plan.entries[0].closure_issues)

    unsafe_name = bundle_name("r18-only-charastand", "../escape.prefab", md5)
    unsafe_raw, _layout, _names = build_catalog(bundle_names=[unsafe_name])
    unsafe_module, _ = _load_module(tmp_path / "unsafe", unsafe_raw)
    unsafe_plan = unsafe_module.plan_dependencies(unsafe_module.catalog)
    assert any("unresolved" in issue for issue in unsafe_plan.entries[0].closure_issues)


def test_fetch_bundle_reads_hierarchical_cache_and_validates_unityfs(tmp_path):
    """缓存命中只读 __data；catalog 名尾哈希是构建哈希，不当作文件 MD5。"""
    raw_bundle = unityfs_bytes(b"valid synthetic bundle")
    md5_hex = hashlib.md5(b"catalog build hash, not file bytes").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, layout, _names = build_catalog(bundle_names=[name])
    module, bundle_dir = _load_module(tmp_path, raw_catalog)
    cdn_id = layout["cdn_ids"][0]
    cache_path = bundle_dir / cdn_id / md5_hex / "__data"
    cache_path.parent.mkdir(parents=True)
    cache_path.write_bytes(raw_bundle)
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]

    assert module.fetch_bundle(ref) == raw_bundle
    assert not (bundle_dir / name).exists()

    cache_path.write_bytes(b"not a unity bundle")
    with pytest.raises(RuntimeError, match="UnityFS"):
        module.fetch_bundle(ref)


def test_fetch_bundle_falls_back_to_rotated_cache_directory(tmp_path):
    """catalog 的 cdn 目录过期时，同一 md5 在其它缓存目录里仍可命中。"""
    raw_bundle = unityfs_bytes(b"rotated cache bundle")
    md5_hex = hashlib.md5(b"build hash").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, layout, _names = build_catalog(bundle_names=[name])
    module, bundle_dir = _load_module(tmp_path, raw_catalog)
    rotated = bundle_dir / ("f" * 32) / md5_hex / "__data"
    rotated.parent.mkdir(parents=True)
    rotated.write_bytes(raw_bundle)
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]

    assert module.fetch_bundle(ref) == raw_bundle
    assert not (bundle_dir / layout["cdn_ids"][0]).exists()


def test_bundle_cache_index_scans_once_across_many_misses(tmp_path, monkeypatch):
    """多个包都未命中时只建一次索引，不再逐包遍历全部缓存目录。"""
    md5s = [hashlib.md5(f"bundle-{i}".encode()).hexdigest() for i in range(3)]
    names = [
        bundle_name("r18-only-charastand", f"charastand10010010{i}.prefab", md5)
        for i, md5 in enumerate(md5s)
    ]
    raw_catalog, _layout, _names = build_catalog(
        bundle_names=names,
        asset_dependencies=[f"bundle-{i}" for i in range(len(names))],
    )
    module, bundle_dir = _load_module(tmp_path, raw_catalog)
    scans: list[str] = []
    real_scandir = os.scandir

    def counting_scandir(path):
        if Path(path) == bundle_dir:
            scans.append(str(path))
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", counting_scandir)
    for name in names:
        with pytest.raises(OSError):
            module.fetch_bundle({"name": name})
    assert len(scans) == 1


def test_bundle_cache_index_sees_new_cache_directory(tmp_path):
    """索引建好后新增的一级缓存目录仍能被发现，不会永久漏掉。"""
    raw_bundle = unityfs_bytes(b"late cache bundle")
    md5_hex = hashlib.md5(b"late cache").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, _layout, _names = build_catalog(bundle_names=[name])
    module, bundle_dir = _load_module(tmp_path, raw_catalog)
    ref = {"name": name}

    with pytest.raises(OSError):
        module.fetch_bundle(ref)

    rotated = bundle_dir / ("e" * 32) / md5_hex / "__data"
    rotated.parent.mkdir(parents=True)
    rotated.write_bytes(raw_bundle)
    assert module.fetch_bundle(ref) == raw_bundle


def test_fetch_bundle_rejects_missing_cache_without_network_fallback(tmp_path):
    """离线缓存缺失时明确报错，不尝试在线请求或平铺缓存。"""
    raw_catalog, _layout, _names = build_catalog()
    module, bundle_dir = _load_module(tmp_path, raw_catalog)
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]

    with pytest.raises(OSError):
        module.fetch_bundle(ref)
    assert list(bundle_dir.iterdir()) == []


class _Response:
    """提供 fetch_bundle 需要的最小响应对象。"""

    def __init__(self, body: bytes) -> None:
        """保存响应体。"""
        self._body = body

    def read(self) -> bytes:
        """返回响应体。"""
        return self._body

    def __enter__(self) -> "_Response":
        """支持 with 语句。"""
        return self

    def __exit__(self, *exc_info) -> bool:
        """不吞异常。"""
        return False


def _official_module(tmp_path, raw_catalog, cdn_base=""):
    """以官方模式加载合成 catalog，返回模块与空本机缓存目录。"""
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(tmp_path, catalog_raw=raw_catalog)
    _manifest, module = _api().load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base=cdn_base,
    )
    return module, bundle_dir


def test_fetch_bundle_official_mode_downloads_when_cache_is_missing(tmp_path):
    """官方模式在本机缓存缺失时按 CDN 地址取包，并写入 collector 下载缓存。"""
    raw_bundle = unityfs_bytes(b"official bundle")
    md5_hex = hashlib.md5(b"build hash").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, _layout, _names = build_catalog(bundle_names=[name])
    module, _bundle_dir = _official_module(tmp_path, raw_catalog, "https://cdn.invalid/assets")
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]
    requested: list[str] = []

    class Opener:
        """记录请求地址并返回官方包字节。"""

        def open(self, request, timeout=None):
            requested.append(request.full_url)
            return _Response(raw_bundle)

    cache_dir = tmp_path / "downloads"
    assert module.fetch_bundle(ref, cache_dir=cache_dir, opener=Opener()) == raw_bundle
    assert requested == ["https://cdn.invalid/assets/" + name]
    assert cache_file(cache_dir, name).read_bytes() == raw_bundle


def test_fetch_bundle_official_mode_prefers_local_game_cache(tmp_path):
    """本机缓存命中时官方模式也应零网络返回，下载缓存不被写入。"""
    raw_bundle = unityfs_bytes(b"cached bundle")
    md5_hex = hashlib.md5(b"build hash").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, _layout, _names = build_catalog(bundle_names=[name])
    module, bundle_dir = _official_module(tmp_path, raw_catalog)
    record = module.catalog.bundle_records[name]
    cache_path = bundle_dir / record.cdn_id / md5_hex / "__data"
    cache_path.parent.mkdir(parents=True)
    cache_path.write_bytes(raw_bundle)
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]

    class Opener:
        """任何网络请求都算失败。"""

        def open(self, request, timeout=None):
            raise AssertionError("本机缓存命中时不应联网")

    cache_dir = tmp_path / "downloads"
    assert module.fetch_bundle(ref, cache_dir=cache_dir, opener=Opener()) == raw_bundle
    assert not cache_file(cache_dir, name).exists()


def test_fetch_bundle_official_mode_redownloads_when_local_cache_is_corrupt(tmp_path):
    """本机缓存结构损坏时官方模式改用 CDN 重取，不把坏字节交给解析。"""
    raw_bundle = unityfs_bytes(b"fresh bundle")
    md5_hex = hashlib.md5(b"corrupt local").hexdigest()
    name = bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)
    raw_catalog, _layout, _names = build_catalog(bundle_names=[name])
    module, bundle_dir = _official_module(tmp_path, raw_catalog, "https://cdn.invalid/assets")
    record = module.catalog.bundle_records[name]
    cache_path = bundle_dir / record.cdn_id / md5_hex / "__data"
    cache_path.parent.mkdir(parents=True)
    cache_path.write_bytes(b"broken local cache")
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]
    requested: list[str] = []

    class Opener:
        """记录一次下载请求并返回合法包。"""

        def open(self, request, timeout=None):
            requested.append(request.full_url)
            return _Response(raw_bundle)

    cache_dir = tmp_path / "downloads"
    assert module.fetch_bundle(ref, cache_dir=cache_dir, opener=Opener()) == raw_bundle
    assert requested == ["https://cdn.invalid/assets/" + name]


def test_fetch_bundle_official_mode_requires_cache_dir(tmp_path):
    """官方模式缺少下载缓存目录时必须报错，不能把字节丢在内存里假装完成。"""
    raw_catalog, _layout, _names = build_catalog()
    module, _bundle_dir = _official_module(tmp_path, raw_catalog)
    ref = module.plan_dependencies(module.catalog).entries[0].bundle_refs[0]

    with pytest.raises(ValueError, match="下载缓存"):
        module.fetch_bundle(ref)
