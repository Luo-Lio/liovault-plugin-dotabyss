"""DOTABYSS Spine skeleton、atlas 与 atlas page 导出。"""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from typing import Any, Sequence


class SpineError(Exception):
    """Spine bundle 缺少必要资源或无法解析。"""


@dataclass(frozen=True)
class SpineExport:
    """一次 Spine 导出的 skeleton、atlas 与页面贴图。"""

    skel: bytes
    atlas: bytes
    images: tuple[tuple[str, bytes], ...]


def export_spine(prefab: bytes, dependencies: Sequence[bytes] = ()) -> SpineExport:
    """从预制体及依赖闭包导出 Spine 4.1 skeleton 与 atlas 页面。"""
    try:
        import UnityPy

        objects = list(UnityPy.load(prefab, *dependencies).objects)
    except Exception as exc:  # noqa: BLE001 - 解析错误统一给出资源上下文
        raise SpineError(f"Spine bundle 解析失败:{exc!r}") from exc

    textures: list[tuple[str, Any]] = []
    atlases: list[tuple[str, bytes]] = []
    skeletons: list[tuple[str, bytes]] = []
    try:
        for obj in objects:
            kind = getattr(getattr(obj, "type", None), "name", "")
            if kind not in {"TextAsset", "Texture2D"}:
                continue
            name = _object_name(obj)
            if kind == "TextAsset":
                asset = obj.read()
                script = getattr(asset, "m_Script", None)
                if script is None:
                    script = getattr(asset, "script", None)
                data = _text_bytes(script)
                if not data:
                    continue
                lowered = name.casefold()
                if lowered.endswith(".atlas"):
                    atlases.append((name, data))
                elif lowered.endswith(".skel"):
                    skeletons.append((name, data))
            elif kind == "Texture2D":
                texture = obj.read()
                image = getattr(texture, "image", None)
                if name and image is not None:
                    textures.append((name, image))
    except Exception as exc:  # noqa: BLE001 - 单个对象读取失败也使闭包不可信
        raise SpineError(f"Spine bundle 对象读取失败:{exc!r}") from exc

    if not atlases:
        raise SpineError("未找到 atlas TextAsset")
    if not skeletons:
        raise SpineError("未找到 skel TextAsset")
    if not textures:
        raise SpineError("未找到 Spine atlas Texture2D")

    atlas = atlases[0][1]
    skel = skeletons[0][1]
    try:
        atlas_text = atlas.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise SpineError(f"atlas TextAsset 不是有效 UTF-8:{exc}") from exc
    pages = _atlas_pages(atlas_text) or ["SpineSD.png"]

    images: list[tuple[str, bytes]] = []
    for page in pages:
        stem = page.rsplit(".", 1)[0].casefold()
        matches = [(name, image) for name, image in textures if name.casefold() == stem]
        if matches:
            # 同一个页面贴图会同时出现在 prefab 包与 AtlasAsset 包，名字相同。
            # 这不是冲突：取像素面积最大的那份，避免把重复登记当成错误。
            image = max(matches, key=lambda pair: pair[1].size[0] * pair[1].size[1])[1]
        elif len(textures) == 1:
            image = textures[0][1]
        else:
            raise SpineError(f"atlas 贴图 {page} 没有对应 Texture2D")
        try:
            buffer = BytesIO()
            image.save(buffer, format="PNG")
            images.append((page, buffer.getvalue()))
        except Exception as exc:  # noqa: BLE001 - 贴图编码错误转成可读导出失败
            raise SpineError(f"atlas 贴图 {page} PNG 编码失败:{exc!r}") from exc

    return SpineExport(skel=skel, atlas=atlas, images=tuple(images))


def _object_name(obj: Any) -> str:
    """读取 UnityPy 对象名，必要时从已解析字段取回。"""
    try:
        name = obj.peek_name()
    except Exception:  # noqa: BLE001 - 回退到对象字段
        name = None
    if name:
        return str(name)
    try:
        return str(obj.read().m_Name or "")
    except Exception:  # noqa: BLE001 - 无名对象由调用方忽略
        return ""


def _text_bytes(value: Any) -> bytes:
    """把 TextAsset 脚本内容归一成原始 UTF-8 字节。"""
    if isinstance(value, bytes):
        return value
    if isinstance(value, bytearray):
        return bytes(value)
    if isinstance(value, list):
        try:
            return bytes(value)
        except (TypeError, ValueError):
            return b""
    if isinstance(value, str):
        return value.encode("utf-8", errors="surrogateescape")
    return b""


def _atlas_pages(text: str) -> list[str]:
    """提取无缩进的 PNG 页名，按首次出现顺序去重。"""
    pages: list[str] = []
    seen: set[str] = set()
    for line in text.splitlines():
        if not line or line != line.lstrip() or not line.casefold().endswith(".png"):
            continue
        folded = line.casefold()
        if folded not in seen:
            seen.add(folded)
            pages.append(line)
    return pages
