"""DOTABYSS 单图资源导出。

背景、图标、剧情缩略图在 catalog 里是图片键，但部分 bundle 内的对象名与资源名
不一致（共享图集、打包改名）。参考实现在同名对象缺失时退化为「包内唯一的
Sprite / Texture2D」，本模块沿用同一顺序：

1. 与资源主干同名的 Sprite；
2. 包内唯一的 Sprite（图集裁切后的整图）；
3. 与资源主干同名的 Texture2D；
4. 包内唯一的 Texture2D。

命中多个候选且名字都对不上时不猜，记入失败。
"""

from __future__ import annotations

import io

#: 与 :data:`collector.unity.PNG_MAGIC` 相同的 PNG 文件头。
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def export_images(
    raw: bytes, entries: list[dict], *, loader=None
) -> tuple[list[tuple[str, str, str, bytes]], list[str]]:
    """导出单图条目，返回 ``(文件, 失败)`` 两份清单。

    Args:
        raw: bundle 原始字节。
        entries: 该包的图片条目，每项至少含 ``key`` 与 ``role``。
        loader: 可注入的包加载器，签名 ``loader(raw) -> 对象可迭代``；默认用 UnityPy。

    Returns:
        tuple: 文件列表（元素为 ``(key, role, 落盘名, PNG 字节)``）与失败原因列表。
    """
    if not entries:
        return [], []
    try:
        objects = list(loader(raw) if loader is not None else _objects(raw))
    except Exception as exc:  # noqa: BLE001 - 整包解析失败要对每个条目报原因
        return [], [f"{entry['key']}: 读取失败:{exc!r}" for entry in entries]

    textures: dict[str, object] = {}
    sprites: dict[str, object] = {}
    for obj in objects:
        try:
            if obj.type.name == "Texture2D":
                data = obj.read()
                textures.setdefault(str(data.m_Name), obj)
            elif obj.type.name == "Sprite":
                data = obj.read()
                sprites.setdefault(str(data.m_Name), obj)
        except Exception:  # noqa: BLE001 - 读不出的对象不参与候选
            continue

    files: list[tuple[str, str, str, bytes]] = []
    failures: list[str] = []
    for entry in entries:
        key = str(entry.get("key", ""))
        role = str(entry.get("role", "texture"))
        stem = key.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        try:
            data = _pick_image(stem, textures, sprites)
        except Exception as exc:  # noqa: BLE001 - 单个对象读不了不拖垮同包其它条目
            failures.append(f"{key}: 读取失败:{exc!r}")
            continue
        if data is None:
            failures.append(
                f"{key}: 没找到可用图像(纹理 {len(textures)} / 精灵 {len(sprites)})"
            )
            continue
        files.append((key, role, stem + ".png", data))
    return files, failures


def _objects(raw: bytes):
    """用 UnityPy 加载 bundle 对象。

    Args:
        raw: bundle 原始字节。

    Returns:
        UnityPy 环境对象上可迭代的对象集合。
    """
    import UnityPy

    return UnityPy.load(raw).objects


def _pick_image(
    stem: str, textures: dict[str, object], sprites: dict[str, object]
) -> bytes | None:
    """按同名 → 唯一候选的顺序取一张 PNG。

    Args:
        stem: 资源主干名。
        textures: 纹理名到对象。
        sprites: Sprite 名到对象。

    Returns:
        bytes | None: PNG 字节；没有唯一候选时返回 ``None``。
    """
    wanted = stem.casefold()
    sprite = _same_name(wanted, sprites) or _only(sprites)
    if sprite is not None:
        return _png(sprite.read().image)
    texture = _same_name(wanted, textures) or _only(textures)
    if texture is not None:
        return _png(texture.read().image)
    return None


def _same_name(wanted: str, table: dict[str, object]) -> object | None:
    """按键名大小写不敏感地取唯一同名对象。

    Args:
        wanted: 已 casefold 的名字。
        table: 名字到对象。

    Returns:
        object | None: 命中对象；同名多个时返回 ``None``（歧义不猜）。
    """
    matches = [value for name, value in table.items() if name.casefold() == wanted]
    return matches[0] if len(matches) == 1 else None


def _only(table: dict[str, object]) -> object | None:
    """表里只有一个对象时返回它。

    Args:
        table: 名字到对象。

    Returns:
        object | None: 唯一对象；空表或多个都返回 ``None``。
    """
    if len(table) != 1:
        return None
    return next(iter(table.values()))


def _png(image) -> bytes:
    """把 PIL 位图编码成 PNG。

    Args:
        image: PIL 位图。

    Returns:
        bytes: PNG 字节。
    """
    buffer = io.BytesIO()
    image.convert("RGBA").save(buffer, format="PNG")
    data = buffer.getvalue()
    if not data.startswith(PNG_MAGIC):
        raise ValueError("PNG 编码结果缺少文件头")
    return data
