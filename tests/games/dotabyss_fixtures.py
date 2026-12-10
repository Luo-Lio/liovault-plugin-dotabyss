"""DOTABYSS 合成二进制、msgpack 与 UnityFS 测试夹具。"""

from __future__ import annotations

import hashlib
import struct
from pathlib import Path
from typing import Any

import msgpack


NIL = 0xFFFFFFFF
CHAIN_FLAG = 0x40000000
UTF16_FLAG = 0x80000000
MAGIC = 0x0DE38942
PORTRAIT_KEY = (
    "Assets/Project/LazyAssets/CharaStand/Novel/Prefabs/G/"
    "CharaStand100100100G.prefab"
)
BACKGROUND_KEY = "Assets/Project/LazyAssets/BG/Novel/bg_001.png"
STORY_KEY = "men_10010010001"


class BinaryCatalogBuilder:
    """按 Addressables v2 的表指针布局组装小型合成 catalog。"""

    def __init__(self) -> None:
        """初始化带 12 字节 header 占位的缓冲区。"""
        self.data = bytearray(12)
        self.locations: dict[str, int] = {}
        self.location_patches: dict[str, tuple[int, int, int]] = {}
        self.location_dependencies: dict[str, list[str | int]] = {}
        self.chain_nodes: list[int] = []
        self.type_ids: dict[str, int] = {}
        self.string_type = self.add_type("System.String")

    def add_auto_string(self, text: str, encoding: str = "latin-1") -> int:
        """写入带 32 位长度前缀的字符串并返回编码后的字符串 id。"""
        payload = text.encode(encoding)
        payload_offset = len(self.data) + 4
        self.data.extend(struct.pack("<I", len(payload)))
        self.data.extend(payload)
        flag = UTF16_FLAG if encoding == "utf-16-le" else 0
        return payload_offset | flag

    def add_string(self, text: str, separator: str = "/") -> int:
        """按 catalog 字符串标记写入普通字符串或分段字符串链。"""
        if separator and separator in text:
            current = NIL
            for part in text.split(separator):
                child = self.add_auto_string(part)
                offset = len(self.data)
                self.data.extend(struct.pack("<II", child, current))
                self.chain_nodes.append(offset)
                current = CHAIN_FLAG | offset
            return current
        return self.add_auto_string(text)

    def add_type(self, type_name: str) -> int:
        """添加由点号分隔的类型名记录。"""
        if type_name in self.type_ids:
            return self.type_ids[type_name]
        name_id = self.add_string(type_name, ".")
        offset = len(self.data)
        self.data.extend(struct.pack("<II", 0, name_id))
        self.type_ids[type_name] = offset
        return offset

    def add_object_string(self, value: str) -> int:
        """添加 System.String 对象并返回对象记录偏移。"""
        value_id = self.add_string(value, "/")
        value_offset = len(self.data)
        self.data.extend(struct.pack("<IH", value_id, ord("/") if "/" in value else 0))
        object_offset = len(self.data)
        self.data.extend(struct.pack("<II", self.string_type, value_offset))
        return object_offset

    def add_bundle_record(self, name: str, cdn_id: str) -> int:
        """写入合成 bundle 字符串及其 md5、分隔符和 CDN 目录元数据。"""
        suffix = name.rsplit("_", 1)[-1]
        md5_hex = suffix[: -len(".bundle")] if suffix.endswith(".bundle") else ""
        try:
            md5_bytes = bytes.fromhex(md5_hex)
        except ValueError:
            md5_bytes = b""
        if len(md5_bytes) != 16 or len(cdn_id) != 32:
            raise ValueError("合成 bundle 记录需要 32 位 MD5 与 CDN id")
        payload = name.encode("ascii")
        payload_offset = len(self.data) + 4
        self.data.extend(struct.pack("<I", len(payload)))
        self.data.extend(payload)
        self.data.extend(b"\x00" * 8)
        self.data.extend(md5_bytes)
        self.data.extend(b" \x00\x00\x00")
        self.data.extend(cdn_id.encode("ascii"))
        return payload_offset

    def add_array(self, values: list[int], width: int = 4) -> int:
        """写入 32 位整数数组或 8 字节结构数组并返回数据偏移。"""
        if width == 4:
            payload = b"".join(struct.pack("<I", value) for value in values)
        elif width == 8:
            payload = b"".join(struct.pack("<II", *value) for value in values)  # type: ignore[arg-type]
        else:
            raise ValueError("测试夹具仅支持 4 或 8 字节数组")
        offset = len(self.data) + 4
        self.data.extend(struct.pack("<I", len(payload)))
        self.data.extend(payload)
        return offset

    def add_location(
        self,
        name: str,
        address: str,
        internal_id: str,
        provider: str,
        resource_type: str,
        internal_id_value: int | None = None,
    ) -> int:
        """预留一个 location 记录，依赖数组在所有位置建立后回填。"""
        address_id = self.add_string(address, "/")
        internal_id_id = (
            internal_id_value if internal_id_value is not None else self.add_string(internal_id, "/")
        )
        provider_id = self.add_string(provider, ".")
        type_id = self.add_type(resource_type)
        offset = len(self.data)
        self.data.extend(b"\x00" * 28)
        self.locations[name] = offset
        self.location_patches[name] = (address_id, internal_id_id, provider_id, type_id)
        self.location_dependencies[name] = []
        return offset

    def set_dependencies(self, name: str, dependencies: list[str | int]) -> None:
        """记录 location 依赖，支持用 NIL 表示损坏的缺失引用。"""
        self.location_dependencies[name] = list(dependencies)

    def finish(self, key_pairs: list[tuple[str, list[str]]]) -> tuple[bytes, dict[str, Any]]:
        """回填位置与根索引，返回原始字节及供损坏用例定位的偏移表。"""
        dependency_offsets: dict[str, int] = {}
        for name, dependencies in self.location_dependencies.items():
            values = [
                self.locations[value] if isinstance(value, str) else value
                for value in dependencies
            ]
            dependency_offsets[name] = self.add_array(values)

        type_offsets: dict[str, int] = {}
        for name, (address_id, internal_id_id, provider_id, type_id) in self.location_patches.items():
            offset = self.locations[name]
            struct.pack_into(
                "<7I", self.data, offset,
                address_id, internal_id_id, provider_id,
                dependency_offsets[name], 0, 0, type_id,
            )
            type_offsets[name] = type_id

        pairs: list[tuple[int, int]] = []
        for key, location_names in key_pairs:
            key_object = self.add_object_string(key)
            location_array = self.add_array([self.locations[name] for name in location_names])
            pairs.append((key_object, location_array))
        root_offset = self.add_array(pairs, width=8)
        struct.pack_into("<III", self.data, 0, MAGIC, 2, root_offset)
        layout = {
            "root_offset": root_offset,
            "locations": dict(self.locations),
            "dependency_offsets": dependency_offsets,
            "chain_nodes": list(self.chain_nodes),
            "type_offsets": type_offsets,
        }
        return bytes(self.data), layout


def bundle_name(group: str, hint: str, md5_hex: str) -> str:
    """生成包含分组、资源路径提示和内容 MD5 的合成包名。"""
    return f"{group}_assets_assets_project_lazyassets_{hint}_{md5_hex}.bundle"


def build_catalog(
    bundle_names: list[str] | None = None,
    bundle_dependencies: list[list[str | int]] | None = None,
    asset_dependencies: list[str | int] | None = None,
    asset_key: str = PORTRAIT_KEY,
    duplicate_key_locations: list[str] | None = None,
) -> tuple[bytes, dict[str, Any], list[str]]:
    """构造一条资源 location 及指定依赖图的 Addressables v2 字节。"""
    md5_hex = hashlib.md5(b"synthetic-bundle").hexdigest()
    names = bundle_names or [bundle_name("r18-only-charastand", "charastand100100100g.prefab", md5_hex)]
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    builder.add_location("asset", asset_key, asset_key, asset_provider, "UnityEngine.GameObject")
    cdn_ids: list[str] = []
    for index, name in enumerate(names):
        cdn_id = f"{index + 1:032x}"
        cdn_ids.append(cdn_id)
        record_string = builder.add_bundle_record(name, cdn_id)
        builder.add_location(
            f"bundle-{index}", name, name, bundle_provider,
            "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
            internal_id_value=record_string,
        )
    builder.set_dependencies("asset", asset_dependencies if asset_dependencies is not None else ["bundle-0"])
    deps = bundle_dependencies or [[] for _ in names]
    for index, targets in enumerate(deps):
        builder.set_dependencies(f"bundle-{index}", targets)
    key_pairs = [(asset_key, ["asset"])]
    if duplicate_key_locations:
        key_pairs.append((asset_key, duplicate_key_locations))
    raw, layout = builder.finish(key_pairs)
    layout["cdn_ids"] = cdn_ids
    return raw, layout, names


def master_tables(story_key: str = STORY_KEY, include_story: bool = True) -> dict[str, list]:
    """构造仅含已验证列形状的合成主数据表。"""
    tables: dict[str, list] = {
        "m_characters": [[1, "Alice"]],
        "m_character_skins": [[10, 1, "", "", "Default", "", "", "", "", "", "", "100100100G", "bg_001"]],
        "m_novel_mains": [],
        "m_novel_others": [],
        "m_novel_prologues": [],
        "m_novel_homes": [],
        "m_novel_characters": [],
        "m_novel_side_stories": [],
        "m_novel_events": [],
        "m_novel_character_skins": [],
    }
    if include_story:
        tables["m_novel_homes"] = [[1, story_key, "Daily story", "", 1]]
    return tables


def pack_master_data(tables: dict[str, list] | None = None) -> bytes:
    """使用 MessagePack 生成合成 DownloadCache 主数据字节。"""
    return msgpack.packb(master_tables() if tables is None else tables, use_bin_type=True)


def unityfs_bytes(payload: bytes = b"synthetic") -> bytes:
    """生成含 UnityFS magic、版本、字符串和声明长度的合成缓存包。"""
    prefix = b"UnityFS\x00" + struct.pack(">I", 6) + b"5.x\x00" + b"synthetic\x00"
    raw = prefix + struct.pack(">q", len(prefix) + 8 + len(payload)) + payload
    return raw


def write_snapshot_files(
    root: Path,
    catalog_raw: bytes | None = None,
    master_raw: bytes | None = None,
    catalog_name: str = "catalog_123.bin",
) -> tuple[Path, Path, Path]:
    """在临时目录写入 catalog、msgpack 和空缓存根目录。"""
    catalog_dir = root / "catalog"
    download_dir = root / "DownloadCache"
    bundle_dir = root / "Caches"
    catalog_dir.mkdir(parents=True, exist_ok=True)
    download_dir.mkdir(parents=True, exist_ok=True)
    bundle_dir.mkdir(parents=True, exist_ok=True)
    if catalog_raw is None:
        catalog_raw = build_catalog()[0]
    if master_raw is None:
        master_raw = pack_master_data()
    (catalog_dir / catalog_name).write_bytes(catalog_raw)
    (download_dir / "master.dat").write_bytes(master_raw)
    return catalog_dir, download_dir, bundle_dir
