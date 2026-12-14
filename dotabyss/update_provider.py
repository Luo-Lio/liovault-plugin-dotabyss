# -*- coding: utf-8 -*-
"""DOTABYSS 的更新范围、下载清单元数据与公开版本检查。"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

from core.library.layout import active_index_path
from core.game_update_contract import (
    UpdateContext,
    UpdateMode,
    base_item,
    estimate_update_bytes,
    readable_error,
    short_version,
)

from games.dotabyss.module import MANIFEST_RULES_VERSION


MODES = (
    UpdateMode(
        id="light",
        label="基础资料",
        description="刷新公开目录,取角色头像、剧情标题与剧情缩略图,不含语音、Live2D 与立绘。",
    ),
    UpdateMode(
        id="full",
        label="完整资源",
        description="全范围更新,包含剧情、语音、Live2D、背景与立绘。",
    ),
)


class DotabyssUpdateProvider:
    """DOTABYSS 的更新 provider。"""

    modes = MODES
    uses_manifest = True
    manifest_rules_version = MANIFEST_RULES_VERSION
    # 基础资料只需要剧情脚本、剧情缩略图与角色图标；`icon` 段还含商店、
    # 横幅、扭蛋等观看层自绘界面不读的贴图，用候选组表达并集而不是整段取回。
    light_payload = {
        "alternatives": [
            {"sections": ["story-script", "story-s"]},
            {"prefixes": [
                "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/",
                "Assets/Project/LazyAssets/R18-Only/Icon/CharaCutin/",
                "Assets/Project/LazyAssets/General/Icon/CharaIcon/",
            ]},
        ],
    }

    def default_manifest_cdn(self) -> str:
        """DOTABYSS 的清单刷新走自己的 TLS 1.3 直连，不用外部 CDN 参数。"""
        return ""

    def check(self, ctx: UpdateContext) -> dict[str, Any]:
        """比较官方公开 catalog 与已安装版本，判断 DOTABYSS 是否可更新。"""
        current_version = str(ctx.pointer.get("source_asset_version") or "")
        try:
            from collector.fetch import tls13_opener
            from games.dotabyss.module import local_catalog_available
            from games.dotabyss.update import installed_catalog_path, latest_catalog

            active_opener = ctx.opener if ctx.opener is not None else tls13_opener()
            candidate = latest_catalog(
                ctx.catalog_cache_root,
                opener=active_opener,
                refresh=ctx.refresh,
                timeout=ctx.network_timeout,
                preferred_catalog=installed_catalog_path(
                    ctx.index_path,
                    cache_dir=ctx.catalog_cache_root,
                ),
            )
            latest_version = candidate.asset_version
            if not isinstance(latest_version, str) or not latest_version:
                raise ValueError("catalog 未生成有效资源版本")
            local_ready = local_catalog_available()
        except Exception as exc:  # noqa: BLE001 - 更新检查失败只影响该游戏状态
            return base_item(
                "dotabyss",
                ctx.name,
                True,
                "unknown",
                ctx.checked_at,
                current_version=short_version(current_version),
                title="暂时无法检查更新",
                reason=f"检查 DOTABYSS 公开版本失败：{readable_error(exc)}",
            )

        if latest_version == current_version:
            return base_item(
                "dotabyss",
                ctx.name,
                True,
                "current",
                ctx.checked_at,
                current_version=short_version(current_version),
                latest_version=short_version(latest_version),
                title="已是最新",
                notes="公开目录没有比资源库更新的素材。",
            )

        size_bytes = None
        size_source = None
        if local_ready:
            try:
                index_doc = json.loads(ctx.index_path.read_text(encoding="utf-8"))
                # 只有清单已经是这一版时才把差集当增量；旧清单的差集没有意义。
                if (
                    isinstance(index_doc, Mapping)
                    and index_doc.get("source_asset_version") == latest_version
                ):
                    size_bytes = estimate_update_bytes(
                        index_doc, active_index_path(ctx.library_root, "dotabyss")
                    )
                    if size_bytes is not None:
                        size_source = "download-delta"
            except (OSError, ValueError, TypeError):
                pass

        if local_ready:
            return base_item(
                "dotabyss",
                ctx.name,
                True,
                "available",
                ctx.checked_at,
                current_version=short_version(current_version),
                latest_version=short_version(latest_version),
                title="有更新",
                notes=(
                    "启动时会自动更新基础资料(角色头像、名字与剧情列表);"
                    "语音、Live2D 与立绘等完整资源可在本页手动下载。"
                ),
                applyable=True,
                size_bytes=size_bytes,
                size_source=size_source,
            )
        return base_item(
            "dotabyss",
            ctx.name,
            True,
            "available",
            ctx.checked_at,
            current_version=short_version(current_version),
            latest_version=short_version(latest_version),
            title="有更新",
            notes=(
                "本机没有安装目录时也能更新：下载清单只按官方公开目录重建，"
                "角色名与剧情标题沿用上一代目录。"
            ),
            applyable=True,
            size_bytes=size_bytes,
            size_source=size_source,
        )


PROVIDER = DotabyssUpdateProvider()
