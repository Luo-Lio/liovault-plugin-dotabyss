# -*- coding: utf-8 -*-
"""DOTABYSS 更新 provider 的基础资料范围。"""

from games.dotabyss.update_provider import PROVIDER


def test_light_scope_takes_story_and_character_icons_only():
    """基础资料不再整段取 icon:商店、横幅、扭蛋等界面贴图不在范围内。"""
    alternatives = PROVIDER.light_payload["alternatives"]

    assert alternatives[0] == {"sections": ["story-script", "story-s"]}
    prefixes = alternatives[1]["prefixes"]
    assert any("Icon/CharaIcon/" in prefix for prefix in prefixes)
    assert any("Icon/CharaCutin/" in prefix for prefix in prefixes)
    assert not any(
        marker in prefix
        for prefix in prefixes
        for marker in ("/Shop/", "/Gacha/", "/Banner", "/Item/", "/Enemy/")
    )
