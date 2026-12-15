"""DOTABYSS 资源删除能力的合成契约测试。"""

import hashlib
import json

import pytest

from core.library.schema import GenerationIndex, IndexEntry, LibraryFile, SourceRef
from games.dotabyss import DotabyssModule


def _entry(key, kind, group="", *, section="", files=None, depends_on=None):
    """构造计划器需要的索引条目对象。"""
    return IndexEntry(
        key=key,
        kind=kind,
        group=group,
        tags=[section] if section else [],
        files=files or [],
        source_bundles=[],
        depends_on=depends_on or [],
        complete=True,
        ext={"section": section} if section else {},
    )


def _file(path, role="text", content=b"x"):
    return LibraryFile(
        path=path,
        role=role,
        bytes=len(content),
        sha256=hashlib.sha256(content).hexdigest(),
    )


def _index(entries):
    return GenerationIndex(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source=SourceRef("1", "a" * 64),
        entries=entries,
    )


def _story_row(key, character_id, *, path=None):
    return {
        "key": key,
        "character_id": character_id,
        "program_path": path or f"stories/{key}.json",
    }


def _write_program(root, key, commands):
    path = root / "derived" / "stories" / f"{key}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"commands": commands}), encoding="utf-8")


def _role_catalog():
    return {
        "roster": [
            {
                "id": "1300065",
                "art_id": "111801000",
                "skins": [
                    {"art_id": "111801000", "variants": {"G": {"art_id": "111801000G"}}},
                    {"art_id": "111801001", "variants": {"G": {"art_id": "111801001G"}}},
                ],
                "live2d": [{"id": "l2d_11180100012", "path": "live2d/l2d_11180100012.json"}],
            },
            {
                "id": "111901000",
                "art_id": "111901000",
                "skins": [{"art_id": "111901000"}],
                "live2d": [],
            },
        ],
        "characters": [
            {"id": "1300065", "portrait_key": "portrait-flare"},
            {"id": "111901000", "portrait_key": "portrait-aqua"},
        ],
        "stories": [
            _story_row("hmn_11180100001", "1300065"),
            _story_row("hmr_11180100012", "1300065"),
            _story_row("men_11190100001", "111901000"),
        ],
        "live2d": {
            "l2d_11180100012": "live2d/l2d_11180100012.json",
            "l2d_11190100012": "live2d/l2d_11190100012.json",
        },
    }


def _role_entries():
    return [
        _entry("portrait-flare", "character", ""),
        _entry("portrait-aqua", "character", ""),
        _entry(
            "Assets/CharaStand111801000G.prefab", "charastand", "",
            files=[_file("portraits/flare.png", "texture")],
        ),
        _entry("Assets/CharaStand111801001G.prefab", "charastand"),
        _entry("Assets/CharaStand111901000G.prefab", "charastand"),
        _entry("Assets/Common_CharaIcon_M_111801000.png", "icon"),
        _entry("Assets/Common_CharaIcon_M_111801001.png", "icon"),
        _entry("Assets/Common_CharaIcon_M_111901000.png", "icon"),
        _entry("Assets/l2d_11180100012.prefab", "live2d", "l2d_11180100012"),
        _entry("Assets/l2d_11190100012.prefab", "live2d", "l2d_11190100012"),
        _entry(
            "Assets/Project/LazyAssets/General/Novel/Spine/Chara/Unit111801000/Prefabs/Chara111801000.prefab",
            "spine",
        ),
        _entry("Assets/Spine/Unit111901000/Prefabs/Chara111901000.prefab", "spine"),
        _entry("Assets/outv_111801000.acb", "voice", "outv_111801000"),
        _entry("Assets/outv_111901000.acb", "voice", "outv_111901000"),
        _entry("Assets/CharaEmo111801000G.prefab", "emo"),
        _entry("Assets/emo_unknown.prefab", "emo"),
    ]


def test_validate_delete_selection_requires_nonempty_selection_and_valid_values():
    with pytest.raises(ValueError, match="至少需要"):
        DotabyssModule.validate_delete_selection([], [])
    with pytest.raises(ValueError, match="字符串列表"):
        DotabyssModule.validate_delete_selection(None, [])
    with pytest.raises(ValueError, match="字符串列表"):
        DotabyssModule.validate_delete_selection([], ())
    with pytest.raises(ValueError, match="剧情键"):
        DotabyssModule.validate_delete_selection([], ["invalid"])
    with pytest.raises(ValueError, match="角色 ID"):
        DotabyssModule.validate_delete_selection([""], [])

    DotabyssModule.validate_delete_selection(["1300065", "1300065"], ["hmn_1"])


def test_plan_delete_character_includes_owned_assets_and_preserves_shared_or_guest_assets(tmp_path):
    catalog = _role_catalog()
    catalog["stories"].append(_story_row("hmn_11180100002", "1300065"))
    catalog["stories"].append(_story_row("hmn_11190100002", "111901000"))
    _write_program(tmp_path, "hmn_11180100001", [{"resource_key": "portrait-shared"}])
    _write_program(tmp_path, "hmn_11180100002", [{"op": "charaload", "args": ["1", "111901000G"]}])
    _write_program(tmp_path, "hmr_11180100012", [{"resource_key": "portrait-shared"}])
    _write_program(tmp_path, "hmn_11190100001", [{"resource_key": "portrait-aqua"}])
    entries = _role_entries() + [
        _entry("hmn_11180100001", "story", "hmn_11180100001", section="story-script", files=[_file("story/hmn_11180100001.txt")]),
        _entry("hmn_11180100002", "story", "hmn_11180100002", section="story-script", files=[_file("story/hmn_11180100002.txt")]),
        _entry("hmr_11180100011", "story", "hmr_11180100011", section="story-script", files=[_file("story/hmr_11180100011.txt")]),
        _entry("hmr_11180100012", "story", "hmr_11180100012", section="story-script", files=[_file("story/hmr_11180100012.txt")]),
        _entry("hmr_11180100013", "story", "hmr_11180100013", section="story-script", files=[_file("story/hmr_11180100013.txt")]),
        _entry("hmn_11190100001", "story", "hmn_11190100001", section="story-script", files=[_file("story/hmn_11190100001.txt")]),
        _entry("portrait-shared", "bg", "shared-bg"),
        _entry("voice-flare-story", "voice", "hmn_11180100001"),
        _entry("bgv-flare-story", "bgv", "hmn_11180100001_bgv"),
        _entry("voice-tavern", "voice", "hmr_11180100012"),
        _entry("bgv-tavern", "bgv", "hmr_11180100012_bgv"),
    ]

    plan = DotabyssModule().plan_delete(
        ["1300065"], [], _index(entries), catalog, None, generation_root=tmp_path
    )

    assert "Assets/CharaStand111801000G.prefab" in plan["keys"]
    assert "Assets/CharaStand111801001G.prefab" in plan["keys"]
    # 头像图标保留：删除后名册仍要显示该角色。
    assert "Assets/Common_CharaIcon_M_111801000.png" not in plan["keys"]
    assert "Assets/Common_CharaIcon_M_111801001.png" not in plan["keys"]
    assert "Assets/l2d_11180100012.prefab" in plan["keys"]
    assert any("Unit111801000" in key for key in plan["keys"])
    assert "Assets/outv_111801000.acb" in plan["keys"]
    assert {"hmn_11180100001", "hmn_11180100002", "hmr_11180100011", "hmr_11180100012", "hmr_11180100013"}.issubset(plan["keys"])
    assert {"voice-flare-story", "bgv-flare-story", "voice-tavern", "bgv-tavern"}.issubset(plan["keys"])
    assert "portrait-shared" not in plan["keys"]
    assert "Assets/CharaStand111901000G.prefab" not in plan["keys"]
    assert "Assets/outv_111901000.acb" not in plan["keys"]
    assert "Assets/CharaEmo111801000G.prefab" in plan["keys"]
    assert "Assets/emo_unknown.prefab" not in plan["keys"]
    assert "1300065" in plan["character_ids"]
    assert "111801001" in plan["art_ids"]


def test_plan_delete_episode_covers_tavern_scripts_audio_and_only_unshared_scene_assets(tmp_path):
    key = "hmr_11180100012"
    catalog = _role_catalog()
    catalog["roster"][0]["voiceGroups"] = [
        "hmr_11180100011", key, "hmr_11180100013"
    ]
    catalog["stories"] = [
        _story_row(key, "1300065"),
        _story_row("hmn_11180100001", "1300065"),
        _story_row("hmn_11190100001", "111901000"),
    ]
    _write_program(tmp_path, key, [
        {"op": "bg", "args": ["shared_bg.png"]},
        {"op": "subimage", "args": ["exclusive_fx.png"]},
        {"op": "charaload", "args": ["1", "111801000G"]},
    ])
    _write_program(tmp_path, "hmn_11180100001", [{"op": "bg", "args": ["shared_bg.png"]}])
    _write_program(tmp_path, "hmn_11190100001", [])
    entries = [
        _entry(key, "story", key, section="story-script", files=[_file(f"story/{key}.txt")]),
        _entry("hmr_11180100011", "story", "hmr_11180100011", section="story-script", files=[_file("story/a.txt")]),
        _entry("hmr_11180100013", "story", "hmr_11180100013", section="story-script", files=[_file("story/c.txt")]),
        _entry("hmn_11180100001", "story", "hmn_11180100001", section="story-script", files=[_file("story/live.txt")]),
        _entry("hmn_11190100001", "story", "hmn_11190100001", section="story-script", files=[_file("story/other.txt")]),
        _entry("story-voice", "voice", key),
        _entry("story-bgv", "bgv", key + "_bgv"),
        _entry("sibling-voice-a", "voice", "hmr_11180100011"),
        _entry("sibling-bgv-a", "bgv", "hmr_11180100011_bgv"),
        _entry("sibling-voice-c", "voice", "hmr_11180100013"),
        _entry("sibling-bgv-c", "bgv", "hmr_11180100013_bgv"),
        _entry("Assets/UI/BG/Novel/shared_bg.png", "bg", "shared_bg"),
        _entry("Assets/UI/BG/Novel/exclusive_fx.png", "bg", "exclusive_fx"),
        _entry("Assets/CharaStand111801000G.prefab", "charastand"),
        _entry("Assets/outv_111801000.acb", "voice", "outv_111801000"),
    ]

    plan = DotabyssModule().plan_delete(
        [], [key], _index(entries), catalog, None, generation_root=tmp_path
    )

    assert {key, "hmr_11180100011", "hmr_11180100013"}.issubset(plan["keys"])
    assert plan["story_keys"] == ["hmr_11180100011", key, "hmr_11180100013"]
    assert {
        "story-voice", "story-bgv",
        "sibling-voice-a", "sibling-bgv-a", "sibling-voice-c", "sibling-bgv-c",
        "Assets/UI/BG/Novel/exclusive_fx.png",
    }.issubset(plan["keys"])
    assert "Assets/UI/BG/Novel/shared_bg.png" not in plan["keys"]
    assert "Assets/CharaStand111801000G.prefab" not in plan["keys"]
    assert "hmn_11180100001" not in plan["keys"]
    assert "hmn_11190100001" not in plan["keys"]
    assert "Assets/outv_111801000.acb" not in plan["keys"]
    assert "111801000" not in plan["character_ids"]


def test_plan_delete_includes_overlay_only_stand_unless_surviving_story_references_it(tmp_path):
    target = "111801000"
    other = "222222000"
    story = "hmn_22222200001"
    stand_g = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
        "CharaStand111801000G.prefab"
    )
    stand_x = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/X/"
        "CharaStand111801000X.prefab"
    )
    other_stand = "Assets/CharaStand222222000G.prefab"
    catalog = {
        "roster": [
            {"id": target, "art_id": target, "skins": [{"art_id": target}]},
            {"id": other, "art_id": other, "skins": [{"art_id": other}]},
        ],
        "characters": [],
        "stories": [],
    }
    index = _index([
        _entry(stand_g, "charastand"),
        _entry(other_stand, "charastand"),
        _entry("Assets/outv_111801000.acb", "voice", "outv_111801000"),
        _entry("Assets/outv_222222000.acb", "voice", "outv_222222000"),
    ])
    overlay = {
        "entries": [{"key": stand_x, "kind": "charastand", "group": "CharaStand111801000X"}]
    }

    without_reference = DotabyssModule.plan_delete(
        [target], [], index, catalog, overlay, generation_root=tmp_path / "empty"
    )

    assert stand_g in without_reference["keys"]
    assert stand_x in without_reference["keys"]
    assert other_stand not in without_reference["keys"]
    assert "Assets/outv_222222000.acb" not in without_reference["keys"]

    catalog["stories"] = [_story_row(story, other)]
    index = _index([
        *index.entries,
        _entry(story, "story", story, section="story-script", files=[_file("story/guest.txt")]),
    ])

    g_root = tmp_path / "live-g"
    _write_program(g_root, story, [{"op": "charaload", "args": ["1", "111801000G"]}])
    with_g_reference = DotabyssModule.plan_delete(
        [target], [], index, catalog, overlay, generation_root=g_root
    )

    assert stand_g not in with_g_reference["keys"]
    assert stand_x in with_g_reference["keys"]

    live_root = tmp_path / "live-x"
    _write_program(live_root, story, [{"op": "charaload", "args": ["1", "111801000X"]}])
    with_reference = DotabyssModule.plan_delete(
        [target], [], index, catalog, overlay, generation_root=live_root
    )

    assert stand_g in with_reference["keys"]
    assert stand_x not in with_reference["keys"]
    assert other_stand not in with_reference["keys"]
    assert "Assets/outv_222222000.acb" not in with_reference["keys"]


def test_plan_delete_uses_passed_catalog_index_and_generation_root_for_bare_module(tmp_path):
    story = "hmn_12345600001"
    _write_program(tmp_path, story, [{"resource_key": "Assets/OnlyHere.prefab"}])
    catalog = {"stories": [_story_row(story, "123456000")], "roster": [], "characters": []}
    index = _index([
        _entry(story, "story", story, section="story-script", files=[_file("story/script.txt")]),
        _entry("Assets/OnlyHere.prefab", "asset", "only"),
    ])

    plan = DotabyssModule().plan_delete([], [story], index, catalog, None, generation_root=tmp_path)

    assert plan["keys"] == sorted([story, "Assets/OnlyHere.prefab"])
    assert plan["story_keys"] == [story]


def test_plan_delete_without_generation_root_does_not_read_cwd_story_files(tmp_path, monkeypatch):
    story = "hmn_12345600001"
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stories").mkdir()
    (tmp_path / "stories" / f"{story}.json").write_text(
        json.dumps({"commands": [{"resource_key": "Assets/CwdOnly.prefab"}]}),
        encoding="utf-8",
    )
    catalog = {"stories": [_story_row(story, "123456000")], "roster": [], "characters": []}
    index = _index([
        _entry(story, "story", story, section="story-script", files=[_file("story/script.txt")]),
        _entry("Assets/CwdOnly.prefab", "asset", "only"),
    ])

    plan = DotabyssModule().plan_delete([], [story], index, catalog, None)

    assert plan["keys"] == [story]


def test_plan_delete_unknown_selection_returns_empty_groups():
    plan = DotabyssModule().plan_delete(
        ["999999999"], ["hmn_99999999901"], _index([]), {}, None
    )
    assert plan == {"keys": [], "story_keys": [], "character_ids": [], "art_ids": []}


def test_filter_delete_artifacts_removes_documents_but_keeps_catalog_rows():
    remove_story = "hmr_11180100012"
    preserve_story = "hmn_11190100001"
    model_id = "l2d_11180100012"
    catalog = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "1", "catalog_hash": "a" * 64},
        "source_mode": "offline_snapshot",
        "characters": [{"id": "1300065"}, {"id": "111901000"}],
        "roster": [
            {"id": "1300065", "art_id": "111801000", "skins": [{"art_id": "111801001"}]},
            {"id": "111901000", "art_id": "111901000", "skins": []},
        ],
        "stories": [_story_row(remove_story, "1300065"), _story_row(preserve_story, "111901000")],
        "live2d": {
            model_id: f"live2d/{model_id}.json",
            "l2d_11190100012": "live2d/l2d_11190100012.json",
        },
    }
    stand_key = "Assets/CharaStand111801000G.prefab"
    portrait = hashlib.sha256(stand_key.encode()).hexdigest()[:32]
    payloads = {
        "catalog.json": json.dumps(catalog).encode(),
        f"stories/{remove_story}.json": b"{}",
        f"stories/{remove_story[:-1]}1.json": b"{}",
        f"stories/{remove_story[:-1]}3.json": b"{}",
        f"stories/{preserve_story}.json": b"{}",
        "voices/1300065.json": b"{}",
        "voices/111801000.json": b"{}",
        f"portraits/{portrait}.json": b"{}",
        f"live2d/{model_id}.json": b"{}",
        "live2d/l2d_11190100012.json": b"{}",
        "unused.json": b"{}",
    }
    plan = {
        "keys": [stand_key],
        "story_keys": [remove_story],
        "character_ids": ["1300065"],
        "art_ids": ["111801000", "111801001"],
    }

    filtered = DotabyssModule.filter_delete_artifacts(payloads, plan)

    assert "catalog.json" in filtered
    for path in (
        f"stories/{remove_story}.json",
        f"stories/{remove_story[:-1]}1.json",
        f"stories/{remove_story[:-1]}3.json",
        "voices/1300065.json",
        "voices/111801000.json",
        f"portraits/{portrait}.json",
        f"live2d/{model_id}.json",
    ):
        assert path not in filtered
    assert "unused.json" in filtered
    result_catalog = json.loads(filtered["catalog.json"])
    assert result_catalog["schema"] == catalog["schema"]
    assert result_catalog["game"] == catalog["game"]
    assert result_catalog["generation"] == catalog["generation"]
    assert result_catalog["source"] == catalog["source"]
    assert result_catalog["source_mode"] == catalog["source_mode"]
    # 目录行保留：角色仍有名字与头像，资源状态由索引决定，可重新下载。
    assert [row["id"] for row in result_catalog["characters"]] == ["1300065", "111901000"]
    assert [row["id"] for row in result_catalog["roster"]] == ["1300065", "111901000"]
    assert [row["key"] for row in result_catalog["stories"]] == [remove_story, preserve_story]
    # 动态模型文档已删，目录里的模型引用必须一起清掉。
    assert list(result_catalog["live2d"]) == ["l2d_11190100012"]


@pytest.mark.parametrize(
    ("selection", "expected_deleted"),
    [
        ("story", {"hmn_11180100001"}),
        ("character", {"hmn_11180100001", "hmn_11180100002"}),
    ],
    ids=["single-story", "whole-character"],
)
def test_filter_delete_artifacts_marks_deleted_stories_unplayable(
    tmp_path, selection, expected_deleted
):
    same_character = ["hmn_11180100001", "hmn_11180100002"]
    other_story = "hmn_11190100001"
    rows = [
        {
            **_story_row(key, "1300065"),
            "playable": True,
            "blockers": [],
        }
        for key in same_character
    ] + [{
        **_story_row(other_story, "111901000"),
        "playable": True,
        "blockers": [],
    }]
    catalog = {
        "characters": [{"id": "1300065"}, {"id": "111901000"}],
        "roster": [
            {"id": "1300065", "art_id": "111801000"},
            {"id": "111901000", "art_id": "111901000"},
        ],
        "stories": rows,
    }
    if selection == "story":
        plan = DotabyssModule.plan_delete(
            [], [same_character[0]], _index([]), catalog, None,
            generation_root=tmp_path,
        )
    else:
        plan = DotabyssModule.plan_delete(
            ["1300065"], [], _index([]), catalog, None,
            generation_root=tmp_path,
        )
    assert set(plan["story_keys"]) == expected_deleted
    payloads = {
        "catalog.json": json.dumps(catalog).encode(),
        **{f"stories/{row['key']}.json": b"{}" for row in rows},
    }

    filtered = DotabyssModule.filter_delete_artifacts(payloads, plan)
    result_rows = {
        row["key"]: row for row in json.loads(filtered["catalog.json"])["stories"]
    }

    for key in expected_deleted:
        assert f"stories/{key}.json" not in filtered
        assert result_rows[key]["playable"] is False
        assert "已删除，可重新下载" in result_rows[key]["blockers"]
    for key in set(result_rows) - expected_deleted:
        assert result_rows[key] == next(row for row in rows if row["key"] == key)
        assert f"stories/{key}.json" in filtered


def test_filter_delete_overlay_filters_keys_and_directory_patch_and_returns_none_when_empty():
    document = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "entries": [{"key": "remove-key"}, {"key": "keep-key"}],
        "catalog": {
            "stories": [_story_row("hmn_11180100001", "1300065"), _story_row("hmn_11190100001", "111901000")],
            "characters": [{"id": "1300065"}, {"id": "111901000"}],
            "roster": [
                {"id": "1300065", "art_id": "111801000", "skins": []},
                {"id": "111901000", "art_id": "111901000", "skins": []},
            ],
            "live2d": {"l2d_11180100012": "live2d/a.json"},
        },
    }
    plan = {
        "keys": ["remove-key"],
        "story_keys": ["hmn_11180100001"],
        "character_ids": ["1300065"],
        "art_ids": ["111801000"],
    }

    filtered = DotabyssModule.filter_delete_overlay(document, plan)

    assert filtered is not None
    assert filtered["schema"] == document["schema"]
    assert filtered["game"] == document["game"]
    assert filtered["generation"] == document["generation"]
    assert filtered["entries"] == [{"key": "keep-key"}]
    assert [row["id"] for row in filtered["catalog"]["roster"]] == ["111901000"]
    assert [row["id"] for row in filtered["catalog"]["characters"]] == ["111901000"]
    assert [row["key"] for row in filtered["catalog"]["stories"]] == ["hmn_11190100001"]
    assert filtered["catalog"]["live2d"] == {}

    empty = {"schema": 1, "game": "dotabyss", "generation": "g0001", "entries": [], "catalog": {}}
    assert DotabyssModule.filter_delete_overlay(empty, plan) is None


def test_filter_delete_overlay_removes_story_segments_and_derived_placeholders():
    """overlay 里的分段语音、派生占位与动态模型随剧情/角色删除一起消失。"""
    stand = "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/X/CharaStand111801000X.prefab"
    portrait_hash = hashlib.sha256(stand.encode("utf-8")).hexdigest()[:32]
    story_path = "Assets/Project/LazyAssets/R18-Only/Sound/Cri/WebGL/workunit_novel_r18_voice/chara/chara_111801000"
    document = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "entries": [
            {"key": f"{story_path}/hmr_11180100011.acb"},
            {"key": f"{story_path}/hmr_11180100012.acb"},
            {"key": f"{story_path}/hmr_11180100013.acb"},
            {"key": f"{story_path.replace('111801000', '111901000')}/hmr_11190100011.acb"},
            {"key": "derived/stories/hmr_11180100012.json"},
            {"key": "derived/stories/hmr_11190100012.json"},
            {"key": "derived/voices/111801000.json"},
            {"key": "derived/voices/111901000.json"},
            {"key": f"derived/portraits/{portrait_hash}.json"},
            {"key": "derived/portraits/keep.json"},
            {"key": "derived/live2d/l2d_11180100012.json"},
            {"key": "derived/live2d/l2d_11190100012.json"},
        ],
        "catalog": {
            "stories": [
                _story_row("hmr_11180100012", "111801000"),
                _story_row("hmr_11190100012", "111901000"),
            ],
            "characters": [{"id": "111801000"}, {"id": "111901000"}],
            "roster": [
                {"id": "1300065", "art_id": "111801000", "skins": []},
                {"id": "1300066", "art_id": "111901000", "skins": []},
            ],
            "live2d": {
                "l2d_11180100012": "live2d/l2d_11180100012.json",
                "l2d_11190100012": "live2d/l2d_11190100012.json",
            },
        },
    }
    plan = {
        "keys": [
            stand,
            f"{story_path}/hmr_11180100011.acb",
            f"{story_path}/hmr_11180100012.acb",
            f"{story_path}/hmr_11180100013.acb",
        ],
        "story_keys": ["hmr_11180100012"],
        "character_ids": ["111801000"],
        "art_ids": ["111801000"],
    }

    filtered = DotabyssModule.filter_delete_overlay(document, plan)

    assert filtered is not None
    assert {row["key"] for row in filtered["entries"]} == {
        f"{story_path.replace('111801000', '111901000')}/hmr_11190100011.acb",
        "derived/stories/hmr_11190100012.json",
        "derived/voices/111901000.json",
        "derived/portraits/keep.json",
        "derived/live2d/l2d_11190100012.json",
    }
    assert [row["id"] for row in filtered["catalog"]["characters"]] == ["111901000"]
    assert [row["key"] for row in filtered["catalog"]["stories"]] == ["hmr_11190100012"]
    assert list(filtered["catalog"]["live2d"]) == ["l2d_11190100012"]
