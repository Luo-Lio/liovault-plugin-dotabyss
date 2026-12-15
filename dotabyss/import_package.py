"""DOTABYSS 资源包的扫描、选择与 catalog 重建。

DOTABYSS 的目录里有角色、立绘、剧情与界面素材；剧情按 ``series`` 分角色、
日常与 R18，旧目录缺 ``series`` 时按 ``hmn`` / ``men`` / ``hmr`` 前缀回退。
导入只写选中的条目与它们的派生文件，``catalog.json`` 按最终索引重新裁剪。
"""

from __future__ import annotations

import json
import re
from pathlib import Path, PurePosixPath
from typing import Any

from core.jsonutil import indented_json_bytes
from core.library.paths import normalize_relative
from core.library.schema import GenerationIndex, IndexEntry, SourceRef
from tools.import_common import (
    PackageError,
    PackageReader,
    PackageReader as _PackageReader,
    derived_path as _derived_path,
    json_document as _json_document,
    local_derived_exists as _local_derived_exists,
    merge_catalog_rows as _merge_catalog_rows,
    validate_catalog_identity,
)

GAME = "dotabyss"
CATEGORIES = ("sprites", "voice", "story", "r18")
STORY_GROUPS = (("main", "主线剧情"), ("side", "支线剧情"))

_SOURCE_MODES = frozenset({"official_cdn", "offline_snapshot"})
_STORY_GROUP_IDS = ("main", "side")
_STORY_GROUP_PREFIXES = {"main": "mas", "side": "evs"}
_CHARACTER_STORY_SERIES = frozenset({"chara", "home", "tavern"})


def _has_story_prefix(key: Any, prefix: str) -> bool:
    return isinstance(key, str) and key.startswith(prefix + "_")


def _is_character_story(story: dict[str, Any]) -> bool:
    """判断是否属于角色剧情,兼容缺少 series 的旧 catalog。"""
    if story.get("series") in _CHARACTER_STORY_SERIES:
        return True
    if "series" not in story:
        key = story.get("key")
        return any(_has_story_prefix(key, prefix) for prefix in ("hmn", "men", "hmr"))
    return False


def _is_r18_story(story: dict[str, Any]) -> bool:
    """识别酒馆剧情,新目录按 series、旧目录按 hmr_ 前缀。"""
    return story.get("series") == "tavern" or _has_story_prefix(story.get("key"), "hmr")


def _is_story_group_item(story: dict[str, Any], group: str) -> bool:
    """判断剧情是否属于主线/支线,旧 catalog 按剧情键前缀回退。"""
    if group not in _STORY_GROUP_PREFIXES:
        return False
    if "series" in story:
        return story.get("series") == group
    return _has_story_prefix(story.get("key"), _STORY_GROUP_PREFIXES[group])


def _art_prefixes(roster: dict[str, Any] | None) -> set[str]:
    prefixes: set[str] = set()
    if not isinstance(roster, dict):
        return prefixes

    def add(value: Any) -> None:
        if not isinstance(value, str):
            return
        prefix = value[:9]
        if re.fullmatch(r"[0-9]{9}", prefix):
            prefixes.add(prefix)

    add(roster.get("art_id"))
    for skin in roster.get("skins", []) if isinstance(roster.get("skins", []), list) else []:
        if not isinstance(skin, dict):
            continue
        add(skin.get("art_id"))
        variants = skin.get("variants")
        if isinstance(variants, dict):
            for variant in variants.values():
                if isinstance(variant, dict):
                    add(variant.get("art_id"))
    return prefixes


def _catalog_id_map(rows: list[Any], label: str) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        raw_id = row.get("id")
        if raw_id is None or not str(raw_id):
            continue
        result[str(raw_id)] = row
    return result


def _entry_indexes(entries: list[IndexEntry], *, include_number_tokens: bool = True) -> tuple[
    dict[str, list[IndexEntry]],
    dict[str, dict[str, list[IndexEntry]]],
    dict[str, list[IndexEntry]],
    dict[str, list[IndexEntry]],
    dict[str, list[IndexEntry]],
]:
    """一次遍历建立按类型、资源组、路径与角色资源号查询的索引。"""
    entries_by_kind: dict[str, list[IndexEntry]] = {}
    groups_by_kind: dict[str, dict[str, list[IndexEntry]]] = {}
    entries_by_group: dict[str, list[IndexEntry]] = {}
    voice_by_art_id: dict[str, list[IndexEntry]] = {}
    group_number_tokens: dict[str, list[IndexEntry]] = {}
    for entry in entries:
        if not isinstance(entry.kind, str):
            continue
        entries_by_kind.setdefault(entry.kind, []).append(entry)
        if not isinstance(entry.group, str):
            continue
        groups_by_kind.setdefault(entry.kind, {}).setdefault(entry.group, []).append(entry)
        entries_by_group.setdefault(entry.group, []).append(entry)
        if entry.kind == "voice":
            for prefix in ("outv", "hmn", "hmr"):
                marker = prefix + "_"
                if entry.group.startswith(marker):
                    art_id = entry.group[len(marker):len(marker) + 9]
                    if re.fullmatch(r"[0-9]{9}", art_id):
                        voice_by_art_id.setdefault(art_id, []).append(entry)
                    break
        if include_number_tokens and entry.kind in {"voice", "bgv"}:
            tokens = {
                run[start:start + 7]
                for match in re.finditer(r"[0-9]{7,}", entry.group)
                for run in (match.group(),)
                for start in range(len(run) - 6)
            }
            for token in tokens:
                group_number_tokens.setdefault(token, []).append(entry)
    return (
        entries_by_kind,
        groups_by_kind,
        entries_by_group,
        voice_by_art_id,
        group_number_tokens,
    )


def _character_availability(
    catalog: dict[str, Any], index: GenerationIndex, reader: _PackageReader
) -> tuple[list[dict[str, Any]], dict[str, int], list[str]]:
    entries = index.entries
    key_entries = {entry.key: entry for entry in entries}
    (
        _entries_by_kind,
        groups_by_kind,
        _entries_by_group,
        voice_by_art_id,
        _group_number_tokens,
    ) = _entry_indexes(entries, include_number_tokens=False)
    live2d_by_group = groups_by_kind.get("live2d", {})
    roster_rows = catalog.get("roster", [])
    character_rows = catalog.get("characters", [])
    roster_by_id = _catalog_id_map(roster_rows, "roster")
    characters_by_id = _catalog_id_map(character_rows, "characters")
    ids = list(roster_by_id)
    ids.extend(character_id for character_id in characters_by_id if character_id not in roster_by_id)
    stories_by_id: dict[str, list[dict[str, Any]]] = {}
    story_group_counts = {group: 0 for group in _STORY_GROUP_IDS}
    warnings: list[str] = []
    for story in catalog.get("stories", []):
        if not isinstance(story, dict):
            continue
        key = story.get("key")
        if not isinstance(key, str) or key not in key_entries:
            continue
        is_character_story = _is_character_story(story)
        story_groups = [
            group for group in _STORY_GROUP_IDS if _is_story_group_item(story, group)
        ]
        if not is_character_story and not story_groups:
            continue
        program_path = _story_program_path(story)
        if not reader.exists(program_path):
            warnings.append(f"缺少剧情程序: {key}")
            continue
        if is_character_story:
            character_id = str(story.get("character_id", ""))
            if character_id:
                stories_by_id.setdefault(character_id, []).append(story)
        for group in story_groups:
            story_group_counts[group] += 1

    result: list[dict[str, Any]] = []
    for character_id in ids:
        roster = roster_by_id.get(character_id)
        character = characters_by_id.get(character_id)
        name = (roster or {}).get("name") or (character or {}).get("name") or character_id
        categories: list[str] = []
        sprite_available = False
        if isinstance(roster, dict):
            for skin in roster.get("skins", []) if isinstance(roster.get("skins", []), list) else []:
                if not isinstance(skin, dict):
                    continue
                variants = skin.get("variants")
                if not isinstance(variants, dict):
                    continue
                if any(
                    isinstance(variant, dict)
                    and isinstance(variant.get("key"), str)
                    and (variant.get("key") in key_entries)
                    and key_entries[variant["key"]].kind == "charastand"
                    for variant in variants.values()
                ):
                    sprite_available = True
            model_ids = {
                item.get("id") for item in roster.get("live2d", [])
                if isinstance(item, dict) and isinstance(item.get("id"), str)
            } if isinstance(roster.get("live2d", []), list) else set()
            if any(live2d_by_group.get(model_id) for model_id in model_ids):
                sprite_available = True
        elif isinstance(character, dict):
            portrait_key = character.get("portrait_key")
            sprite_available = (
                isinstance(portrait_key, str)
                and portrait_key in key_entries
                and key_entries[portrait_key].kind == "charastand"
            )
        if sprite_available:
            categories.append("sprites")

        art_ids = _art_prefixes(roster)
        if any(voice_by_art_id.get(art_id) for art_id in art_ids):
            categories.append("voice")

        stories = stories_by_id.get(character_id, [])
        story_count = len(stories)
        r18_count = sum(1 for story in stories if _is_r18_story(story))
        if story_count:
            categories.append("story")
        if r18_count:
            categories.append("r18")
        result.append({
            "id": character_id,
            "name": str(name),
            "categories": categories,
            "stories": story_count,
        })
    return result, story_group_counts, list(dict.fromkeys(warnings))


def _story_program_path(story: dict[str, Any]) -> str:
    key = story.get("key")
    expected = f"stories/{key}.json" if isinstance(key, str) else ""
    value = story.get("program_path")
    if not isinstance(value, str) or not value:
        raise PackageError(f"剧情 {key!r} 缺少 program_path")
    try:
        safe = normalize_relative(value)
    except ValueError as exc:
        raise PackageError(f"剧情 {key!r} 的 program_path 不安全") from exc
    if safe.startswith("derived/"):
        safe = safe[len("derived/"):]
    if safe != expected:
        raise PackageError(f"剧情 {key!r} 的 program_path 必须是 {expected}")
    return f"derived/{safe}"


def _scan_dotabyss(
    reader: _PackageReader, index: GenerationIndex, catalog: dict[str, Any]
) -> dict[str, Any]:
    """DOTABYSS 的角色、剧情分组与界面素材概要。"""
    characters, story_group_counts, warnings = _character_availability(
        catalog, index, reader
    )
    has_ui = False
    ui = catalog.get("ui")
    if isinstance(ui, str) and ui:
        try:
            has_ui = reader.exists(_derived_path(ui))
        except PackageError:
            has_ui = False
    has_ui = has_ui or any(entry.kind == "ui" for entry in index.entries)
    return {
        "catalog": {
            "characters": len(catalog.get("characters", [])),
            "stories": len(catalog.get("stories", [])),
            "roster": len(catalog.get("roster", [])),
        },
        "characters": characters,
        "storyGroups": [
            {
                "id": group,
                "label": "主线剧情" if group == "main" else "支线剧情",
                "count": story_group_counts[group],
            }
            for group in _STORY_GROUP_IDS
        ],
        "ui": has_ui,
        "warnings": warnings,
    }


def _asset_prefixes(roster: dict[str, Any] | None) -> set[str]:
    return _art_prefixes(roster)


def _story_rows(catalog: dict[str, Any]) -> list[dict[str, Any]]:
    return [story for story in catalog.get("stories", []) if isinstance(story, dict)]


def _select_and_expand(
    reader: _PackageReader,
    index: GenerationIndex,
    catalog: dict[str, Any],
    selection: list[tuple[str, list[str]]],
    story_groups: list[str],
    ui: bool,
) -> tuple[list[IndexEntry], dict[str, bytes], set[str], list[str]]:
    entries_by_key = {entry.key: entry for entry in index.entries}
    (
        entries_by_kind,
        groups_by_kind,
        entries_by_group,
        voice_by_art_id,
        group_number_tokens,
    ) = _entry_indexes(index.entries)
    live2d_by_group = groups_by_kind.get("live2d", {})
    entry_positions = {entry.key: position for position, entry in enumerate(index.entries)}
    reverse_files: dict[str, list[str]] = {}
    for entry in index.entries:
        for item in entry.files:
            try:
                relative = normalize_relative(item.path)
            except (TypeError, ValueError):
                continue
            reverse_files.setdefault(relative, []).append(entry.key)

    roster_by_id = _catalog_id_map(catalog.get("roster", []), "roster")
    characters_by_id = _catalog_id_map(catalog.get("characters", []), "characters")
    all_character_ids = set(roster_by_id) | set(characters_by_id)
    story_rows = _story_rows(catalog)
    stories_by_character: dict[str, list[dict[str, Any]]] = {}
    for story in story_rows:
        character_id = story.get("character_id")
        if isinstance(character_id, str):
            stories_by_character.setdefault(character_id, []).append(story)
    selected_stories: dict[str, dict[str, Any]] = {}
    selected_keys: set[str] = set()

    def add_key(key: Any) -> None:
        if isinstance(key, str) and key in entries_by_key:
            selected_keys.add(key)

    def add_entries_in_index_order(matches: list[IndexEntry]) -> None:
        for entry in sorted(matches, key=lambda item: entry_positions[item.key]):
            add_key(entry.key)

    for character_id, categories in selection:
        if categories and character_id not in all_character_ids:
            raise PackageError(f"资源包中没有角色: {character_id}")
        roster = roster_by_id.get(character_id)
        character = characters_by_id.get(character_id)
        for category in categories:
            if category == "sprites":
                if isinstance(roster, dict):
                    for skin in roster.get("skins", []) if isinstance(roster.get("skins", []), list) else []:
                        if not isinstance(skin, dict):
                            continue
                        variants = skin.get("variants")
                        if not isinstance(variants, dict):
                            continue
                        for variant_name in ("G", "X"):
                            variant = variants.get(variant_name)
                            if not isinstance(variant, dict):
                                continue
                            key = variant.get("key")
                            entry = entries_by_key.get(key) if isinstance(key, str) else None
                            if entry is not None and entry.kind == "charastand":
                                add_key(key)
                    model_ids = {
                        item.get("id") for item in roster.get("live2d", [])
                        if isinstance(item, dict) and isinstance(item.get("id"), str)
                    } if isinstance(roster.get("live2d", []), list) else set()
                    add_entries_in_index_order([
                        entry
                        for model_id in model_ids
                        for entry in live2d_by_group.get(model_id, [])
                    ])
                elif isinstance(character, dict):
                    add_key(character.get("portrait_key"))
            elif category == "voice":
                prefixes = _asset_prefixes(roster)
                add_entries_in_index_order([
                    entry
                    for art_id in prefixes
                    for entry in voice_by_art_id.get(art_id, [])
                ])
            elif category in {"story", "r18"}:
                for story in stories_by_character.get(character_id, []):
                    key = story.get("key")
                    if (
                        story.get("character_id") == character_id
                        and isinstance(key, str)
                        and key in entries_by_key
                        and (
                            _is_character_story(story)
                            if category == "story"
                            else _is_r18_story(story)
                        )
                    ):
                        selected_stories[key] = story
                        add_key(key)

    if story_groups:
        for story in story_rows:
            key = story.get("key")
            if not isinstance(key, str) or key not in entries_by_key:
                continue
            if any(_is_story_group_item(story, group) for group in story_groups):
                selected_stories[key] = story
                add_key(key)

    if ui:
        for entry in entries_by_kind.get("ui", []):
            add_key(entry.key)

    derived_sources: dict[str, bytes] = {}
    story_programs: dict[str, dict[str, Any]] = {}
    derived_targets: set[str] = set()

    def require_story_program(story: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        key = story.get("key")
        if not isinstance(key, str) or not key:
            raise PackageError("catalog 剧情缺少 key")
        path = _story_program_path(story)
        if not reader.exists(path):
            raise PackageError(f"资源包缺少剧情程序: {key}")
        payload = reader.read_bytes(path)
        try:
            document = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise PackageError(f"剧情程序 {key}无法解析: {exc}") from exc
        if not isinstance(document, dict):
            raise PackageError(f"剧情程序 {key}必须是 JSON 对象")
        story_programs[key] = document
        derived_sources[path] = payload
        derived_targets.add(path)
        return path, document

    for key in sorted(selected_stories):
        require_story_program(selected_stories[key])

    pending = list(selected_keys)
    visited: set[str] = set()
    while pending:
        key = pending.pop()
        if key in visited:
            continue
        visited.add(key)
        entry = entries_by_key.get(key)
        if entry is None:
            continue
        for dependency in entry.depends_on:
            if isinstance(dependency, str) and dependency in entries_by_key and dependency not in selected_keys:
                selected_keys.add(dependency)
                pending.append(dependency)

    def add_asset_reference(value: Any, story_key: str) -> None:
        if not isinstance(value, str):
            return
        if value in entries_by_key:
            add_key(value)
            return
        if value.startswith("assets/"):
            try:
                safe = normalize_relative(value)
            except ValueError:
                return
            matched = reverse_files.get(safe, [])
            if matched:
                for key in matched:
                    add_key(key)
                return
            basename = PurePosixPath(safe).name
            stem = basename.rsplit(".", 1)[0]
            if PurePosixPath(safe).parts[1:2] in ( ("voice",), ("bgv",) ):
                number_tokens = re.findall(r"[0-9]{7,}", basename)
                if not number_tokens:
                    number_tokens = re.findall(r"[0-9]{7,}", story_key)
                matches_by_key: dict[str, IndexEntry] = {}
                for token in number_tokens:
                    candidates = group_number_tokens.get(token[:7], [])
                    for entry in candidates:
                        if token in entry.group:
                            matches_by_key[entry.key] = entry
                add_entries_in_index_order(list(matches_by_key.values()))
            else:
                for entry in entries_by_group.get(stem, []):
                    add_key(entry.key)

    for story_key, program in story_programs.items():
        commands = program.get("commands", [])
        if isinstance(commands, list):
            for command in commands:
                if not isinstance(command, dict):
                    continue
                add_asset_reference(command.get("resource_key"), story_key)
                for field in ("voice", "audio", "resource"):
                    add_asset_reference(command.get(field), story_key)
                model = command.get("model")
                if isinstance(model, str) and model:
                    for entry in live2d_by_group.get(model, []):
                        add_key(entry.key)
        actors = program.get("actors", [])
        # 当前程序把 actors 写成 ``{槽位: 角色}``；旧事件流用的是数组。
        # 两种形状都要展开，否则只导入剧情时立绘场景和角色资源会漏掉。
        if isinstance(actors, dict):
            actors = list(actors.values())
        if isinstance(actors, list):
            for actor in actors:
                if not isinstance(actor, dict):
                    continue
                add_asset_reference(actor.get("resource_key"), story_key)
                scene = actor.get("scene")
                if isinstance(scene, str) and scene:
                    derived_targets.add(_derived_path(scene))

    # 脚本引用可能新添索引项，再走一次依赖闭包。
    pending = list(selected_keys)
    visited.clear()
    while pending:
        key = pending.pop()
        if key in visited:
            continue
        visited.add(key)
        entry = entries_by_key.get(key)
        if entry is None:
            continue
        for dependency in entry.depends_on:
            if isinstance(dependency, str) and dependency in entries_by_key and dependency not in selected_keys:
                selected_keys.add(dependency)
                pending.append(dependency)

    for character_id, categories in selection:
        roster = roster_by_id.get(character_id)
        if not isinstance(roster, dict):
            continue
        if "sprites" in categories:
            for skin in roster.get("skins", []) if isinstance(roster.get("skins", []), list) else []:
                if not isinstance(skin, dict):
                    continue
                variants = skin.get("variants")
                if not isinstance(variants, dict):
                    continue
                for variant_name in ("G", "X"):
                    variant = variants.get(variant_name)
                    if isinstance(variant, dict) and variant.get("scene"):
                        derived_targets.add(_derived_path(variant["scene"]))
            for model in roster.get("live2d", []) if isinstance(roster.get("live2d", []), list) else []:
                if isinstance(model, dict) and model.get("path"):
                    derived_targets.add(_derived_path(model["path"]))
        if "voice" in categories:
            voice = roster.get("voice")
            if isinstance(voice, dict) and voice.get("path"):
                derived_targets.add(_derived_path(voice["path"]))

    if ui:
        ui = catalog.get("ui")
        if isinstance(ui, str) and ui:
            derived_targets.add(_derived_path(ui))

    # 剧情程序缺失必须中止；其余派生文件可缺失，执行时以 warning 告知。
    optional_missing: list[str] = []
    story_program_paths = {
        _story_program_path(story) for story in selected_stories.values()
    }
    for path in sorted(derived_targets):
        if path in story_program_paths:
            continue
        elif reader.exists(path):
            derived_sources[path] = reader.read_bytes(path)
        else:
            optional_missing.append(path)

    selected_entries = [entries_by_key[key] for key in selected_keys if key in entries_by_key]
    return selected_entries, derived_sources, set(selected_stories), optional_missing


def _catalog_after_import(
    package_catalog: dict[str, Any],
    local_catalog: dict[str, Any] | None,
    entries: list[IndexEntry],
    staged_paths: set[str],
    library_root: Path,
    game: str,
    generation: str,
    source: SourceRef,
) -> dict[str, Any]:
    local_catalog = local_catalog or {}
    catalog = dict(package_catalog)
    catalog["generation"] = generation
    catalog["source"] = source.to_dict()
    if catalog.get("source_mode") not in _SOURCE_MODES:
        catalog["source_mode"] = "official_cdn"
    entry_by_key = {entry.key: entry for entry in entries}
    keys = set(entry_by_key)

    def exists(relative: str) -> bool:
        full = _derived_path(relative)
        return full in staged_paths or _local_derived_exists(library_root, game, full)

    catalog["stories"] = [
        story for story in _merge_catalog_rows(
            package_catalog.get("stories", []), local_catalog.get("stories", []), "key"
        )
        if isinstance(story.get("key"), str)
        and story["key"]
        and (
            # 官方目录占位:脚本还没下载,索引里也没有它,但角色页要靠这行给出
            # 下载入口。按索引或程序存在性裁掉,新角色就会显示「没有剧情」且
            # 无法提交下载。
            story.get("catalog") is True
            or (
                story["key"] in keys
                and exists(f"stories/{story['key']}.json")
            )
        )
    ]
    roster_rows = _merge_catalog_rows(
        package_catalog.get("roster", []), local_catalog.get("roster", []), "id"
    )
    character_rows = _merge_catalog_rows(
        package_catalog.get("characters", []), local_catalog.get("characters", []), "id"
    )
    stories_by_character = {
        str(story.get("character_id"))
        for story in catalog["stories"]
        if story.get("character_id") not in (None, "")
    }
    character_by_id = {str(row.get("id")): row for row in character_rows if row.get("id") is not None}
    cleaned_roster: list[dict[str, Any]] = []
    usable_roster: set[str] = set()
    for row in roster_rows:
        character_id = str(row.get("id", ""))
        skins: list[dict[str, Any]] = []
        for skin in row.get("skins", []) if isinstance(row.get("skins", []), list) else []:
            if not isinstance(skin, dict):
                continue
            variants = skin.get("variants")
            if not isinstance(variants, dict):
                continue
            kept = {
                variant_name: variant
                for variant_name, variant in variants.items()
                if isinstance(variant, dict)
                and isinstance(variant.get("key"), str)
                and variant["key"] in keys
            }
            if kept:
                copied_skin = dict(skin)
                copied_skin["variants"] = kept
                skins.append(copied_skin)
        live2d = [
            model for model in row.get("live2d", []) if isinstance(model, dict)
            and isinstance(model.get("path"), str) and exists(model["path"])
        ] if isinstance(row.get("live2d", []), list) else []
        voice = row.get("voice")
        if not isinstance(voice, dict) or not isinstance(voice.get("path"), str) or not exists(voice["path"]):
            voice = None
        copied = dict(row)
        copied["skins"] = skins
        copied["live2d"] = live2d
        copied["voice"] = voice
        character = character_by_id.get(character_id)
        portrait_exists = (
            isinstance(character, dict)
            and isinstance(character.get("portrait_key"), str)
            and character["portrait_key"] in keys
        )
        if skins or live2d or voice or portrait_exists or character_id in stories_by_character:
            cleaned_roster.append(copied)
            usable_roster.add(character_id)
    catalog["roster"] = cleaned_roster
    catalog["characters"] = [
        row for row in character_rows
        if (
            isinstance(row.get("portrait_key"), str)
            and row["portrait_key"] in keys
        )
        or str(row.get("id", "")) in usable_roster
        or str(row.get("id", "")) in stories_by_character
    ]
    ui = package_catalog.get("ui")
    catalog["ui"] = ui if isinstance(ui, str) and exists(ui) else None
    live2d_by_id: dict[Any, Any] = {}
    for mappings in (package_catalog.get("live2d"), local_catalog.get("live2d")):
        if not isinstance(mappings, dict):
            continue
        for model_id, path in mappings.items():
            live2d_by_id.setdefault(model_id, path)
    catalog["live2d"] = {
        model_id: path for model_id, path in live2d_by_id.items()
        if isinstance(path, str) and exists(path)
    }
    return catalog


def load(
    reader: PackageReader, index: GenerationIndex, catalog: dict[str, Any] | None
) -> dict[str, Any]:
    """校验 DOTABYSS 目录的必需字段，并原样交给后续步骤。"""
    if not isinstance(catalog, dict):
        raise PackageError("资源包缺少 derived/catalog.json")
    validate_catalog_identity(catalog, index)
    for field in ("characters", "stories", "roster"):
        if not isinstance(catalog.get(field, []), list):
            raise PackageError(f"资源包 catalog.{field} 必须是数组")
    return {"catalog": catalog}


def scan(
    reader: PackageReader, index: GenerationIndex, docs: dict[str, Any]
) -> dict[str, Any]:
    """返回角色、剧情分组与界面素材概要。"""
    return _scan_dotabyss(reader, index, docs["catalog"])


def select(
    reader: PackageReader,
    index: GenerationIndex,
    docs: dict[str, Any],
    selection: list[tuple[str, list[str]]],
    story_groups: list[str],
    ui: bool,
) -> tuple[list[IndexEntry], dict[str, bytes], list[str], list[str]]:
    """按角色、剧情分组与界面素材展开索引条目。"""
    entries, derived_sources, _selected, missing_optional = _select_and_expand(
        reader, index, docs["catalog"], selection, story_groups, ui
    )
    return entries, derived_sources, missing_optional, []


def derived(
    final_index: GenerationIndex,
    docs: dict[str, Any],
    local_index: GenerationIndex | None,
    local_docs: dict[str, Any] | None,
    selection: list[tuple[str, list[str]]],
    staged_paths: set[str],
    library_root: Path,
    generation: str,
    source: SourceRef,
) -> dict[str, bytes]:
    """按最终索引重建裁剪后的 catalog，并把复用的本地派生文档带回新代际。

    目录合并会保留本地旧剧情、立绘、语音与界面文档；它们的身份仍停在本地
    上一代。观看层按 ``source`` 比较派生文档与索引，来源不一致会直接中止
    播放（例如「演出特效来源与代际索引不一致」）。这里把本地派生 JSON 一并
    交回导入事务，由主程序统一改写成新代际身份，与目录、索引保持一致。
    """
    catalog = _catalog_after_import(
        docs["catalog"],
        local_docs,
        final_index.entries,
        staged_paths,
        library_root,
        GAME,
        generation,
        source,
    )
    result = {"derived/catalog.json": indented_json_bytes(catalog)}
    local_derived = Path(library_root) / GAME / "derived"
    if local_derived.is_dir():
        for path in sorted(local_derived.rglob("*.json")):
            relative = path.relative_to(Path(library_root) / GAME).as_posix()
            if relative == "derived/catalog.json":
                continue
            result[relative] = path.read_bytes()
    return result
