"""DOTABYSS 剧本 cue 别名的离线编译测试。"""

import hashlib
import json

from core.library.schema import GenerationIndex, IndexEntry, LibraryFile, SourceRef
from tests.games.dotabyss_fixtures import (
    BACKGROUND_KEY,
    PORTRAIT_KEY,
    STORY_KEY,
    master_tables,
    pack_master_data,
    write_snapshot_files,
)

#: 剧本写的 cue 与官方 ACB 里的 cue 各一份；ACB 文件名后者带 ``_dummy``。
BGM_SCRIPT_CUE = "bgm40001"
BGM_OFFICIAL_CUE = "bgm40001_dummy"
BGM_KEY = (
    "general-sound-cri_assets_assets_project_lazyassets_general_sound_cri_pc_"
    "workunit_novel_bgm_bgm40001_dummy.acb_5e13310921e440ea2274daf44d9bf3d6.bundle"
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


def _module(tmp_path):
    """用合成主数据构造离线模块。"""
    from games.dotabyss import load_local_snapshot

    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, master_raw=pack_master_data(master_tables())
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    return module


def _build_bgm(tmp_path, script, audio_files):
    """编译一段只涉及 BGM 的剧情，返回目录与程序。

    Args:
        tmp_path: pytest 临时目录。
        script: 剧情脚本文本。
        audio_files: 已导出的音频落盘名列表，都挂在同一条 BGM 条目下。
    """
    module = _module(tmp_path)
    generation_root = tmp_path / "generation"
    generation_root.mkdir()
    entries = [
        _write_index_file(
            generation_root, STORY_KEY, "story", "text", "scripts/story.txt",
            script.encode("utf-8"),
        ),
        _write_index_file(
            generation_root, BACKGROUND_KEY, "bg", "texture", "assets/bg.png", b"png-bg"
        ),
        _write_index_file(
            generation_root, PORTRAIT_KEY, "charastand", "texture",
            "assets/chara.png", b"png-chara",
        ),
    ]
    for name in audio_files:
        entries.append(_write_index_file(
            generation_root, BGM_KEY, "bgm", "audio",
            f"assets/bgm/abc/{name}.m4a", b"\x00\x00\x00\x18ftypM4A ",
        ))
    index = GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0008",
        source=SourceRef("123", "a" * 64),
        entries=entries,
    )
    payloads = module.build_derived(index, generation_root)
    return (
        json.loads(payloads["catalog.json"]),
        json.loads(payloads[f"stories/{STORY_KEY}.json"]),
    )


def test_bgm_alias_resolves_official_dummy_cue(tmp_path):
    """剧本写 bgm40001、库里只有 bgm40001_dummy 时，编译后带上真实路径且不算缺件。"""
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        f"bgmplay,bgmtag1_1,{BGM_SCRIPT_CUE},1\n"
    )

    catalog, program = _build_bgm(tmp_path, script, [BGM_OFFICIAL_CUE])

    assert program["commands"][1]["op"] == "bgmplay"
    assert program["commands"][1]["audio"] == f"assets/bgm/abc/{BGM_OFFICIAL_CUE}.m4a"
    assert catalog["stories"][0]["missing"] == []
    assert catalog["stories"][0]["playable"] is True


def test_bgm_real_cue_wins_over_alias(tmp_path):
    """真实 bgm40001 已导出时用真实条目，不被别名指到 _dummy。"""
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        f"bgmplay,bgmtag1_1,{BGM_SCRIPT_CUE},1\n"
    )

    catalog, program = _build_bgm(
        tmp_path, script, [BGM_SCRIPT_CUE, BGM_OFFICIAL_CUE]
    )

    assert program["commands"][1]["audio"] == f"assets/bgm/abc/{BGM_SCRIPT_CUE}.m4a"
    assert catalog["stories"][0]["missing"] == []


def test_unaliased_bgm_cue_still_reports_missing(tmp_path):
    """官方 catalog 没有的 bgm0011 不做模糊匹配，仍按缺曲上报。"""
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        "bgmplay,bgmtag1_1,bgm0011,1\n"
    )

    catalog, program = _build_bgm(tmp_path, script, [BGM_OFFICIAL_CUE])

    assert "audio" not in program["commands"][1]
    assert catalog["stories"][0]["missing"] == ["BGM:bgm0011"]
    # 缺的只是 BGM：文字与画面能播放，播放层静音跳过这一段。
    assert catalog["stories"][0]["playable"] is True
    assert catalog["stories"][0]["blockers"] == []


def test_bgm_alias_cue_is_missing_when_target_is_absent(tmp_path):
    """别名目标也没导出时不能静默通过，仍报剧本写的 cue。"""
    script = (
        "message,Alice,Hello.,,,chara_1\n"
        f"bgmplay,bgmtag1_1,{BGM_SCRIPT_CUE},1\n"
    )

    catalog, program = _build_bgm(tmp_path, script, ["bgm0024"])

    assert "audio" not in program["commands"][1]
    assert catalog["stories"][0]["missing"] == [f"BGM:{BGM_SCRIPT_CUE}"]
