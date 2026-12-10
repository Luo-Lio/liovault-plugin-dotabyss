"""DOTABYSS 主数据剧情系列归类的合成测试。"""

import pytest

from tests.games.dotabyss_fixtures import master_tables


def _characters(*rows):
    """构造 ``m_novel_characters`` 行（key/标题/角色列与实测一致）。"""
    return [list(row) for row in rows]


def _character_row(character_id, key, title):
    """按实测列形状拼一条 ``m_novel_characters`` 行。"""
    return [character_id, key, key[:-1], title, "", character_id, 1, 0, 1, 1, 1]


def _skin_row(skin_id, key, title, group="0"):
    """按实测列形状拼一条 ``m_novel_character_skins`` 行。"""
    return [skin_id, skin_id, key, group, title, "", 0, 0, 0]


def _series_by_key(tables):
    """解析主数据并返回 key → series 映射。"""
    from games.dotabyss.masterdata import MasterData

    return {story.key: story.series for story in MasterData(tables).stories()}


def test_m_novel_characters_splits_hmn_and_hmr_by_key_prefix():
    """同一张表里的 hmn_ 归角色剧情、hmr_ 归酒馆剧情。"""
    tables = master_tables(include_story=False)
    tables["m_novel_characters"] = _characters(
        _character_row(1, "hmn_10010010001", "日常その１"),
        _character_row(1, "hmr_10010010011", "酒場その１"),
        _character_row(2, "hmr_10020010011", "酒場その２"),
    )

    series = _series_by_key(tables)

    assert series == {
        "hmn_10010010001": "chara",
        "hmr_10010010011": "tavern",
        "hmr_10020010011": "tavern",
    }


def test_m_novel_character_skins_supplements_series_by_prefix():
    """衣装表只补主表没有的 key，并按前缀归到角色或酒馆。"""
    tables = master_tables(include_story=False)
    tables["m_novel_characters"] = _characters(
        _character_row(1, "hmr_10010010011", "酒場その１"),
    )
    tables["m_novel_character_skins"] = [
        _skin_row(20, "hmr_10010010021", "衣装酒場", "hmr_1001001002"),
        _skin_row(21, "hmn_10010010031", "衣装日常", "0"),
    ]

    series = _series_by_key(tables)

    assert series == {
        "hmr_10010010011": "tavern",
        "hmr_10010010021": "tavern",
        "hmn_10010010031": "chara",
    }


def test_m_novel_character_skins_duplicate_keeps_primary_record():
    """衣装表与主表重复的 key 不报冲突，保留主表标题。"""
    from games.dotabyss.masterdata import MasterData

    tables = master_tables(include_story=False)
    tables["m_novel_characters"] = _characters(
        _character_row(1, "hmr_10010010011", "酒場・本編"),
    )
    tables["m_novel_character_skins"] = [
        _skin_row(20, "hmr_10010010011", "酒場・衣装名", "hmr_1001001001"),
    ]

    stories = MasterData(tables).stories()

    assert [(story.key, story.title) for story in stories] == [
        ("hmr_10010010011", "酒場・本編"),
    ]


def test_master_data_without_story_tables_returns_nothing():
    """空主数据不产生任何剧情记录。"""
    assert _series_by_key(master_tables(include_story=False)) == {}


def test_story_for_key_resolves_continuations_to_the_first_part():
    """续篇 key 归到主表第一话；没有父条目的键不硬猜。"""
    from games.dotabyss.masterdata import MasterData

    tables = master_tables(include_story=False)
    tables["m_novel_characters"] = _characters(
        _character_row(1, "hmr_10010010011", "酒場その１"),
    )
    master = MasterData(tables)

    first = master.story_for_key("hmr_10010010011")
    second = master.story_for_key("hmr_10010010012")
    assert first is not None and first.key == "hmr_10010010011"
    assert second is first
    assert master.story_for_key("hmr_20020020012") is None
    assert master.story_for_key("not-a-story") is None


def test_story_with_empty_title_is_rejected():
    """标题为空的记录明确报错，而不是生成无名剧情。"""
    from games.dotabyss.masterdata import MasterData

    tables = master_tables(include_story=False)
    tables["m_novel_characters"] = _characters(
        _character_row(1, "hmr_10010010011", ""),
    )

    with pytest.raises(ValueError, match="剧情标题为空"):
        MasterData(tables)


def test_character_skins_group_gx_variants_and_keep_skin_order():
    """同一 art id 的 G/X 合并成一套衣装，不同 art id 是不同皮肤。"""
    from games.dotabyss.masterdata import MasterData

    tables = master_tables(include_story=False)
    tables["m_characters"] = [[1, "Alice"]]
    tables["m_character_skins"] = [
        [10, 1, 1, 1, "基本", "说明", "台词", 0, 0, 0, 0, "100100100G", "bg"],
        [11, 1, 2, 1, "おしごと", "", "", 0, 0, 0, 0, "100100100X", "bg"],
        [12, 1, 1, 2, "水着", "", "", 0, 0, 0, 0, "100100101G", "bg"],
    ]

    master = MasterData(tables)
    skins = master.skins_for(1)

    assert [skin.art_id for skin in skins] == ["100100100", "100100101"]
    assert skins[0].label == "基本"
    assert skins[0].variants == {"G": "100100100G", "X": "100100100X"}
    assert skins[1].order == 2
    assert skins[1].variants == {"G": "100100101G"}
    assert master.art_for_character(1) == "100100100G"
    assert master.character_for_art("100100101G") == 1
    assert master.character_ids() == [1]
    assert master.skins_for(2) == ()
