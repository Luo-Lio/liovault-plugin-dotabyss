"""DOTABYSS 的采集 CLI 维护命令。

清单由本机 catalog 生成；官方模式只补下载缺口，离线模式直接读本机缓存。
"""

from __future__ import annotations

import argparse
import copy
import json
import re
from pathlib import Path
from typing import Any

from collector.download_index import merge_bundle_measurements
from core.cli_contract import CliHandlers, CollectSetup
from core.fsutil import atomic_write_json
from core.paths import default_catalog_cache_root

from . import OFFICIAL_CDN, SOURCE_MODE, SOURCE_MODE_OFFICIAL, load_local_snapshot
from .module import resolve_catalog_file


def _source(args: argparse.Namespace) -> tuple[str, str]:
    """解析取源模式与 CDN 根。"""
    offline = bool(getattr(args, "offline_snapshot", False))
    official = bool(getattr(args, "official", False))
    if offline and official:
        raise ValueError("--offline-snapshot 与 --official 只能选一个")
    cdn = getattr(args, "cdn", None)
    if offline:
        if cdn:
            raise ValueError("DOTABYSS 离线快照不使用 CDN；请移除 --cdn")
        return SOURCE_MODE, ""
    if not cdn:
        # 清单记录的来源根优先于固定常量：公开补充目录出现后，基础目录仍由
        # 清单自己声明，`--cdn` 只用于应急覆盖。
        document = _index_fields(getattr(args, "index", None))
        declared = document.get("source_cdn")
        if isinstance(declared, str) and declared:
            cdn = declared
    return SOURCE_MODE_OFFICIAL, (str(cdn) if cdn else OFFICIAL_CDN)


def _load_snapshot(
    args: argparse.Namespace,
    source_mode: str,
    cdn_base: str,
    *,
    catalog_file: str | None = None,
    supplement_catalog_file: str | None = None,
    supplement_cdn: str = "",
    source_asset_version: str | None = None,
):
    """读取本机 catalog 与主数据，构造下载清单与已配置来源的模块。"""
    if getattr(args, "game", None) != "dotabyss":
        raise ValueError("DOTABYSS 模块只能通过 --game dotabyss 加载")
    catalog_path = getattr(args, "catalog", None)
    if catalog_path is None and catalog_file:
        catalog_path = resolve_catalog_file(
            catalog_file,
            catalog_dir=getattr(args, "catalog_dir", None),
            cache_dir=getattr(args, "cache", None),
            extra_dirs=(default_catalog_cache_root("dotabyss"),),
        )
    supplement_path = None
    if supplement_catalog_file:
        supplement_path = resolve_catalog_file(
            supplement_catalog_file,
            catalog_dir=getattr(args, "catalog_dir", None),
            cache_dir=getattr(args, "cache", None),
            extra_dirs=(default_catalog_cache_root("dotabyss"),),
        )
    result = load_local_snapshot(
        catalog_dir=getattr(args, "catalog_dir", None),
        bundle_cache_dir=getattr(args, "bundle_cache_dir", None),
        download_cache_dir=getattr(args, "download_cache_dir", None),
        catalog_path=catalog_path,
        source_mode=source_mode,
        cdn_base=cdn_base,
        export_cache_dir=getattr(args, "cache", None),
        supplement_catalog_path=supplement_path,
        supplement_cdn_base=supplement_cdn,
        asset_version=source_asset_version,
        require_master_data=source_mode != SOURCE_MODE_OFFICIAL,
    )
    if not isinstance(result, tuple) or len(result) != 2:
        raise TypeError("load_local_snapshot 必须返回 (download_manifest, module)")
    doc, module = result
    if not isinstance(doc, dict) or doc.get("game") != "dotabyss":
        raise ValueError("DOTABYSS 快照返回了无效下载清单")
    if doc.get("source_mode") != source_mode:
        raise ValueError(f"DOTABYSS 下载清单 source_mode 应为 {source_mode!r}")
    if not str(doc.get("source_asset_version") or ""):
        raise ValueError("DOTABYSS 下载清单缺少 source_asset_version")
    if not re.fullmatch(r"[a-f0-9]{64}", str(doc.get("catalog_hash") or "")):
        raise ValueError("DOTABYSS 下载清单 catalog_hash 必须是 64 位小写 SHA-256")
    if module is None:
        raise ValueError("DOTABYSS 快照没有返回游戏模块")
    return doc, module


def _index_fields(index_path: Path | None) -> dict[str, Any]:
    """读取下载清单里与取源有关的字段；缺失或损坏时返回空字典。"""
    if index_path is None or not Path(index_path).is_file():
        return {}
    try:
        document = json.loads(Path(index_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return document if isinstance(document, dict) else {}


def _index_catalog_file(index_path: Path) -> str | None:
    """读取下载清单记录的 catalog 文件名；缺失或损坏时返回 ``None``。"""
    value = _index_fields(index_path).get("catalog_file")
    return value if isinstance(value, str) and value else None


def _normalize_manifest_measurements(document: dict[str, Any]) -> dict[str, Any]:
    """复制下载清单并抹平采集后回填的 bundle 字节数与实测摘要。"""
    result = copy.deepcopy(document)
    entries = result.get("entries")
    if not isinstance(entries, list):
        raise ValueError("entries 必须是列表")
    for position, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f"entries[{position}] 必须是对象")
        refs = entry.get("bundle_refs", [])
        if not isinstance(refs, list):
            raise ValueError(f"entries[{position}].bundle_refs 必须是列表")
        for ref_position, ref in enumerate(refs):
            if not isinstance(ref, dict):
                raise ValueError(
                    f"entries[{position}].bundle_refs[{ref_position}] 必须是对象"
                )
            ref["bytes"] = None
            ref["sha256"] = None
    return result


def _validate_local_index(index_path: Path, current_snapshot: dict[str, Any]) -> None:
    """确认 collect 输入下载清单与当前本机快照具有完全相同的来源身份。"""
    if not index_path.is_file():
        raise ValueError(
            f"DOTABYSS 下载清单不存在: {index_path};请先运行 dsv index --game dotabyss"
        )
    try:
        saved = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"DOTABYSS 下载清单无法读取: {index_path}: {exc}") from exc
    if not isinstance(saved, dict):
        raise ValueError(f"DOTABYSS 下载清单顶层必须是对象: {index_path}")
    identity_fields = ("game", "source_mode", "source_asset_version", "catalog_hash")
    changed = [field for field in identity_fields if saved.get(field) != current_snapshot.get(field)]
    if changed:
        names = ", ".join(changed)
        raise ValueError(
            f"DOTABYSS 下载清单与当前快照不匹配({names});"
            "请用相同取源模式重新运行 dsv index --game dotabyss"
        )
    try:
        normalized_saved = _normalize_manifest_measurements(saved)
        normalized_current = _normalize_manifest_measurements(current_snapshot)
        saved_json = json.dumps(
            normalized_saved, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        current_json = json.dumps(
            normalized_current, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
    except (TypeError, ValueError) as exc:
        raise ValueError(f"DOTABYSS 下载清单内容结构无效: {exc}") from exc
    if saved_json != current_json:
        raise ValueError(
            "DOTABYSS 下载清单内容与当前本机 catalog 不匹配;"
            "请用相同取源模式重新运行 dsv index --game dotabyss"
        )


def handle_index(args: argparse.Namespace, module: Any, library_root: Path) -> int:
    """生成 DOTABYSS 下载清单，或对比官方清单。"""
    source_mode, cdn_base = _source(args)
    if args.refresh or args.check:
        if args.catalog is not None:
            raise ValueError("--catalog 与 --refresh/--check 不能同时使用")
        if args.offline_snapshot:
            raise ValueError("离线快照不检查官方清单;请移除 --refresh/--check")
        from .update import refresh_download_manifest

        conclusion, _doc, _candidate = refresh_download_manifest(
            cdn_base,
            args.cache,
            args.index,
            catalog_dir=args.catalog_dir,
            write=not args.check,
        )
        if args.check:
            up_to_date = conclusion.startswith("已是最新")
            print(("已是最新:" if up_to_date else "官方有更新:") + conclusion)
            return 0 if up_to_date else 1
        print(f"DOTABYSS 下载清单:{conclusion} -> {args.index}")
        return 0
    doc, _module_instance = _load_snapshot(args, source_mode, cdn_base)
    previous = _index_fields(args.index)
    if previous:
        merged = merge_bundle_measurements(previous, doc)
        if merged:
            print(f"沿用旧清单的包摘要:{merged} 个引用")
    args.index.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(args.index, doc)
    print(f"DOTABYSS 下载清单（{source_mode}）:{args.index}")
    return 0


def handle_collect(
    args: argparse.Namespace, module: Any, library_root: Path
) -> CollectSetup:
    """准备 DOTABYSS 的取源、缓存与范围缺省值。"""
    source_mode, cdn_base = _source(args)
    declared = _index_fields(args.index)
    catalog_file = None if args.catalog is not None else _index_catalog_file(args.index)
    supplement_file = (
        None
        if args.catalog is not None
        else (declared.get("supplement_catalog_file") or None)
    )
    snapshot_doc, bound_module = _load_snapshot(
        args,
        source_mode,
        cdn_base,
        catalog_file=catalog_file,
        supplement_catalog_file=(
            supplement_file if isinstance(supplement_file, str) else None
        ),
        supplement_cdn=str(declared.get("supplement_cdn") or ""),
        source_asset_version=str(declared.get("source_asset_version") or "") or None,
    )
    _validate_local_index(args.index, snapshot_doc)
    if source_mode == "offline_snapshot":
        cache_dir = args.bundle_cache_dir or args.cache
        cdn = ""
        opener = None
    else:
        # 官方 CDN 只接受 TLS 1.3；collector 默认的直连 opener 是 TLS 1.2，
        # 拿它下载会统一 403（本机缓存命中的包不受影响，所以只在补缺时暴露）。
        from collector.fetch import tls13_opener

        opener = tls13_opener()
        # 官方模式的下载落点走 collector 的通用平铺缓存；本机 Caches 由模块
        # 自己作为快速路径读取，不写回游戏目录。
        cache_dir = args.cache
        cdn = cdn_base
    return CollectSetup(
        module=bound_module,
        cache_dir=Path(cache_dir),
        cdn=cdn,
        opener=opener,
        limit=(args.limit if args.limit is not None else 0),
        quality=(args.quality if args.quality is not None else "all"),
        layer=(args.layer if args.layer is not None else "all"),
    )


HANDLERS = CliHandlers(index=handle_index, collect=handle_collect)
