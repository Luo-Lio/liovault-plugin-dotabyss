"""DOTABYSS 官方清单更新：读取公开版本、补充新增素材并重建下载清单。

PC 客户端的内容更新走登录后的签名地址，公开 CDN 的固定目录只服务基础版本。
官方另外给 WebGL 公开客户端提供 ``/version`` 接口；:mod:`games.dotabyss.public_version`
负责解出当前资源版本，本模块据此下载公开 catalog，并与已安装的 Windows 目录
比对资源地址。

判定口径是「素材地址」而不是 bundle 名：同一份素材在两个平台目录里的 bundle
名不同，但资源地址只差 ``PC``/``WebGL`` 一段。公开目录只补充已安装目录没有的
资源地址，已有素材继续用原来的 Windows 目录，避免整库换平台重下。公开版本
没有带来新素材时，下载清单保持不变。
"""

from __future__ import annotations

from collections import OrderedDict
import hashlib
import json
import os
import re
from threading import RLock
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .catalog import Catalog, parse_catalog
from .module import (
    MANIFEST_RULES_VERSION,
    OFFICIAL_CDN,
    SOURCE_MODE_OFFICIAL,
    _asset_version,
    _default_user_data_root,
    _select_catalog,
    load_local_snapshot,
    resolve_catalog_file,
)
from .public_version import PublicVersion, resolve_public_version

#: 公开 Addressables 主清单与它的哈希文件。
PUBLIC_CATALOG_NAME = "catalog_1.bin"
PUBLIC_CATALOG_HASH_NAME = "catalog_1.hash"
#: 清单体积护栏：当前公开清单约 15 MB。
MAX_CATALOG_BYTES = 128 * 1024 * 1024
#: 下载清单的缓存子目录；与 bundle 缓存分开，避免和包文件混放。
CATALOG_CACHE_DIR = "catalog"
#: Spine 角色预制体。它们虽然也登记在基础 catalog 里，但 Windows 基础目录
#: 不提供这些包（403），实际取源只能用公开 WebGL 目录；公开目录里出现这类
#: 键时，即使素材地址与基础目录完全相同，也要返回公开候选来重建清单。
SPINE_PREFAB_RE = re.compile(
    r"/novel/spine/chara/unit[0-9]+[a-z]?/prefabs/chara[0-9]+[a-z]?\.prefab$",
    re.IGNORECASE,
)

# 解析后的 catalog 只在本进程内复用；文件版本由路径、mtime 和大小共同标识。
_CATALOG_CACHE_LIMIT = 4
_CATALOG_PARSE_CACHE: OrderedDict[
    tuple[str, int, int], tuple[bytes, Catalog]
] = OrderedDict()
_CATALOG_PARSE_CACHE_LOCK = RLock()


def _catalog_cache_key(path: Path, stat_result: os.stat_result) -> tuple[str, int, int]:
    """根据规范化路径和文件版本生成解析缓存键。"""
    normalized_path = os.path.normcase(str(path.resolve()))
    return normalized_path, stat_result.st_mtime_ns, stat_result.st_size


def _store_catalog_cache(
    key: tuple[str, int, int], raw: bytes, catalog: Catalog
) -> None:
    """写入有界的 catalog 解析缓存；调用方必须已持有缓存锁。"""
    _CATALOG_PARSE_CACHE[key] = (raw, catalog)
    while len(_CATALOG_PARSE_CACHE) > _CATALOG_CACHE_LIMIT:
        _CATALOG_PARSE_CACHE.popitem(last=False)


def _cache_catalog_file(path: Path, raw: bytes, catalog: Catalog) -> None:
    """按当前文件版本缓存已写入磁盘的 catalog，无法 stat 时忽略缓存。"""
    try:
        stat_result = path.stat()
        key = _catalog_cache_key(path, stat_result)
    except OSError:
        return
    with _CATALOG_PARSE_CACHE_LOCK:
        _store_catalog_cache(key, raw, catalog)


def _read_cached_catalog(path: str | Path) -> tuple[bytes, Catalog]:
    """读取 catalog，并按文件版本复用解析结果。"""
    catalog_path = Path(path)
    with _CATALOG_PARSE_CACHE_LOCK:
        stat_result = catalog_path.stat()
        key = _catalog_cache_key(catalog_path, stat_result)
        cached = _CATALOG_PARSE_CACHE.get(key)
        if cached is not None:
            return cached
        raw = catalog_path.read_bytes()
        catalog = parse_catalog(raw)
        _store_catalog_cache(key, raw, catalog)
        return raw, catalog


@dataclass(frozen=True)
class CatalogCandidate:
    """一份可作为下载清单来源的 catalog 快照。

    Attributes:
        path: catalog 文件路径。
        source: ``official``（公开 WebGL 目录）、``local``（本机最新快照）或
            ``installed``（已安装清单使用的快照）。
        asset_version: 下载清单使用的资源版本标识。
        catalog_hash: 文件字节的 SHA-256。
        bundle_count: bundle 记录数。
        key_count: 可寻址资源键数量。
        keys: 全部可寻址键集合。
        asset_keys: 以 ``Assets/`` 开头的素材地址；跨平台比对用这个集合。
        bundle_base: 公开目录的 bundle 根地址；本机快照为空。
    """

    path: Path
    source: str
    asset_version: str
    catalog_hash: str
    bundle_count: int
    key_count: int
    keys: frozenset[str]
    asset_keys: frozenset[str] = frozenset()
    bundle_base: str = ""


def _request(url: str, opener: Any, label: str, *, timeout: float = 120) -> bytes:
    """读取一个公开资源，拒绝空响应与超限内容。

    Args:
        url: 请求地址。
        opener: 提供 ``open(request, timeout=...)`` 的对象。
        label: 错误信息里的资源名。
        timeout: 单次请求超时秒数。

    Returns:
        bytes: 响应体。

    Raises:
        RuntimeError: 网络失败、HTTP 错误、空响应或超过护栏。

    复杂度:
        时间 O(响应字节数)，空间 O(响应字节数)。
    """
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
        ),
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    try:
        with opener.open(
            urllib.request.Request(url, headers=headers), timeout=timeout
        ) as response:
            payload = response.read(MAX_CATALOG_BYTES + 1)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"官方 {label} 下载失败：HTTP {exc.code}（{url}）") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"官方 {label} 下载失败：{exc.reason}") from exc
    except TimeoutError as exc:
        raise RuntimeError(f"官方 {label} 下载超时：{url}") from exc
    if not payload:
        raise RuntimeError(f"官方 {label} 为空：{url}")
    if len(payload) > MAX_CATALOG_BYTES:
        raise RuntimeError(f"官方 {label} 超过 {MAX_CATALOG_BYTES} 字节护栏：{url}")
    return payload


def _official_opener() -> Any:
    """返回公开 CDN 需要的 TLS 1.3 直连 opener。"""
    from collector.fetch import tls13_opener

    return tls13_opener()


def fetch_public_catalog(
    cache_dir: str | Path,
    *,
    version: PublicVersion | None = None,
    opener: Any | None = None,
    refresh: bool = True,
    timeout: float = 120,
) -> tuple[Path, PublicVersion]:
    """下载公开版本的 ``catalog_1.bin`` 到缓存。

    Args:
        cache_dir: 清单缓存根；实际落盘到 ``<cache>/catalog/``。
        version: 已解析的公开版本；``None`` 时现场解析。
        opener: 可注入 opener；``None`` 时使用 TLS 1.3 直连。
        refresh: ``True`` 时重新解析公开版本并下载；``False`` 只读已有的版本与 catalog 缓存，不发起网络请求。
        timeout: 单次 HTTP 请求超时秒数。

    Returns:
        tuple[Path, PublicVersion]: catalog 文件与对应版本。

    Raises:
        RuntimeError: 版本解析、下载或 catalog 解析失败。

    复杂度:
        时间 O(下载字节数 + catalog 解析)，空间 O(catalog 字节数)。
    """
    active = opener if opener is not None else _official_opener()
    if version is None:
        version = resolve_public_version(
            cache_dir, opener=active, refresh=refresh, timeout=max(30.0, timeout)
        )
    root = Path(cache_dir) / CATALOG_CACHE_DIR
    root.mkdir(parents=True, exist_ok=True)
    target = root / f"catalog_{version.asset_version}.bin"
    marker = target.with_suffix(".hash")
    if not refresh:
        # 打开更新中心只读缓存：不请求 hash，也不重新下载 catalog。
        if not target.is_file():
            raise FileNotFoundError("DOTABYSS 公开 catalog 缓存不存在")
        try:
            _read_cached_catalog(target)
        except (OSError, ValueError, TypeError) as exc:
            raise FileNotFoundError("DOTABYSS 公开 catalog 缓存无效") from exc
        return target, version

    hash_payload = _request(version.hash_url, active, "catalog 哈希", timeout=timeout)
    match = re.fullmatch(rb"[0-9a-fA-F]{32}\s*", hash_payload)
    if match is None:
        raise RuntimeError("官方 catalog 哈希不是 32 位十六进制")
    declared = match.group(0).strip().decode("ascii").lower()
    if target.is_file() and marker.is_file():
        try:
            if marker.read_text(encoding="ascii").strip() == declared:
                _read_cached_catalog(target)
                return target, version
        except (OSError, ValueError, TypeError):
            pass
        target.unlink(missing_ok=True)
        marker.unlink(missing_ok=True)

    raw = _request(version.catalog_url, active, "catalog", timeout=timeout)
    try:
        catalog = parse_catalog(raw)
    except ValueError as exc:
        raise RuntimeError(f"官方 catalog 解析失败：{exc}") from exc
    temporary = target.with_name(target.name + ".part")
    temporary.write_bytes(raw)
    temporary.replace(target)
    _cache_catalog_file(target, raw, catalog)
    marker_temporary = marker.with_name(marker.name + ".part")
    marker_temporary.write_text(declared + "\n", encoding="ascii")
    marker_temporary.replace(marker)
    return target, version


def _candidate(
    path: Path, source: str, *, bundle_base: str = "", asset_version: str = ""
) -> CatalogCandidate:
    """解析一个 catalog 文件并生成候选描述。"""
    catalog_path = Path(path)
    raw, catalog = _read_cached_catalog(catalog_path)
    keys = frozenset(catalog.key_locations)
    asset_keys = frozenset(
        key for key in keys if key.startswith("Assets/") and not key.lower().endswith(".bundle")
    )
    return CatalogCandidate(
        path=catalog_path,
        source=source,
        asset_version=asset_version or _asset_version(Path(path)),
        catalog_hash=hashlib.sha256(raw).hexdigest(),
        bundle_count=len(catalog.bundle_records),
        key_count=len(keys),
        keys=keys,
        asset_keys=asset_keys,
        bundle_base=bundle_base.rstrip("/") + "/" if bundle_base else "",
    )


def _platform_key(key: str) -> str:
    """把平台标记折叠成 ``pc``，用于跨平台比对同一份素材。"""
    return re.sub("webgl", "pc", key, flags=re.IGNORECASE).casefold()


def installed_catalog_path(
    index_path: str | Path,
    *,
    catalog_dir: str | Path | None = None,
    cache_dir: str | Path | None = None,
) -> Path | None:
    """读取下载清单声明的基线 catalog；清单缺失时返回 ``None``。

    Args:
        index_path: 下载清单路径。
        catalog_dir: 本机 Addressables 目录。
        cache_dir: 清单缓存根。

    Returns:
        Path | None: 已安装清单使用的 catalog；没有记录或找不到文件时为 ``None``。

    复杂度:
        时间 O(清单文件大小)，空间 O(清单大小)。
    """
    try:
        document = json.loads(Path(index_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(document, dict):
        return None
    catalog_file = document.get("catalog_file")
    if not isinstance(catalog_file, str) or not catalog_file:
        return None
    from core.paths import default_catalog_cache_root

    try:
        return resolve_catalog_file(
            catalog_file,
            catalog_dir=Path(catalog_dir) if catalog_dir is not None else None,
            cache_dir=Path(cache_dir) if cache_dir is not None else None,
            extra_dirs=(default_catalog_cache_root("dotabyss"),),
        )
    except (OSError, ValueError):
        return None


def new_asset_keys(base: CatalogCandidate, public: CatalogCandidate) -> frozenset[str]:
    """返回公开目录里已安装目录没有的素材地址（按平台归一化比较）。

    Args:
        base: 已安装目录的候选描述。
        public: 公开目录的候选描述。

    Returns:
        frozenset[str]: 新增素材的原始地址。

    复杂度:
        时间 O(素材键数)，空间 O(素材键数)。
    """
    known = {_platform_key(key) for key in base.asset_keys}
    return frozenset(
        key for key in public.asset_keys if _platform_key(key) not in known
    )


def latest_catalog(
    cache_dir: str | Path,
    *,
    catalog_dir: str | Path | None = None,
    opener: Any | None = None,
    refresh: bool = True,
    timeout: float = 120,
    preferred_catalog: Path | None = None,
    allow_local: bool = True,
) -> CatalogCandidate:
    """取得当前可用的下载清单来源。

    以已安装清单使用的 catalog 为基线；公开目录带来新素材地址时才返回公开
    候选，否则保留已安装版本。这样内容没有变化时不会因为平台目录不同而反复
    触发整库重建。

    Args:
        cache_dir: 清单缓存根。
        catalog_dir: 本机 Addressables catalog 目录；``None`` 用默认目录。
        opener: 可注入 opener。
        refresh: ``True`` 时重新解析公开版本；``False`` 只读缓存。
        timeout: 单次 HTTP 请求超时秒数。
        preferred_catalog: 已安装清单使用的 catalog。
        allow_local: 是否允许回退到本机已安装游戏的 catalog。首次安装库为
            空时置 ``False``，避免拿本机可能已过期的 Windows 目录当基线，
            生成指向已下线 bundle 的下载清单。

    Returns:
        CatalogCandidate: 最新候选。

    Raises:
        RuntimeError: 强制检查时公开版本不可用，或 catalog 解析失败。
        FileNotFoundError: 本机与公开目录都不可用。

    复杂度:
        时间 O(两次 catalog 解析)，空间 O(catalog 字节数)。
    """
    local_root = (
        Path(catalog_dir)
        if catalog_dir is not None
        else _default_user_data_root() / "com.unity.addressables"
    )
    base: CatalogCandidate | None = None
    if allow_local:
        if preferred_catalog is not None:
            try:
                base = _candidate(Path(preferred_catalog), "installed")
            except (OSError, ValueError, TypeError):
                base = None
        if base is None:
            try:
                base = _candidate(_select_catalog(local_root, None), "local")
            except FileNotFoundError:
                base = None

    try:
        public_path, version = fetch_public_catalog(
            cache_dir, opener=opener, refresh=refresh, timeout=timeout
        )
    except (RuntimeError, FileNotFoundError):
        if base is None or refresh:
            raise
        return base
    public = _candidate(
        public_path, "official", bundle_base=version.bundle_base,
        asset_version=version.asset_version,
    )
    if base is None:
        return public
    # Spine 角色必须从公开 WebGL 目录取包：基础 Windows 目录对这些 bundle
    # 返回 403，而地址又同时登记在基础 catalog 里，单看 new_asset_keys 会误判
    # 为「没有新增素材」。公开目录里出现 Spine 预制体时始终选公开候选，让
    # load_local_snapshot 把这些条目挂到补充源上；清单投影没变时刷新仍不会写盘。
    has_spine = any(SPINE_PREFAB_RE.search(key) for key in public.asset_keys)
    if not new_asset_keys(base, public) and not has_spine:
        return base
    return public


def _manifest_projection_changed(
    previous: dict[str, Any] | None, current: dict[str, Any]
) -> bool:
    """同版本清单是否因规则或条目投影变化而需要重写。"""
    if not isinstance(previous, dict):
        return True
    if int(previous.get("rules_version") or 0) != int(current.get("rules_version") or 0):
        return True
    return (
        previous.get("entries") != current.get("entries")
        or previous.get("skipped_keys") != current.get("skipped_keys")
    )


def refresh_download_manifest(
    cdn: str,
    cache_dir: str | Path,
    index_path: str | Path,
    *,
    opener: Any | None = None,
    catalog_dir: str | Path | None = None,
    on_progress: Callable[..., Any] | None = None,
    write: bool = True,
    fresh_install: bool = False,
    should_cancel: Callable[[], bool] | None = None,
) -> tuple[str, dict[str, Any], CatalogCandidate]:
    """刷新 DOTABYSS 下载清单并返回版本对比结论。

    候选为官方公开 catalog 时，始终以该 WebGL catalog 和对应 bundle 根重建整份
    清单。Windows 目录的 bundle 已从 CDN 下线；将 Windows 与 WebGL 键折叠比较后，
    Windows catalog 的资源键是 WebGL catalog 的子集，因此改用 WebGL 不会漏掉资源。
    候选不是官方目录时保留现有清单选择行为。主数据是可选输入，缺失不影响清单重建。

    Args:
        cdn: 已安装目录的 bundle 根地址。
        cache_dir: 清单缓存根（公开 catalog 也落在这里）。
        index_path: 下载清单路径。
        opener: 可注入 opener。
        catalog_dir: 本机 catalog 目录；``None`` 用默认目录。
        on_progress: 可选的进度回调，接收 ``ProgressEvent`` 形状的对象。
        write: ``False`` 时只比较，不重写下载清单（``dsv index --check``）。
        fresh_install: 首次安装（资源库还没有这个游戏的代际）时为 ``True``。
            此时即使本机装有 DOTABYSS 也忽略它的 catalog。官方候选始终只按当前
            公开 WebGL 目录重建，避免 Windows 目录里已下线的 bundle 返回 403。
        should_cancel: 可选的取消谓词；检查更新期间收到取消请求时中断，
            抛出 :class:`core.game_update_contract.CancelRequested` 由任务
            层转成取消状态。``None`` 时行为不变。

    Returns:
        tuple: ``(结论文本, 下载清单, 选中的候选)``。

    Raises:
        RuntimeError: 公开版本或 catalog 不可用。
        OSError: 清单写入失败。

    复杂度:
        时间 O(下载 + catalog 解析 + 清单构建)，空间 O(清单规模)。
    """
    def notify(phase: str, message: str) -> None:
        if on_progress is not None:
            from collector.pipeline import ProgressEvent

            on_progress(ProgressEvent(phase, 1, 1, message))

    def check_cancel() -> None:
        """收到取消请求时中断清单刷新。"""
        if should_cancel is None or not should_cancel():
            return
        from core.game_update_contract import CancelRequested

        raise CancelRequested("清单读取已取消")

    if should_cancel is not None:
        from core.game_update_contract import cancelable_opener

        # 插件自带 TLS 1.3 opener，不经过主程序包装；这里自己套一层，
        # 读取 catalog 或版本接口卡住时，取消能在块间生效。
        if opener is None:
            opener = _official_opener()
        opener = cancelable_opener(opener, should_cancel)

    notify("download", "检查 DOTABYSS 公开版本…")
    check_cancel()
    target = Path(index_path)
    old = ""
    previous: dict[str, Any] | None = None
    if target.is_file():
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            loaded = None
        if isinstance(loaded, dict):
            previous = loaded
            old = str(loaded.get("source_asset_version") or "")
    preferred_catalog: Path | None = None
    if not fresh_install:
        preferred_catalog = installed_catalog_path(
            target, catalog_dir=catalog_dir, cache_dir=cache_dir
        )
        if preferred_catalog is None:
            local_root = (
                Path(catalog_dir)
                if catalog_dir is not None
                else _default_user_data_root() / "com.unity.addressables"
            )
            try:
                preferred_catalog = _select_catalog(local_root, None)
            except FileNotFoundError:
                # 本机没有安装目录时只用公开清单重建：更新不再要求先装游戏。
                preferred_catalog = None
    check_cancel()
    candidate = latest_catalog(
        cache_dir,
        catalog_dir=catalog_dir,
        opener=opener,
        preferred_catalog=preferred_catalog,
        # 首次安装没有旧代际可复用，不能用本机 Windows 目录当基线；那份
        # catalog 可能落后于公开版本，指向的 bundle 已从 CDN 下线。
        allow_local=not fresh_install,
    )
    check_cancel()
    if candidate.source != "official":
        rules_stale = (
            not isinstance(previous, dict)
            or not isinstance(previous.get("entries"), list)
            or int(previous.get("rules_version") or 0) != MANIFEST_RULES_VERSION
        )
        if not rules_stale:
            notify("merge", "公开目录没有新增素材")
            return f"已是最新 {candidate.asset_version[:12]}", {}, candidate
        # 资源版本没变、公开目录也没有新增键，但清单投影规则升级了：仍要按
        # 现有目录重建一次，否则 rules_version 会一直落后，旧投影里漏掉的
        # 条目也不会补进清单。
        notify("export", "规则版本变化，按现有目录重建清单投影…")
        check_cancel()
        doc, _module = load_local_snapshot(
            catalog_path=candidate.path,
            source_mode=SOURCE_MODE_OFFICIAL,
            cdn_base=cdn or OFFICIAL_CDN,
            asset_version=candidate.asset_version,
            export_cache_dir=Path(cache_dir),
            require_master_data=False,
        )
        from core.fsutil import atomic_write_json
        from collector.download_index import merge_bundle_measurements

        if previous is not None:
            merge_bundle_measurements(previous, doc)
        new = str(doc.get("source_asset_version") or "")
        if old == new and not _manifest_projection_changed(previous, doc):
            notify("merge", "公开清单与本地一致")
            return f"已是最新 {new[:12]}", doc, candidate
        if not write:
            notify("merge", "清单投影需重建")
            return f"清单需重建 {new[:12]}", doc, candidate
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(target, doc)
        notify("publish", f"清单已重建 → {new[:12]}")
        return f"清单已重建 {new[:12]}（资源版本未变）", doc, candidate

    notify("export", "按公开 WebGL 目录重建下载清单…")
    check_cancel()
    if candidate.source == "official" or preferred_catalog is None:
        doc, _module = load_local_snapshot(
            catalog_path=candidate.path,
            source_mode=SOURCE_MODE_OFFICIAL,
            cdn_base=candidate.bundle_base,
            asset_version=candidate.asset_version,
            export_cache_dir=Path(cache_dir),
            require_master_data=False,
        )
    else:
        doc, _module = load_local_snapshot(
            catalog_path=preferred_catalog,
            supplement_catalog_path=candidate.path,
            supplement_cdn_base=candidate.bundle_base,
            asset_version=candidate.asset_version,
            source_mode=SOURCE_MODE_OFFICIAL,
            cdn_base=cdn or OFFICIAL_CDN,
            export_cache_dir=Path(cache_dir),
            require_master_data=False,
        )
    check_cancel()
    new = str(doc.get("source_asset_version") or "")
    from core.fsutil import atomic_write_json
    from collector.download_index import merge_bundle_measurements

    if previous is not None:
        merge_bundle_measurements(previous, doc)
    if old == new:
        if not _manifest_projection_changed(previous, doc):
            notify("merge", "公开清单与本地一致")
            return f"已是最新 {new[:12]}", doc, candidate
        if not write:
            notify("merge", "清单投影需重建")
            return f"清单需重建 {new[:12]}", doc, candidate
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(target, doc)
        notify("publish", f"清单已重建 → {new[:12]}")
        return f"清单已重建 {new[:12]}（资源版本未变）", doc, candidate

    if not write:
        notify("merge", f"公开有更新 {old[:12] or '无'} → {new[:12]}")
        return f"{old[:12] or '无'} → {new[:12]}", doc, candidate

    target.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(target, doc)
    notify("publish", f"清单已更新 → {new[:12]}")
    return f"{old[:12] or '无'} → {new[:12]}", doc, candidate
