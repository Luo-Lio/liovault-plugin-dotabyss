"""DOTABYSS DownloadCache 主数据的只读解析与剧情元数据提取。"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import msgpack


STORY_KEY_RE = re.compile(r"^(mas|men|hmn|hmr|evs)_([0-9]+)$")

# 剧情 key 前缀 → 目录系列。``m_novel_characters`` 与 ``m_novel_character_skins``
# 两张表同时混放两种前缀：``hmn_`` 是全年龄角色剧情，``hmr_`` 是酒馆剧情。
# 只按表名归类会把酒馆剧情并进角色剧情（本机主数据实测）。
SERIES_BY_PREFIX = {
    "mas": "main",
    "men": "home",
    "hmn": "chara",
    "hmr": "tavern",
    "evs": "side",
}


@dataclass(frozen=True)
class StoryMeta:
    """一条由主数据表提取的剧情目录元数据。"""

    key: str
    title: str
    series: str
    character_id: int | None
    character_name: str
    art_id: str


@dataclass(frozen=True)
class CharacterSkin:
    """一个角色的一套衣装，以及它在主数据里的立绘版本。

    Attributes:
        skin_id: 衣装 id（同一套衣装的 G/X 两行共用一个标签，取首行）。
        art_id: 九位立绘 id（不带 G/X 尾缀）；皮肤与基础衣装各自有一套。
        label: 衣装名称，取 G 版行的文本。
        description: 衣装说明。
        line: 衣装台词。
        order: 主数据里的衣装排序值（1 通常、2 特殊）。
        variants: ``G``/``X`` 到归一化立绘 id 的映射；缺一个版本时只含另一个。
    """

    skin_id: int | None
    art_id: str
    label: str
    description: str
    line: str
    order: int
    variants: dict[str, str]


class MasterData:
    """提供角色名称、立绘关联和剧情目录记录的主数据视图。"""

    def __init__(self, tables: dict[str, list[list[Any]]]) -> None:
        """验证主数据表形状并构建只读查询索引。"""
        if not isinstance(tables, dict):
            raise ValueError("DOTABYSS master data 根节点必须是表对象")
        for name, rows in tables.items():
            if not isinstance(name, str) or not isinstance(rows, list):
                raise ValueError("DOTABYSS master data 表名或表内容类型无效")
            if any(not isinstance(row, list) for row in rows):
                raise ValueError(f"DOTABYSS master data 表行格式无效: {name}")

        self.tables = tables
        self.character_names: dict[int, str] = {}
        for row in tables.get("m_characters", []):
            if len(row) < 2:
                raise ValueError("m_characters 行缺少角色 id 或名称")
            character_id = _as_int(row[0])
            if character_id is None:
                raise ValueError("m_characters 角色 id 无效")
            self.character_names[character_id] = str(row[1])

        self.skin_character: dict[int, int] = {}
        self.art_character: dict[str, int] = {}
        self.art_id_by_character: dict[int, str] = {}
        # 角色 id → 衣装列表。同一 art_id 的 G/X 两行合成一套衣装；不同 art_id
        # 是不同皮肤。顺序按 art_id 升序，基础衣装（末三位 000）在前。
        skin_groups: dict[tuple[int, str], dict[str, Any]] = {}
        for row in tables.get("m_character_skins", []):
            if len(row) <= 12:
                raise ValueError("m_character_skins 行缺少立绘或背景字段")
            skin_id = _as_int(row[0])
            character_id = _as_int(row[1])
            if skin_id is None or character_id is None:
                raise ValueError("m_character_skins 皮肤 id 或角色 id 无效")
            self.skin_character.setdefault(skin_id, character_id)
            art_key = normalize_art_id(str(row[11]))
            art_id = _art_prefix(art_key)
            if not art_id:
                continue
            self.art_character.setdefault(art_id, character_id)
            self.art_id_by_character.setdefault(character_id, art_key)
            group = skin_groups.setdefault(
                (character_id, art_id),
                {
                    "skin_id": skin_id,
                    "label": "",
                    "description": "",
                    "line": "",
                    "order": 1,
                    "variants": {},
                },
            )
            variant = art_key[-1] if art_key and art_key[-1].isalpha() else ""
            if variant and variant not in group["variants"]:
                group["variants"][variant] = art_key
            # 衣装名、说明与台词取 G 版行；没有 G 版时退回首个版本。
            if variant == "G" or not group["label"]:
                group["label"] = str(row[4] or "").strip() if len(row) > 4 else ""
                group["description"] = str(row[5] or "").strip() if len(row) > 5 else ""
                group["line"] = str(row[6] or "").strip() if len(row) > 6 else ""
                group["order"] = _as_int(row[3]) or 1
        self.character_skins: dict[int, tuple[CharacterSkin, ...]] = {}
        for (character_id, art_id), group in sorted(skin_groups.items()):
            self.character_skins.setdefault(character_id, ())
            self.character_skins[character_id] = (
                *self.character_skins[character_id],
                CharacterSkin(
                    skin_id=group["skin_id"],
                    art_id=art_id,
                    label=group["label"],
                    description=group["description"],
                    line=group["line"],
                    order=int(group["order"]),
                    variants=dict(group["variants"]),
                ),
            )

        self._stories = self._read_stories()
        self._by_key = {story.key: story for story in self._stories}

    @classmethod
    def from_bytes(cls, raw: bytes) -> "MasterData":
        """解析一份 MessagePack 主数据并构造索引。"""
        if not isinstance(raw, bytes) or not raw:
            raise ValueError("DOTABYSS master data 不能为空")
        try:
            tables = msgpack.unpackb(raw, raw=False, strict_map_key=False)
        except (msgpack.UnpackException, ValueError, TypeError) as exc:
            raise ValueError("DOTABYSS master data MessagePack 损坏") from exc
        return cls(tables)

    def character_name(self, character_id: int | None) -> str:
        """返回角色名称，未知 id 返回空字符串。"""
        if character_id is None:
            return ""
        return self.character_names.get(character_id, "")

    def character_for_art(self, art_id: str) -> int | None:
        """按立绘 id 前九位解析角色 id。"""
        return self.art_character.get(_art_prefix(normalize_art_id(art_id)))

    def art_for_character(self, character_id: int) -> str:
        """返回角色的第一条已知立绘 id。"""
        return self.art_id_by_character.get(character_id, "")

    def skins_for(self, character_id: int) -> tuple[CharacterSkin, ...]:
        """返回一个角色的全部衣装；未知角色返回空元组。"""
        return self.character_skins.get(character_id, ())

    def character_ids(self) -> list[int]:
        """返回主数据里登记的全部角色 id，按 id 排序。"""
        return sorted(self.character_names)

    def stories(self) -> list[StoryMeta]:
        """返回按剧情 key 排序的元数据副本。"""
        return list(self._stories)

    def story_for_key(self, key: str) -> StoryMeta | None:
        """按精确 key 或续篇 key 返回主数据元数据。

        主数据只登记每组剧情的第一话（``hmr_10010100011``），后续话数
        （``...012``/``...013``）在 catalog 里是独立脚本 bundle。续篇沿用主表
        条目的标题、系列与角色，只替换 key。
        """
        exact = self._by_key.get(key)
        if exact is not None:
            return exact
        return self._by_key.get(continuation_parent(key))

    def _read_stories(self) -> list[StoryMeta]:
        """从已核实的剧情表列生成唯一目录记录。

        系列归属：``series`` 非空时按表固定，为空时改按 key 前缀查
        :data:`SERIES_BY_PREFIX`。``m_novel_characters`` 与
        ``m_novel_character_skins`` 都属于后者——前者混放 ``hmn_``/``hmr_``，
        后者是同一批剧情的衣装变体，用于补齐主表未收录的条目。

        ``supplement`` 表只补缺：主表已收录的 key 保持主表记录，避免同一剧情
        因两张表标题不同而触发冲突。
        """
        records: dict[str, StoryMeta] = {}
        table_specs = (
            ("m_novel_mains", 3, 4, "main", None, False),
            ("m_novel_others", 3, 4, "main", None, False),
            ("m_novel_prologues", 2, 3, "main", None, False),
            ("m_novel_homes", 1, 2, "home", None, False),
            ("m_novel_characters", 1, 3, None, 5, False),
            ("m_novel_side_stories", 3, 4, "side", None, False),
            ("m_novel_events", 2, 3, "side", None, False),
            ("m_novel_character_skins", 2, 4, None, None, True),
        )
        for table_name, key_column, title_column, series, character_column, supplement in table_specs:
            for row in self.tables.get(table_name, []):
                if len(row) <= max(key_column, title_column):
                    raise ValueError(f"{table_name} 行缺少剧情 key 或标题")
                key = str(row[key_column] or "")
                if not key:
                    continue
                match = STORY_KEY_RE.fullmatch(key)
                if match is None:
                    continue
                if supplement and key in records:
                    continue
                title = str(row[title_column] or "").strip()
                if not title:
                    raise ValueError(f"DOTABYSS 剧情标题为空: {key}")
                character_id = None
                if character_column is not None and len(row) > character_column:
                    character_id = _as_int(row[character_column])
                if character_id is None:
                    character_id = self.character_for_art(match.group(2)[:9])
                art_id = self.art_for_character(character_id) if character_id is not None else ""
                record = StoryMeta(
                    key=key,
                    title=title,
                    series=series or SERIES_BY_PREFIX[match.group(1)],
                    character_id=character_id,
                    character_name=self.character_name(character_id),
                    art_id=art_id,
                )
                previous = records.get(key)
                if previous is not None and previous != record:
                    raise ValueError(f"DOTABYSS 主数据剧情 key 冲突: {key}")
                records[key] = record
        return [records[key] for key in sorted(records)]


def continuation_parent(key: str) -> str:
    """把续篇脚本 key 归到主表 key（``hmr_10010100012`` → ``hmr_10010100011``）。

    主数据只登记一话一组的第一话，后续话数把末位数字递增；反向查表时把末位
    统一改成 ``1``。非剧情 key 或数字段过短时返回空串。
    """
    match = STORY_KEY_RE.fullmatch(key)
    if match is None:
        return ""
    digits = match.group(2)
    if len(digits) < 2:
        return ""
    return f"{match.group(1)}_{digits[:-1]}1"


def normalize_art_id(value: str) -> str:
    """把带字母尾缀的立绘 id 归一化为大写。"""
    text = value.strip()
    if len(text) >= 2 and text[-1].isalpha():
        return text[:-1] + text[-1].upper()
    return text


def _art_prefix(value: str) -> str:
    """提取立绘 id 的前九位数字。"""
    digits = re.sub(r"\D", "", value)
    return digits[:9] if len(digits) >= 9 else ""


def _as_int(value: Any) -> int | None:
    """把主数据标量转换为整数，拒绝空值和非法文本。"""
    if isinstance(value, bool) or value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None


def load_master_data(
    download_cache_dir: Path,
    explicit: Path | None = None,
    *,
    required: bool = True,
) -> MasterData | None:
    """从本机 DownloadCache 读取最大 .dat 文件或显式文件。

    官方公开清单里没有主数据表（角色名、剧情标题与衣装只在客户端下载的
    MessagePack 里），所以更新路径允许没有本机安装：``required=False`` 时把
    「没有主数据」当作可接受的缺省状态返回 ``None``，由调用方决定退回上一代
    派生目录。

    Args:
        download_cache_dir: DownloadCache 目录。
        explicit: 显式指定的 .dat 文件。
        required: 缺少文件时是否抛错。

    Returns:
        MasterData | None: 解析后的主数据；``required=False`` 且缺失时为 ``None``。

    Raises:
        FileNotFoundError: ``required=True`` 且目录或文件不存在。

    复杂度:
        时间/空间 O(主数据字节数)。
    """
    if explicit is not None:
        path = Path(explicit)
    else:
        root = Path(download_cache_dir)
        candidates = sorted(
            root.glob("*.dat"), key=lambda item: (-item.stat().st_size, item.name)
        )
        if not candidates:
            if not required:
                return None
            raise FileNotFoundError(f"DOTABYSS DownloadCache 中没有 master data: {root}")
        path = candidates[0]
    if not path.is_file():
        if not required:
            return None
        raise FileNotFoundError(f"DOTABYSS master data 不存在: {path}")
    return MasterData.from_bytes(path.read_bytes())
