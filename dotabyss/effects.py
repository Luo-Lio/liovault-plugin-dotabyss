"""像素深渊的演出特效导出入口。

实现在 :mod:`collector.effects`（与闪耀星骑士共用同一套预制体解析）。
保留这个模块是为了让 ``games.dotabyss.module`` 与既有测试继续按游戏内路径
导入，不改变调用方。
"""

from collector.effects import (
    EFFECT_FORMAT,
    EFFECT_VERSION,
    EffectEmpty,
    EffectError,
    EffectExport,
    export_effect,
)

__all__ = [
    "EFFECT_FORMAT",
    "EFFECT_VERSION",
    "EffectEmpty",
    "EffectError",
    "EffectExport",
    "export_effect",
]
