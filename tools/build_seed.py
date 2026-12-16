"""从本机 DOTABYSS 资源库生成插件内置目录快照。"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import sys
from pathlib import Path, PurePosixPath
from typing import Any, Mapping

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PLUGIN_ROOT
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from workspace_paths import main_root  # noqa: E402

MAIN_ROOT = main_root(REPO_ROOT)
if str(MAIN_ROOT) not in sys.path:
    sys.path.insert(0, str(MAIN_ROOT))

from tools.seed_pack import SeedPackError, SeedWriter, strip_index  # noqa: E402

GAME = "dotabyss"
#: 剧情窗口场景条目；播放层直接按 ``assets/ui/...`` 读取其中的贴图与字体，
#: 因此这些文件随插件快照发布，首次安装就能画出原生对话框。
UI_ENTRY_KEY = "Assets/Project/LazyAssets/Scenes/Novel.unity"
UI_PREFIX = "assets/ui/"


class BuildSeedError(RuntimeError):
    """本机库输入不完整或身份不一致。"""


def _read_json(path: Path, label: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise BuildSeedError(f"无法读取{label} {path}: {exc}") from None
    except (UnicodeError, ValueError) as exc:
        raise BuildSeedError(f"{label}不是合法 UTF-8 JSON（{path}）: {exc}") from None


def _relative_icon(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise BuildSeedError(f"{label}必须是非空路径字符串")
    parts = value.split("/")
    if value.startswith("/") or "\\" in value or any(part in {"", ".", ".."} for part in parts):
        raise BuildSeedError(f"{label}不是安全的 POSIX 相对路径: {value!r}")
    if not value.startswith("assets/icon/"):
        raise BuildSeedError(f"{label}不在 assets/icon/ 下: {value!r}")
    return value


def _json_bytes(document: Any) -> bytes:
    """按观看层读取的紧凑格式写快照文档。"""
    return json.dumps(
        document, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")


def strip_seed_voice(catalog: Mapping[str, Any]) -> dict[str, Any]:
    """清空快照里的角色语音计数。

    快照不携带 ``assets/voice/`` 音频，只带图标与界面文件；如果继续发布
    ``derived/voices/*.json`` 和 ``roster.voice.count``，新库会显示「36 条语音」，
    实际一条也放不出来。这里统一改为未下载，``voiceGroups`` 保留，页面仍能
    按官方语音组启动下载。

    Args:
        catalog: 已降级剧情的派生目录。

    Returns:
        dict: ``roster[*].voice`` 全为 ``None`` 的副本。
    """
    snapshot = copy.deepcopy(dict(catalog))
    roster = snapshot.get("roster")
    if isinstance(roster, list):
        for row in roster:
            if isinstance(row, dict):
                row["voice"] = None
    return snapshot


def demote_unplayable_stories(catalog: Mapping[str, Any]) -> dict[str, Any]:
    """把快照里的剧情全部标为素材待下载。

    快照只带索引、派生文档与头像，剧情引用的背景、立绘、语音和 BGM 都不在
    包内。发布后的目录如果保留 ``playable=true``，页面会显示「可播放」，实际
    进入舞台却逐项跳过素材。这里统一改成受阻，并留下明确的下载提示；等用户
    下载本章资源后，新代际的编译结果会重新判定。

    Args:
        catalog: 本机真实库的 ``derived/catalog.json`` 解析结果。

    Returns:
        dict: 剧情 ``playable`` 已置为 false 的副本；不含 stories 时原样返回。
    """
    snapshot = copy.deepcopy(dict(catalog))
    stories = snapshot.get("stories")
    if stories is None:
        return snapshot
    if not isinstance(stories, list):
        raise BuildSeedError("catalog.stories 必须是数组")
    for index, story in enumerate(stories):
        if not isinstance(story, dict):
            raise BuildSeedError(f"catalog.stories[{index}] 必须是对象")
        if story.get("playable") is not True:
            continue
        story["playable"] = False
        blockers = story.get("blockers")
        if not isinstance(blockers, list):
            blockers = []
        elif not all(isinstance(item, str) for item in blockers):
            raise BuildSeedError(f"catalog.stories[{index}].blockers 必须是字符串数组")
        marker = "剧情素材尚未下载"
        if marker not in blockers:
            blockers.append(marker)
        story["blockers"] = blockers
    return snapshot


def collect_icon_paths(catalog: Mapping[str, Any]) -> set[str]:
    """从 roster 的皮肤变体与兼容的角色级字段收集图标路径。"""
    roster = catalog.get("roster", [])
    if not isinstance(roster, list):
        raise BuildSeedError("catalog.roster 必须是数组")
    paths: set[str] = set()
    for row_no, character in enumerate(roster):
        if not isinstance(character, Mapping):
            raise BuildSeedError(f"catalog.roster[{row_no}] 必须是对象")
        direct_icon = character.get("icon")
        if direct_icon is not None:
            paths.add(_relative_icon(direct_icon, f"roster[{row_no}].icon"))
        skins = character.get("skins", [])
        if not isinstance(skins, list):
            raise BuildSeedError(f"catalog.roster[{row_no}].skins 必须是数组")
        for skin_no, skin in enumerate(skins):
            if not isinstance(skin, Mapping):
                raise BuildSeedError(f"roster[{row_no}].skins[{skin_no}] 必须是对象")
            variants = skin.get("variants", {})
            if not isinstance(variants, Mapping):
                raise BuildSeedError(f"roster[{row_no}].skins[{skin_no}].variants 必须是对象")
            for variant_name, variant in variants.items():
                if not isinstance(variant, Mapping):
                    raise BuildSeedError(
                        f"roster[{row_no}].skins[{skin_no}].variants[{variant_name!r}] 必须是对象"
                    )
                icon = variant.get("icon")
                if icon is not None:
                    paths.add(
                        _relative_icon(
                            icon,
                            f"roster[{row_no}].skins[{skin_no}].variants[{variant_name!r}].icon",
                        )
                    )
    return paths


def resolve_icon_paths(
    icon_paths: set[str], indexed_paths: set[str]
) -> tuple[set[str], dict[str, str]]:
    """把不在索引里的图标路径按同名文件对齐到激活索引。

    目录快照可能沿用上一代的皮肤变体图标路径，而激活索引里同名图标已有
    新的内容寻址路径。只在同名候选唯一时重映射；找不到或有歧义时原样保留，
    由调用方继续报缺，不猜。

    Args:
        icon_paths: 目录引用的图标路径。
        indexed_paths: 激活索引登记的全部文件路径。

    Returns:
        tuple[set[str], dict[str, str]]: 对齐后的路径集合，以及旧路径到新路径的映射。

    复杂度:
        时间 O(图标数 + 索引路径数)，空间同阶。
    """
    by_name: dict[str, list[str]] = {}
    for path in indexed_paths:
        if path.startswith("assets/icon/"):
            by_name.setdefault(PurePosixPath(path).name, []).append(path)
    resolved: set[str] = set()
    remap: dict[str, str] = {}
    for path in icon_paths:
        if path in indexed_paths:
            resolved.add(path)
            continue
        candidates = by_name.get(PurePosixPath(path).name, [])
        if len(candidates) == 1:
            remap[path] = candidates[0]
            resolved.add(candidates[0])
        else:
            resolved.add(path)
    return resolved, remap


def remap_strings(value: Any, remap: Mapping[str, str]) -> Any:
    """递归替换文档里恰好等于旧路径的字符串值。"""
    if isinstance(value, Mapping):
        return {key: remap_strings(child, remap) for key, child in value.items()}
    if isinstance(value, list):
        return [remap_strings(child, remap) for child in value]
    if isinstance(value, str):
        return remap.get(value, value)
    return value


def _relative_ui(value: Any, label: str) -> str:
    """校验界面文件路径并限制在 ``assets/ui/`` 下。"""
    if not isinstance(value, str) or not value:
        raise BuildSeedError(f"{label}必须是非空路径字符串")
    parts = value.split("/")
    if value.startswith("/") or "\\" in value or any(part in {"", ".", ".."} for part in parts):
        raise BuildSeedError(f"{label}不是安全的 POSIX 相对路径: {value!r}")
    if not value.startswith(UI_PREFIX):
        raise BuildSeedError(f"{label}不在 {UI_PREFIX} 下: {value!r}")
    return value


def collect_ui_paths(index: Mapping[str, Any]) -> set[str]:
    """收集播放器原生窗口需要的界面文件。

    这些贴图与字体原本属于 DOTABYSS 的 ``ui`` 下载类别；播放层在进入剧情时
    直接按 ``assets/ui/...`` 取图，不下载该类就会 404。随快照发布完整条目后，
    首次安装即可显示对话框、菜单、标题与点击特效，剧情素材仍按需下载。

    Args:
        index: 本机真实库的激活索引。

    Returns:
        set[str]: 需要随快照发布的界面文件路径。

    Raises:
        BuildSeedError: 索引缺少界面场景条目，或条目未完整下载。
    """
    entries = index.get("entries")
    if not isinstance(entries, list):
        raise BuildSeedError("激活索引 entries 必须是数组")
    matches = [
        entry
        for entry in entries
        if isinstance(entry, Mapping) and entry.get("key") == UI_ENTRY_KEY
    ]
    if len(matches) != 1:
        raise BuildSeedError(f"激活索引缺少唯一的界面场景条目: {UI_ENTRY_KEY}")
    entry = matches[0]
    if entry.get("kind") != "ui":
        raise BuildSeedError(f"界面场景条目类型不是 ui: {entry.get('kind')!r}")
    if entry.get("complete") is not True:
        raise BuildSeedError("界面场景条目未完整下载，不能内置到插件包")
    files = entry.get("files")
    if not isinstance(files, list) or not files:
        raise BuildSeedError("界面场景条目没有文件表")
    paths: set[str] = set()
    for position, record in enumerate(files):
        if not isinstance(record, Mapping):
            raise BuildSeedError(f"界面场景条目 files[{position}] 必须是对象")
        path = _relative_ui(record.get("path"), f"界面场景条目 files[{position}].path")
        if path in paths:
            raise BuildSeedError(f"界面场景条目文件重复: {path}")
        paths.add(path)
    return paths


def _active_generation(library_root: Path) -> tuple[str, str]:
    manifest_path = library_root / "manifest.json"
    manifest = _read_json(manifest_path, "资源库清单")
    games = manifest.get("games") if isinstance(manifest, Mapping) else None
    if not isinstance(games, list):
        raise BuildSeedError(f"{manifest_path} 缺少 games 数组")
    entry = next(
        (item for item in games if isinstance(item, Mapping) and item.get("id") == GAME),
        None,
    )
    if entry is None:
        raise BuildSeedError(f"{manifest_path} 中没有 {GAME} 激活代际")
    generation = entry.get("generation")
    index_relative = entry.get("index")
    if not isinstance(generation, str) or not generation:
        raise BuildSeedError(f"{GAME} manifest 条目缺少 generation")
    expected = f"{GAME}/index/{generation}.json"
    if index_relative != expected:
        raise BuildSeedError(
            f"{GAME} 激活索引路径异常: {index_relative!r}，预期 {expected!r}"
        )
    return generation, index_relative


def _catalog_roots(cache_root: Path | None, catalog_dir: Path | None) -> list[Path]:
    """按本机优先的顺序列出 catalog 候选目录。"""
    roots: list[Path] = []
    if catalog_dir is not None:
        roots.append(Path(catalog_dir))
    else:
        roots.append(
            Path.home()
            / "AppData"
            / "LocalLow"
            / "EXNOA LLC_"
            / "ドットアビスX"
            / "com.unity.addressables"
        )
    if cache_root is not None:
        roots.extend([Path(cache_root) / "catalog", Path(cache_root)])
    unique: list[Path] = []
    for root in roots:
        if root not in unique:
            unique.append(root)
    return unique


def _resolve_catalog(
    name: str,
    *,
    cache_root: Path | None,
    catalog_dir: Path | None,
) -> Path:
    """定位下载清单声明的 catalog 文件，找不到时列出尝试过的路径。"""
    if not name or Path(name).name != name:
        raise BuildSeedError(f"下载清单的 catalog 文件名无效: {name!r}")
    tried: list[str] = []
    for root in _catalog_roots(cache_root, catalog_dir):
        candidate = root / name
        tried.append(str(candidate))
        if candidate.is_file():
            return candidate
    raise BuildSeedError(
        f"下载清单需要 catalog {name!r}，但以下位置都没有: " + "; ".join(tried)
    )


def _source_identity(source: Mapping[str, Any]) -> tuple[str, str]:
    """读取激活索引的源身份，缺失或格式不对时拒绝生成。"""
    asset_version = source.get("asset_version")
    if not isinstance(asset_version, str) or not asset_version:
        raise BuildSeedError("激活索引 source.asset_version 缺失或不是字符串")
    catalog_hash = source.get("catalog_hash")
    if (
        not isinstance(catalog_hash, str)
        or len(catalog_hash) != 64
        or any(ch not in "0123456789abcdef" for ch in catalog_hash)
    ):
        raise BuildSeedError("激活索引 source.catalog_hash 不是 64 位小写 SHA-256")
    return asset_version, catalog_hash


def _validate_download_identity(
    download_doc: Mapping[str, Any],
    *,
    asset_version: str,
    catalog_hash: str,
    download_index: Path,
) -> None:
    """要求下载清单与激活索引属于同一资源版本与同一份 catalog。"""
    game = download_doc.get("game")
    if game != GAME:
        raise BuildSeedError(
            f"下载清单 game={game!r} 与插件游戏 {GAME!r} 不一致: {download_index}"
        )
    version = download_doc.get("source_asset_version", download_doc.get("asset_version"))
    if version != asset_version:
        raise BuildSeedError(
            f"下载清单资源版本 {version!r} 与激活索引 {asset_version!r} 不一致："
            f"{download_index}。请确认 --download-index 指向活动存储根，"
            "而不是旧的 data/index 残留。"
        )
    digest = download_doc.get("catalog_hash")
    if digest != catalog_hash:
        raise BuildSeedError(
            f"下载清单 catalog_hash {digest!r} 与激活索引 {catalog_hash!r} 不一致："
            f"{download_index}"
        )


def _validate_catalog_digest(
    catalogs: list[tuple[str, Path]],
    *,
    expected: str,
    download_index: Path,
) -> None:
    """核对实际 catalog 字节与索引 source.catalog_hash 一致。

    基础 catalog 直接计算 SHA-256；同时提供补充 catalog 时与采集器一致，
    按 ``基础字节 + NUL + 补充字节`` 计算组合摘要，避免同名缓存文件过期混入。
    """
    if not catalogs:
        raise BuildSeedError("下载清单没有声明可用的 catalog 文件")
    if len(catalogs) > 2:
        raise BuildSeedError(f"下载清单声明了过多 catalog 文件: {download_index}")
    payloads: list[bytes] = []
    for _name, path in catalogs:
        try:
            payloads.append(path.read_bytes())
        except OSError as exc:
            raise BuildSeedError(f"无法读取 catalog {path}: {exc}") from None
    material = payloads[0] if len(payloads) == 1 else payloads[0] + b"\0" + payloads[1]
    actual = hashlib.sha256(material).hexdigest()
    if actual != expected:
        names = ", ".join(str(path) for _name, path in catalogs)
        raise BuildSeedError(
            f"catalog 内容 SHA-256 {actual} 与激活索引 source.catalog_hash {expected} "
            f"不一致（{names}）；下载清单: {download_index}"
        )


def build_seed(
    library_root: Path,
    download_index: Path,
    out: Path,
    *,
    catalog_cache: Path | None = None,
    catalog_dir: Path | None = None,
) -> dict[str, Any]:
    """校验当前库并构建完整 DOTABYSS 元数据快照。"""
    generation, index_relative = _active_generation(library_root)
    game_root = library_root / GAME
    index_path = library_root.joinpath(*index_relative.split("/"))
    index_doc = _read_json(index_path, "代际索引")
    if not isinstance(index_doc, Mapping):
        raise BuildSeedError(f"{index_path} 必须是 JSON 对象")
    if index_doc.get("game") != GAME or index_doc.get("generation") != generation:
        raise BuildSeedError("激活索引的 game/generation 与 manifest 不一致")
    source = index_doc.get("source")
    if not isinstance(source, Mapping):
        raise BuildSeedError("激活索引缺少 source 对象")
    asset_version, catalog_hash = _source_identity(source)

    derived_root = game_root / "derived"
    catalog_path = derived_root / "catalog.json"
    catalog = _read_json(catalog_path, "派生目录")
    if not isinstance(catalog, Mapping):
        raise BuildSeedError(f"{catalog_path} 必须是 JSON 对象")
    if catalog.get("generation") != generation or catalog.get("source") != source:
        raise BuildSeedError(
            "derived/catalog.json 与激活索引身份不一致："
            f"catalog generation/source={catalog.get('generation')!r}/{catalog.get('source')!r}，"
            f"index={generation!r}/{dict(source)!r}"
        )

    snapshot_catalog = strip_seed_voice(demote_unplayable_stories(catalog))
    icon_paths = collect_icon_paths(catalog)
    ui_paths = collect_ui_paths(index_doc)
    entries = index_doc.get("entries")
    if not isinstance(entries, list):
        raise BuildSeedError("激活索引 entries 必须是数组")
    indexed_paths = {
        file_record.get("path")
        for entry in entries
        if isinstance(entry, Mapping) and isinstance(entry.get("files"), list)
        for file_record in entry["files"]
        if isinstance(file_record, Mapping)
    }
    icon_paths, icon_remap = resolve_icon_paths(icon_paths, indexed_paths)
    if icon_remap:
        # 目录里沿用旧路径、索引里已有同名新路径时,快照跟着索引走;
        # 只改快照,不动资源库。
        snapshot_catalog = remap_strings(snapshot_catalog, icon_remap)
        print(
            "警告: 图标路径已按同名文件对齐到激活索引: "
            + ", ".join(f"{old} -> {new}" for old, new in sorted(icon_remap.items())),
            file=sys.stderr,
        )
    for label, selected in (("图标", icon_paths), ("界面", ui_paths)):
        missing_index = sorted(selected - indexed_paths)
        if missing_index:
            raise BuildSeedError(f"以下{label}不在激活索引文件表中: " + ", ".join(missing_index))
        missing_disk = sorted(
            path for path in selected if not game_root.joinpath(*path.split("/")).is_file()
        )
        if missing_disk:
            raise BuildSeedError(f"以下{label}文件在资源库中不存在: " + ", ".join(missing_disk))
    if not derived_root.is_dir():
        raise BuildSeedError(f"派生目录不存在: {derived_root}")
    derived_files = sorted(path for path in derived_root.rglob("*") if path.is_file())
    links = [path for path in derived_root.rglob("*") if path.is_symlink()]
    if links:
        raise BuildSeedError(f"derived 中不支持符号链接: {links[0]}")

    download_doc = _read_json(download_index, "下载清单")
    if not isinstance(download_doc, Mapping):
        raise BuildSeedError(f"{download_index} 必须是 JSON 对象")
    _validate_download_identity(
        download_doc,
        asset_version=asset_version,
        catalog_hash=catalog_hash,
        download_index=download_index,
    )
    catalogs: list[tuple[str, Path]] = []
    for field, label in (
        ("catalog_file", "基础 catalog"),
        ("supplement_catalog_file", "补充 catalog"),
    ):
        name = download_doc.get(field)
        if name in (None, ""):
            continue
        if not isinstance(name, str):
            raise BuildSeedError(f"下载清单的 {field} 必须是字符串")
        catalogs.append(
            (
                name,
                _resolve_catalog(
                    name,
                    cache_root=catalog_cache,
                    catalog_dir=catalog_dir,
                ),
            )
        )
    _validate_catalog_digest(
        catalogs,
        expected=catalog_hash,
        download_index=download_index,
    )

    try:
        snapshot_index = strip_index(index_doc, icon_paths | ui_paths)
        writer = SeedWriter(out, game=GAME, generation=generation, source=source)

        def populate(seed: SeedWriter) -> None:
            seed.set_index(snapshot_index)
            for source_file in derived_files:
                relative = source_file.relative_to(derived_root).as_posix()
                if relative == "catalog.json":
                    seed.add_bytes("derived/catalog.json", _json_bytes(snapshot_catalog))
                elif relative.startswith("voices/"):
                    # 语音文档只描述 cue；快照不带音频，发出会把未下载显示成已下载。
                    continue
                else:
                    seed.add_path(f"derived/{relative}", source_file)
            for relative in sorted(icon_paths | ui_paths):
                seed.add_path(relative, game_root.joinpath(*relative.split("/")))
            seed.set_download(download_index.read_bytes(), gzip_compress=True)
            for name, path in catalogs:
                seed.add_catalog(name, path.read_bytes(), gzip_compress=True)

        descriptor = writer.build(populate)
    except (OSError, SeedPackError) as exc:
        raise BuildSeedError(f"生成快照失败: {exc}") from None
    return descriptor


def _defaults() -> tuple[Path, Path, Path, Path]:
    """定位活动存储根下的库、下载清单与 catalog 缓存。

    源码工作区的存储根是仓库根的 ``data``，其下依次是 ``library-root`` 与
    ``data/{index,cache}``；设置 ``DSV_STORAGE_ROOT`` 时改用该存储根。
    迁移前的 ``data/index`` 与 ``data/cache`` 是残留目录，不再作为默认输入。
    """
    override = os.environ.get("DSV_STORAGE_ROOT", "").strip()
    storage_root = Path(override).expanduser() if override else MAIN_ROOT.parent / "data"
    library_root = storage_root / "library-root"
    download_index = storage_root / "data" / "index" / GAME / f"{GAME}.download.json"
    catalog_cache = storage_root / "data" / "cache" / GAME
    out = PLUGIN_ROOT / GAME / "seed"
    return library_root, download_index, catalog_cache, out


def main(argv: list[str] | None = None) -> int:
    default_library, default_download, default_catalog, default_out = _defaults()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library-root", type=Path, default=default_library)
    parser.add_argument("--download-index", type=Path, default=default_download)
    parser.add_argument(
        "--catalog-cache",
        type=Path,
        default=default_catalog,
        help="下载清单缓存根；其下 catalog/ 与根目录都会查找 catalog",
    )
    parser.add_argument(
        "--catalog-dir",
        type=Path,
        default=None,
        help="本机 Addressables catalog 目录；省略时用 LocalLow 默认目录",
    )
    parser.add_argument("--out", type=Path, default=default_out)
    args = parser.parse_args(argv)
    try:
        descriptor = build_seed(
            args.library_root,
            args.download_index,
            args.out,
            catalog_cache=args.catalog_cache,
            catalog_dir=args.catalog_dir,
        )
    except BuildSeedError as exc:
        parser.error(str(exc))
    total_bytes = sum(item["bytes"] for item in descriptor["files"])
    download = descriptor.get("download")
    if download:
        total_bytes += download["bytes"]
    total_files = len(descriptor["files"]) + bool(download)
    print(f"generation: {descriptor['generation']}")
    print(f"entries: {descriptor['entry_count']}")
    print(f"files: {total_files}")
    print(f"bytes: {total_bytes}")
    print(f"output: {args.out.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
