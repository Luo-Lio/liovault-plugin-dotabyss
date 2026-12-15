"""DOTABYSS 按角色和剧情键展开批量采集范围。"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from pathlib import Path, PurePosixPath
from typing import Any


_ENTRY_FILE_FIELDS = ("path", "file", "file_path", "file_paths", "files")
#: 酒馆章由三段脚本组成；页面与目录只暴露中段键，下载时要把同组脚本一起带上。
_STORY_SEGMENT = re.compile(r"^(hmr_[0-9]+)([123])$")
#: 立绘引用形如 ``111801001G``；只有这种完整 art id 才值得回查清单立绘。
ART_REFERENCE_RE = re.compile(r"^[0-9]{9}[GX]$", re.IGNORECASE)
#: 剧本里的背景引用可能带 UI 前缀，查找清单时去掉。
BG_REFERENCE_PREFIX = "UI/BG/Novel/"


def story_keys_for_character(
    stories: Any,
    character_id: Any,
    *,
    r18_only: bool = False,
) -> list[str]:
    """按角色筛选日常、家庭与酒馆剧情键,坏目录输入返回空列表。

    Args:
        stories: 目录中的剧情记录列表。
        character_id: 角色 id;比较前转换为字符串。
        r18_only: 为真时只取 ``hmr_`` 酒馆剧情;否则包含 ``hmn_``、``men_`` 与 ``hmr_``。

    Returns:
        list[str]: 去重并按键排序的剧情键。
    """
    if not isinstance(stories, list) or not isinstance(r18_only, bool) or character_id is None:
        return []
    try:
        target_id = str(character_id)
    except Exception:
        return []
    prefixes = ("hmr_",) if r18_only else ("hmn_", "men_", "hmr_")
    keys: set[str] = set()
    for story in stories:
        if not isinstance(story, Mapping):
            continue
        if story.get("character_id") != target_id:
            continue
        key = story.get("key")
        if isinstance(key, str) and key and key.startswith(prefixes):
            keys.add(key)
    return sorted(keys)


def _entry_key(entry: Any) -> str:
    """读取可用的清单 key;非法条目返回空串。"""
    if not isinstance(entry, Mapping):
        return ""
    key = entry.get("key")
    return key if isinstance(key, str) and key else ""


def _entry_file_paths(entry: Mapping[str, Any]) -> Iterable[str]:
    """读取可选的文件路径字段,不把 bundle 引用当成素材路径。"""
    def visit(value: Any) -> Iterable[str]:
        if isinstance(value, str) and value:
            yield value
        elif isinstance(value, Mapping):
            for field in ("path", "file", "file_path"):
                child = value.get(field)
                if isinstance(child, str) and child:
                    yield child
        elif isinstance(value, (list, tuple)):
            for item in value:
                yield from visit(item)

    for field in _ENTRY_FILE_FIELDS:
        yield from visit(entry.get(field))


def _effect_key_matches(key: Any, reference: str) -> bool:
    """判断特效目录条目是否对应剧情里的特效路径。"""
    if not isinstance(key, str) or not key:
        return False
    normalized = key.replace("\\", "/").strip("/").casefold()
    if normalized.endswith(".prefab"):
        normalized = normalized[:-7]
    target = reference.replace("\\", "/").strip("/").casefold()
    if target.endswith(".prefab"):
        target = target[:-7]
    return bool(target) and (normalized == target or normalized.endswith("/" + target))


def _program_references(
    document: Any,
) -> tuple[set[str], set[str], set[str], set[str], set[str], set[str]]:
    """递归提取程序里的资源键、音频路径、模型、特效、立绘与背景引用。"""
    resource_keys: set[str] = set()
    asset_paths: set[str] = set()
    models: set[str] = set()
    effects: set[str] = set()
    portraits: set[str] = set()
    backgrounds: set[str] = set()

    def walk(value: Any) -> None:
        if isinstance(value, Mapping):
            resource_key = value.get("resource_key")
            if isinstance(resource_key, str) and resource_key.startswith("Assets/"):
                resource_keys.add(resource_key)
            for field in ("voice", "audio", "resource"):
                path = value.get(field)
                if isinstance(path, str) and path.startswith("assets/"):
                    asset_paths.add(path)
            model = value.get("model")
            if isinstance(model, str) and model.startswith("l2d_") and len(model) > 4:
                models.add(model)
            op = str(value.get("op") or "")
            args = value.get("args")
            if isinstance(args, list):
                if op in {"dotprefabload", "prefabloadui", "prefabshowall"}:
                    if len(args) > 1 and isinstance(args[1], str) and args[1]:
                        effects.add(args[1])
                elif op == "l2dshow" and args and isinstance(args[0], str):
                    model = args[0].strip()
                    if model.startswith("l2d_") and len(model) > 4:
                        models.add(model)
                elif op in {"bg", "subimage"} and args and isinstance(args[0], str):
                    reference = args[0].strip()
                    if reference.startswith(BG_REFERENCE_PREFIX):
                        reference = reference[len(BG_REFERENCE_PREFIX):].strip("/")
                    background = PurePosixPath(reference.replace("\\", "/")).stem
                    if background:
                        backgrounds.add(background.casefold())
                elif op == "charaload" and len(args) > 1 and isinstance(args[1], str):
                    art_id = args[1].strip().upper()
                    if ART_REFERENCE_RE.fullmatch(art_id):
                        portraits.add(art_id)
                elif (
                    op == "objectload"
                    and len(args) > 2
                    and str(args[1]).upper() == "CHARA"
                    and isinstance(args[2], str)
                ):
                    art_id = args[2].strip().upper()
                    if ART_REFERENCE_RE.fullmatch(art_id):
                        portraits.add(art_id)
            for child in value.values():
                walk(child)
        elif isinstance(value, (list, tuple)):
            for child in value:
                walk(child)

    walk(document)
    return resource_keys, asset_paths, models, effects, portraits, backgrounds


def _read_story_program(derived_root: Path, story_key: str) -> Mapping[str, Any] | None:
    """读取单集派生程序;缺失、坏 JSON 或非对象时返回 None。"""
    try:
        path = derived_root / "stories" / f"{story_key}.json"
        if not path.is_file():
            return None
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError, TypeError):
        return None
    return document if isinstance(document, Mapping) else None


def expand_story_keys(
    derived_root: Path,
    manifest_entries: list[dict[str, Any]],
    story_keys: Iterable[str],
    *,
    fallback_derived_root: Path | None = None,
) -> tuple[list[str], list[str]]:
    """把剧情键展开为脚本、引用素材与清单依赖。

    每章只附带清单中以该剧情键为组的剧情语音，以及以 ``<key>_bgv`` 为组的
    背景语音；角色鉴赏语音等其它语音组不会随剧情任务下载。

    Args:
        derived_root: 游戏活树中的 ``derived`` 目录。
        manifest_entries: 下载清单的条目列表。
        story_keys: 需要采集的剧情键。
        fallback_derived_root: 本地程序缺失时改读的派生目录（插件 seed 快照）。
            首次在线下载时活树里还没有剧本程序，靠它展开本集引用的立绘与动画。

    Returns:
        tuple[list[str], list[str]]: 排序去重的清单条目 key,以及派生程序缺失或
        无法解析的剧情键。剧情键本身始终保留在第一个列表中；酒馆章的中段键
        会带上同组另两段脚本。

    复杂度:
        时间 O(E + R + D),空间 O(E + R),E 为清单条目数、R 为剧情引用数、D 为
        被访问的依赖数。
    """
    key_to_entry: dict[str, Mapping[str, Any]] = {}
    group_to_entries: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    path_to_entries: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    portrait_entries: dict[str, Mapping[str, Any]] = {}
    background_entries: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    effect_entries: list[Mapping[str, Any]] = []

    entries = manifest_entries if isinstance(manifest_entries, list) else []
    for entry in entries:
        key = _entry_key(entry)
        if not key:
            continue
        # 相同 key 只保留首条作为依赖展开入口;group/path 映射仍保留所有记录。
        key_to_entry.setdefault(key, entry)
        kind = entry.get("kind")
        if kind == "effect":
            effect_entries.append(entry)
        elif kind == "charastand":
            portrait = re.search(r"CharaStand([0-9]{9}[GX])\.prefab$", key, re.IGNORECASE)
            if portrait is not None:
                portrait_entries.setdefault(portrait.group(1).upper(), entry)
        elif kind == "bg":
            background = PurePosixPath(key.replace("\\", "/")).stem.casefold()
            if background:
                background_entries[background].append(entry)
        group = entry.get("group")
        if isinstance(group, str) and group:
            group_to_entries[group].append(entry)
        for path in _entry_file_paths(entry):
            normalized = path.replace("\\", "/")
            path_to_entries[normalized].append(entry)

    selected: set[str] = set()
    missing: set[str] = set()
    valid_story_keys: list[str] = []
    try:
        story_iterator = iter(story_keys)
    except TypeError:
        return [], []

    for story_key in story_iterator:
        if not isinstance(story_key, str) or not story_key:
            continue
        if story_key not in selected:
            selected.add(story_key)
            valid_story_keys.append(story_key)

    # 酒馆章在目录里只有中段键，另两段脚本不单独成章。只下载中段会让派生程序
    # 缺开场或收尾，编译报「剧情脚本依赖未完整」；这里把同组脚本一并选中。
    for story_key in valid_story_keys:
        matched = _STORY_SEGMENT.fullmatch(story_key)
        if matched is None:
            continue
        for suffix in "123":
            sibling = matched.group(1) + suffix
            if sibling != story_key and sibling in key_to_entry:
                selected.add(sibling)

    def add_entries(candidates: Iterable[Mapping[str, Any]]) -> None:
        for entry in candidates:
            key = _entry_key(entry)
            if key:
                selected.add(key)

    for story_key in valid_story_keys:
        # 剧情键来自本机派生目录;拒绝路径分隔符,避免不可信 key 越出 stories 目录。
        if "/" in story_key or "\\" in story_key:
            missing.add(story_key)
            continue
        # 只取本章的两类语音组；角色语音（如 outv_<art_id>）不会匹配这些键。
        add_entries(
            entry for entry in group_to_entries.get(story_key, ())
            if entry.get("kind") == "voice"
        )
        add_entries(
            entry for entry in group_to_entries.get(story_key + "_bgv", ())
            if entry.get("kind") == "bgv"
        )
        document = _read_story_program(Path(derived_root), story_key)
        if document is None and fallback_derived_root is not None:
            # 首次下载时活树里还没有程序，但 seed 快照里有同一集的引用关系。
            document = _read_story_program(Path(fallback_derived_root), story_key)
        if document is None:
            missing.add(story_key)
            continue

        resource_keys, asset_paths, models, effects, portraits, backgrounds = (
            _program_references(document)
        )
        for key in resource_keys | models | asset_paths:
            entry = key_to_entry.get(key)
            if entry is not None:
                add_entries((entry,))
        for model in models:
            add_entries(group_to_entries.get(model, ()))
        # 已经解析出的立绘会带 resource_key；立绘缺失时程序里只剩 charaload
        # 的 art id，也要按 id 回查清单，否则整章下载永远补不齐皮肤立绘。
        for portrait in portraits:
            entry = portrait_entries.get(portrait)
            if entry is not None:
                add_entries((entry,))
        # 背景缺失时程序里同样没有 resource 路径；按原始引用名回查清单。
        for background in backgrounds:
            add_entries(background_entries.get(background, ()))
        for reference in effects:
            add_entries(
                entry for entry in effect_entries
                if _effect_key_matches(entry.get("key"), reference)
            )
        for path in asset_paths:
            add_entries(path_to_entries.get(path.replace("\\", "/"), ()))
            # 语音 cue 不按路径扩展成其它 bank；章节语音只从上面的精确组名加入。
            stem = PurePosixPath(path.replace("\\", "/")).stem
            add_entries(group_to_entries.get(stem, ()))

    # 依赖只纳入当前清单存在的 key;队列保证多层依赖逐层展开且循环引用终止。
    pending = list(selected)
    visited: set[str] = set()
    while pending:
        key = pending.pop()
        if key in visited:
            continue
        visited.add(key)
        entry = key_to_entry.get(key)
        if entry is None:
            continue
        dependencies = entry.get("depends_on")
        if not isinstance(dependencies, (list, tuple)):
            continue
        for dependency in dependencies:
            if (
                isinstance(dependency, str)
                and dependency
                and dependency in key_to_entry
                and dependency not in selected
            ):
                selected.add(dependency)
                pending.append(dependency)

    return sorted(selected), sorted(missing)
