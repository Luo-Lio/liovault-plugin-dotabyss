import json

from games.dotabyss.batch import expand_story_keys, story_keys_for_character


def test_story_keys_for_character_filters_hmn_men_hmr_and_r18_only():
    stories = [
        {"key": "hmn_2", "series": "chara", "character_id": "12"},
        {"key": "hmn_numeric", "series": "chara", "character_id": 12},
        {"key": "men_1", "series": "home", "character_id": "12"},
        {"key": "hmr_3", "series": "tavern", "character_id": "12"},
        {"key": "hmr_1", "series": "tavern", "character_id": "12"},
        {"key": "mas_4", "series": "main", "character_id": "12"},
        {"key": "hmn_1", "series": "home", "character_id": "other"},
        {"key": "hmr_3", "series": "tavern", "character_id": "12"},
        None,
        {"key": 4, "character_id": "12"},
    ]

    assert story_keys_for_character(stories, 12) == ["hmn_2", "hmr_1", "hmr_3", "men_1"]
    assert story_keys_for_character(stories, 12, r18_only=True) == ["hmr_1", "hmr_3"]


def test_story_keys_for_character_returns_empty_list_for_bad_input():
    assert story_keys_for_character(None, 12) == []
    assert story_keys_for_character([None, "bad", {}], 12) == []


def test_expand_story_keys_maps_program_references_and_dependencies(tmp_path):
    story_key = "hmr_10110100022"
    stories_dir = tmp_path / "stories"
    stories_dir.mkdir()
    (stories_dir / f"{story_key}.json").write_text(json.dumps({
        "commands": [
            {
                "resource_key": "Assets/Direct/prefab.prefab",
                "voice": "assets/voice/vc_123_take.m4a",
                "audio": "assets/audio/bgv_456_take.m4a",
                "resource": "assets/music/bgm0024.ogg",
                "model": "l2d_1001",
                "nested": {"resource": "assets/sound/se5030001.wav"},
            },
            {
                "op": "dotprefabload",
                "args": ["fx", "Novel/VariantEffect/Unit100201000G/LeftSmorkEffect"],
                "effect": "effects/deadbeef.json",
            },
        ],
        "actors": [{"resource_key": "Assets/Stand/CharaStand.prefab"}],
    }), encoding="utf-8")

    entries = [
        {"key": story_key, "kind": "story", "group": story_key},
        {"key": "story-voice", "kind": "voice", "group": story_key},
        {"key": "story-bgv", "kind": "bgv", "group": story_key + "_bgv"},
        {"key": "wrong-story-bgv", "kind": "bgv", "group": story_key},
        {"key": "wrong-story-voice", "kind": "voice", "group": story_key + "_bgv"},
        {
            "key": "Assets/Direct/prefab.prefab", "kind": "asset", "group": "direct",
            "depends_on": ["dependency-one", "missing-dependency"],
        },
        {"key": "Assets/Stand/CharaStand.prefab", "kind": "charastand", "group": "stand"},
        {"key": "voice-acb", "kind": "voice", "group": "voice_123"},
        {"key": "unrelated-123", "kind": "other", "group": "asset_123"},
        {"key": "bgv-acb", "kind": "bgv", "group": "ambience_456_bgv"},
        {"key": "bgm-track", "kind": "bgm", "group": "bgm0024"},
        {"key": "se-track", "kind": "se", "group": "se5030001"},
        {"key": "live2d-model", "kind": "live2d", "group": "l2d_1001"},
        {
            "key": (
                "Assets/Project/LazyAssets/General/Novel/VariantEffect/"
                "Unit100201000G/LeftSmorkEffect.prefab"
            ),
            "kind": "effect",
            "group": "novel-variant-effect",
            "depends_on": ["effect-texture"],
        },
        {"key": "effect-texture", "kind": "texture", "group": "effect-dep"},
        {"key": "dependency-one", "kind": "texture", "group": "dep1", "depends_on": ["dependency-two"]},
        {"key": "dependency-two", "kind": "texture", "group": "dep2"},
        None,
        {"kind": "asset", "group": "malformed"},
    ]

    selected, missing = expand_story_keys(tmp_path, entries, [story_key])

    assert selected == sorted({
        story_key,
        "story-voice",
        "story-bgv",
        "Assets/Direct/prefab.prefab",
        "Assets/Stand/CharaStand.prefab",
        "bgm-track",
        "se-track",
        "live2d-model",
        (
            "Assets/Project/LazyAssets/General/Novel/VariantEffect/"
            "Unit100201000G/LeftSmorkEffect.prefab"
        ),
        "effect-texture",
        "dependency-one",
        "dependency-two",
    })
    # 只带本章匹配 kind 的语音组；不会误选相近组名或角色鉴赏语音。
    assert "story-voice" in selected
    assert "story-bgv" in selected
    assert "wrong-story-bgv" not in selected
    assert "wrong-story-voice" not in selected
    assert "voice-acb" not in selected
    assert "bgv-acb" not in selected
    assert missing == []


def test_expand_story_keys_selects_missing_portraits_and_backgrounds(tmp_path):
    """立绘/背景尚未解析时，仍按脚本引用把清单条目带进整章下载。"""
    story_key = "hmr_11180100112"
    stories_dir = tmp_path / "stories"
    stories_dir.mkdir()
    (stories_dir / f"{story_key}.json").write_text(json.dumps({
        "commands": [
            {"op": "charaload", "args": ["s1:chara_1", "111801001G", "フレア"]},
            {"op": "charaload", "args": ["s1:chara_2", "111901001G", "アクア"]},
            {"op": "bg", "args": ["abg13000a"]},
            {"op": "l2dshow", "args": ["l2d_11180100112"]},
        ],
        "actors": {
            "s1:chara_1": {"id": "111801001G", "name": "フレア"},
            "s1:chara_2": {"id": "111901001G", "name": "アクア"},
        },
    }), encoding="utf-8")

    flare_key = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
        "CharaStand111801001G.prefab"
    )
    aqua_key = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
        "CharaStand111901001G.prefab"
    )
    base_key = (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/"
        "CharaStand111801000G.prefab"
    )
    background_key = (
        "Assets/Project/LazyAssets/General/UI/BG/Novel/abg13000a.png"
    )
    model_key = (
        "Assets/Project/LazyAssets/R18-Only/Novel/MainChara/"
        "hmr_11180100112/l2d_11180100112/l2d_11180100112.prefab"
    )
    entries = [
        {"key": story_key, "kind": "story", "group": story_key},
        {"key": flare_key, "kind": "charastand", "group": "CharaStand111801001G"},
        {"key": aqua_key, "kind": "charastand", "group": "CharaStand111901001G"},
        {"key": base_key, "kind": "charastand", "group": "CharaStand111801000G"},
        {"key": background_key, "kind": "bg", "group": "abg13000a"},
        {"key": model_key, "kind": "live2d", "group": "l2d_11180100112"},
    ]

    selected, missing = expand_story_keys(tmp_path, entries, [story_key])

    assert selected == sorted({
        story_key,
        flare_key,
        aqua_key,
        background_key,
        model_key,
    })
    assert base_key not in selected
    assert missing == []


def test_expand_story_keys_adds_other_tavern_segment_scripts(tmp_path):
    story_key = "hmr_10110100022"
    stories_dir = tmp_path / "stories"
    stories_dir.mkdir()
    (stories_dir / f"{story_key}.json").write_text(
        json.dumps({"commands": []}), encoding="utf-8"
    )
    entries = [
        {"key": "hmr_10110100021", "kind": "story", "section": "story-script", "role": "text"},
        {"key": story_key, "kind": "story", "section": "story-script", "role": "text"},
        {"key": "hmr_10110100023", "kind": "story", "section": "story-script", "role": "text"},
        {"key": "hmr_10110100031", "kind": "story", "section": "story-script", "role": "text"},
    ]

    selected, missing = expand_story_keys(tmp_path, entries, [story_key])

    assert selected == sorted({
        "hmr_10110100021",
        "hmr_10110100022",
        "hmr_10110100023",
    })
    assert missing == []


def test_expand_story_keys_keeps_missing_story_keys_and_reports_bad_programs(tmp_path):
    stories_dir = tmp_path / "stories"
    stories_dir.mkdir()
    (stories_dir / "hmn_bad.json").write_text("{bad json", encoding="utf-8")
    (stories_dir / "hmr_shape.json").write_text("[]", encoding="utf-8")
    entries = [None, "bad", {"group": "invalid-without-key"}]

    selected, missing = expand_story_keys(
        tmp_path,
        entries,
        ["hmr_missing", "hmn_bad", "hmr_shape", "hmr_missing"],
    )

    assert selected == ["hmn_bad", "hmr_missing", "hmr_shape"]
    assert missing == ["hmn_bad", "hmr_missing", "hmr_shape"]


def test_expand_story_keys_falls_back_to_seed_program_for_references(tmp_path):
    """首次在线下载没有本地程序时，用 seed 程序展开立绘与动画引用。"""
    story_key = "hmn_10110100001"
    fallback = tmp_path / "seed" / "derived"
    (fallback / "stories").mkdir(parents=True)
    (fallback / "stories" / f"{story_key}.json").write_text(json.dumps({
        "commands": [{"op": "charaload", "args": ["chara_1", "101101000G"]}],
        "actors": {
            "chara_1": {"resource_key": "Assets/Stand/CharaStand101101000G.prefab"},
        },
    }), encoding="utf-8")
    entries = [
        {"key": story_key, "kind": "story", "section": "story-script", "role": "text"},
        {
            "key": "Assets/Stand/CharaStand101101000G.prefab",
            "kind": "charastand",
            "group": "CharaStand101101000G",
        },
    ]

    selected, missing = expand_story_keys(
        tmp_path / "live", entries, [story_key], fallback_derived_root=fallback
    )

    assert missing == []
    assert "Assets/Stand/CharaStand101101000G.prefab" in selected


def test_expand_story_keys_without_any_program_keeps_script_only(tmp_path):
    """本地与 seed 都没有程序时只保留脚本键，并如实报告缺程序。"""
    story_key = "hmn_10110100002"
    entries = [
        {"key": story_key, "kind": "story", "section": "story-script", "role": "text"},
    ]

    selected, missing = expand_story_keys(
        tmp_path / "live",
        entries,
        [story_key],
        fallback_derived_root=tmp_path / "empty-seed",
    )

    assert selected == [story_key]
    assert missing == [story_key]
