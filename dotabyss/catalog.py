"""DOTABYSS 使用的 Unity Addressables v2 二进制目录读取器。"""

from __future__ import annotations

import re
import struct
from dataclasses import dataclass, field


MAGIC = 0x0DE38942
VERSION = 2
NIL = 0xFFFFFFFF
CHAIN_FLAG = 0x40000000
UTF16_FLAG = 0x80000000
OFFSET_MASK = 0x3FFFFFFF
GROUP_SEPARATOR = "_assets_assets_project_lazyassets_"
MAX_ARRAY_ITEMS = 500_000
MAX_STRING_BYTES = 1_048_576
MAX_STRING_CHAIN = 256
MAX_LOCATIONS = 500_000
CACHE_BUNDLE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+_[0-9a-f]{32}\.bundle$")
REMOTE_LOAD_PATH_PREFIX = "{Absf.Asset.AddressableAssets.AddressablesProfileDefine.RemoteLoadPath}"


@dataclass(frozen=True)
class BundleRecord:
    """Addressables bundle 元数据及其缓存目录身份。"""

    name: str
    md5_hex: str
    cdn_id: str

    @property
    def group(self) -> str:
        """返回 bundle 名中的资源组前缀。"""
        index = self.name.find(GROUP_SEPARATOR)
        return self.name[:index] if index >= 0 else ""

    @property
    def asset_hint(self) -> str:
        """返回 bundle 名中 lazyassets 后的路径提示。"""
        index = self.name.find(GROUP_SEPARATOR)
        if index < 0:
            return self.name
        suffix = self.name.rsplit("_", 1)[-1]
        hint = self.name[index + len(GROUP_SEPARATOR):]
        if suffix and hint.endswith("_" + suffix):
            hint = hint[:-(len(suffix) + 1)]
        return hint


@dataclass(frozen=True)
class Location:
    """Addressables location 记录。"""

    id: int
    address: str | None
    internal_id: str | None
    provider: str | None
    resource_type: str | None
    dependencies: tuple[int, ...]
    internal_id_pointer: int


@dataclass
class Catalog:
    """解析后的 catalog 索引。"""

    version: int
    locations: dict[int, Location]
    key_locations: dict[str, list[int]]
    bundle_records: dict[str, BundleRecord]
    key_conflicts: set[str] = field(default_factory=set)


class _Reader:
    """对单份 catalog 字节执行有界读取。"""

    def __init__(self, raw: bytes) -> None:
        """保存 catalog 字节并校验基本输入类型。"""
        if not isinstance(raw, bytes):
            raise TypeError("Addressables catalog 必须是 bytes")
        if not raw:
            raise ValueError("Addressables catalog 为空")
        self.raw = raw
        self.size = len(raw)

    def check(self, offset: int, length: int, label: str) -> None:
        """确认给定区间完全落在 catalog 字节范围内。"""
        if offset < 0 or length < 0 or offset > self.size or length > self.size - offset:
            raise ValueError(f"Addressables catalog {label} 偏移越界: {offset}+{length}")

    def u16(self, offset: int, label: str) -> int:
        """读取小端 16 位无符号整数。"""
        self.check(offset, 2, label)
        return struct.unpack_from("<H", self.raw, offset)[0]

    def u32(self, offset: int, label: str) -> int:
        """读取小端 32 位无符号整数。"""
        self.check(offset, 4, label)
        return struct.unpack_from("<I", self.raw, offset)[0]

    def array(self, payload_offset: int, width: int, label: str) -> list[tuple[int, ...]]:
        """读取长度前缀数组并按定宽记录返回整数元组。"""
        if payload_offset == NIL:
            return []
        if width <= 0 or payload_offset < 4:
            raise ValueError(f"Addressables catalog {label} 数组偏移无效")
        byte_length = self.u32(payload_offset - 4, f"{label} 长度")
        if byte_length % width:
            raise ValueError(f"Addressables catalog {label} 数组长度无效")
        count = byte_length // width
        if count > MAX_ARRAY_ITEMS:
            raise ValueError(f"Addressables catalog {label} 数组过大")
        self.check(payload_offset, byte_length, f"{label} 数组")
        if width == 4:
            return [(self.u32(payload_offset + index * 4, label),) for index in range(count)]
        return [
            tuple(struct.unpack_from("<" + "I" * (width // 4), self.raw, payload_offset + index * width))
            for index in range(count)
        ]

    def auto_string(self, string_id: int) -> str | None:
        """解析带长度前缀的普通字符串。"""
        if string_id == NIL:
            return None
        if string_id & CHAIN_FLAG:
            raise ValueError("Addressables catalog 字符串链节点不能作为普通字符串")
        offset = string_id & OFFSET_MASK
        if offset < 4:
            raise ValueError("Addressables catalog 字符串偏移无效")
        length = self.u32(offset - 4, "字符串长度")
        if length > MAX_STRING_BYTES:
            raise ValueError("Addressables catalog 字符串过长")
        self.check(offset, length, "字符串")
        encoding = "utf-16-le" if string_id & UTF16_FLAG else "latin-1"
        try:
            return self.raw[offset:offset + length].decode(encoding)
        except UnicodeDecodeError as exc:
            raise ValueError("Addressables catalog 字符串编码无效") from exc

    def string(self, string_id: int, separator: str = "") -> str | None:
        """解析普通字符串或反向链接的分段字符串。"""
        if string_id == NIL:
            return None
        if not string_id & CHAIN_FLAG:
            return self.auto_string(string_id)
        if not separator:
            raise ValueError("Addressables catalog 字符串链缺少分隔符")
        parts: list[str] = []
        seen: set[int] = set()
        next_id = string_id
        while next_id != NIL:
            offset = next_id & OFFSET_MASK
            if offset in seen:
                raise ValueError("Addressables catalog 字符串链存在循环")
            if len(seen) >= MAX_STRING_CHAIN:
                raise ValueError("Addressables catalog 字符串链过长")
            self.check(offset, 8, "字符串链")
            seen.add(offset)
            parts.append(self.auto_string(self.u32(offset, "字符串链子项")) or "")
            next_id = self.u32(offset + 4, "字符串链后继")
        return separator.join(reversed(parts))

    def type_name(self, type_pointer: int) -> str | None:
        """从 type 记录解析类型名称。"""
        if type_pointer == NIL:
            return None
        self.check(type_pointer, 8, "类型记录")
        return self.string(self.u32(type_pointer + 4, "类型名称"), ".")

    def object_string(self, object_pointer: int) -> str | None:
        """解析 System.String object 及其分隔符标记。"""
        if object_pointer == NIL:
            return None
        self.check(object_pointer, 8, "字符串对象")
        type_pointer = self.u32(object_pointer, "字符串对象类型")
        if self.type_name(type_pointer) != "System.String":
            return None
        value_pointer = self.u32(object_pointer + 4, "字符串对象值")
        self.check(value_pointer, 6, "字符串对象值")
        separator_code = self.u16(value_pointer + 4, "字符串对象分隔符")
        separator = chr(separator_code) if separator_code else ""
        return self.string(self.u32(value_pointer, "字符串对象内容"), separator)

    def location(self, location_pointer: int) -> Location:
        """读取固定 28 字节 location 记录。"""
        self.check(location_pointer, 28, "location")
        fields = struct.unpack_from("<7I", self.raw, location_pointer)
        address_id, internal_id_id, provider_id, dependencies_id, _primary_key, _data, type_id = fields
        dependencies = tuple(value[0] for value in self.array(dependencies_id, 4, "location dependency"))
        return Location(
            id=location_pointer,
            address=self.string(address_id, "/"),
            internal_id=self.string(internal_id_id, "/"),
            provider=self.string(provider_id, "."),
            resource_type=self.type_name(type_id),
            dependencies=dependencies,
            internal_id_pointer=internal_id_id,
        )

    def bundle_record(self, location: Location) -> BundleRecord | None:
        """解析可缓存 bundle 的末段名称及其紧邻的缓存元数据。"""
        internal_id = location.internal_id
        if not internal_id or not internal_id.endswith(".bundle"):
            return None

        remote_prefix = REMOTE_LOAD_PATH_PREFIX
        remote_separators = (remote_prefix + "/", remote_prefix + "\\")
        remote_profile_path = internal_id.startswith(remote_separators)
        leaf_name = internal_id
        leaf_pointer = location.internal_id_pointer
        if remote_profile_path:
            leaf_name = internal_id.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
            if not CACHE_BUNDLE_NAME_RE.fullmatch(leaf_name):
                return None
            # Addressables stores a slash-delimited profile path as a reverse
            # chain. Its head points at the final path segment, where the
            # game's cache metadata follows the bundle string.
            if leaf_pointer == NIL or not leaf_pointer & CHAIN_FLAG:
                return None
            chain_offset = leaf_pointer & OFFSET_MASK
            self.check(chain_offset, 8, "RemoteLoadPath 字符串链")
            leaf_pointer = self.u32(chain_offset, "RemoteLoadPath bundle 子项")
            if leaf_pointer == NIL or leaf_pointer & CHAIN_FLAG:
                return None
            if self.auto_string(leaf_pointer) != leaf_name:
                raise ValueError(f"Addressables RemoteLoadPath bundle 末段不一致: {internal_id!r}")
        elif "/" in internal_id or "\\" in internal_id or not CACHE_BUNDLE_NAME_RE.fullmatch(leaf_name):
            # Local profile paths and arbitrary path-based IDs are not cache
            # identities. Keep them in the dependency graph as unresolved.
            return None

        if leaf_pointer == NIL or leaf_pointer & CHAIN_FLAG:
            raise ValueError(f"Addressables bundle 字符串记录无效: {internal_id!r}")
        name_offset = leaf_pointer & OFFSET_MASK
        name_bytes = leaf_name.encode("ascii")
        metadata_offset = name_offset + len(name_bytes) + 8
        self.check(metadata_offset, 52, f"bundle 元数据 {leaf_name!r}")
        md5_hex = self.raw[metadata_offset:metadata_offset + 16].hex()
        separator = self.raw[metadata_offset + 16:metadata_offset + 20]
        cdn_raw = self.raw[metadata_offset + 20:metadata_offset + 52]
        if separator != b" \x00\x00\x00" or not re.fullmatch(rb"[0-9a-f]{32}", cdn_raw):
            if remote_profile_path:
                return None
            raise ValueError(f"Addressables bundle 元数据损坏: {leaf_name!r}")
        expected_md5 = leaf_name.rsplit("_", 1)[-1][:-len(".bundle")]
        if not re.fullmatch(r"[0-9a-f]{32}", expected_md5) or md5_hex != expected_md5:
            if remote_profile_path:
                return None
            raise ValueError(f"Addressables bundle 名称与 MD5 不一致: {leaf_name!r}")
        return BundleRecord(name=leaf_name, md5_hex=md5_hex, cdn_id=cdn_raw.decode("ascii"))


def parse_catalog(raw: bytes) -> Catalog:
    """解析 Addressables v2 catalog，保留 location、键冲突和 bundle 身份。"""
    reader = _Reader(raw)
    reader.check(0, 12, "header")
    magic = reader.u32(0, "magic")
    version = reader.u32(4, "version")
    if magic != MAGIC:
        raise ValueError("Addressables catalog magic 无效")
    if version != VERSION:
        raise ValueError(f"不支持的 Addressables catalog 版本: {version}")

    root_pointer = reader.u32(8, "root array")
    key_locations: dict[str, list[int]] = {}
    declared_locations: dict[str, frozenset[int]] = {}
    conflicts: set[str] = set()
    pending: list[int] = []
    for key_object, locations_pointer in reader.array(root_pointer, 8, "root"):
        key = reader.object_string(key_object)
        location_ids = [value[0] for value in reader.array(locations_pointer, 4, "key locations")]
        if key is None:
            continue
        current_declaration = frozenset(location_ids)
        previous_declaration = declared_locations.get(key)
        if previous_declaration is not None and previous_declaration != current_declaration:
            conflicts.add(key)
        else:
            declared_locations.setdefault(key, current_declaration)
        existing = key_locations.setdefault(key, [])
        for location_id in location_ids:
            if location_id not in existing:
                existing.append(location_id)
                pending.append(location_id)
    locations: dict[int, Location] = {}
    bundle_records: dict[str, BundleRecord] = {}
    cursor = 0
    while cursor < len(pending):
        location_id = pending[cursor]
        cursor += 1
        if location_id == NIL or location_id in locations:
            continue
        if len(locations) >= MAX_LOCATIONS:
            raise ValueError("Addressables catalog location 数量过大")
        location = reader.location(location_id)
        locations[location_id] = location
        pending.extend(dep for dep in location.dependencies if dep != NIL)
        if location.internal_id and location.internal_id.endswith(".bundle"):
            record = reader.bundle_record(location)
            if record is not None:
                record_key = location.internal_id
                for key in {record_key, record.name}:
                    previous = bundle_records.get(key)
                    if previous is not None and previous != record:
                        raise ValueError(f"Addressables bundle 记录冲突: {key!r}")
                    bundle_records[key] = record

    return Catalog(
        version=version,
        locations=locations,
        key_locations=key_locations,
        bundle_records=bundle_records,
        key_conflicts=conflicts,
    )
