"""把 DOTABYSS 立绘预制体合成为 PNG，并导出可切换表情的分层图。

立绘在游戏里是 UI 预制体：``Body`` 是整身图，表情层挂在 ``FaceContent`` 下，
各层靠 RectTransform 定位。通用导出器只按同名 ``Texture2D`` 取图，处理不了这种
预制体，所以这里自己解布局。

两种产物：

- :func:`render_portrait` 把当前激活的表情叠到整身图上，输出一张合成 PNG；
- :func:`export_portrait` 额外把每一层按预制体的绘制矩形裁成独立 PNG，并把图层
  名称、矩形与激活状态写进 PNG 的 ``tEXt`` 块。派生阶段读回这些元数据生成
  ``portraits/<hash>.json``，播放层据此按 ``charaface``/``charapose`` 切换显隐。

布局口径与 ``E:\\agent\\dmm\\dotabyss\\tools\\extract.py`` 一致：

- 节点矩形 ``R = 锚点跨度 × 父矩形 + sizeDelta``；
- 节点中心 ``= 父中心 + (锚点位置 + anchoredPosition + (0.5 - pivot) × R × 缩放) × 父累计缩放``；
- 图层矩形与位置都换算成预制体根单位（舞台设计单位），播放层直接按这些数值摆。

复杂度：解析与布局 O(对象数)，合成为 O(整身图像素)，分层导出为 O(各层像素之和)。
"""

from __future__ import annotations

import io
import json
import re
import struct
from dataclasses import dataclass
from pathlib import Path

#: 整身图所在的游戏对象名（实测）。
BODY_NODE = "Body"
#: 表情层的父对象名（实测）。
FACE_ROOT_NODE = "FaceContent"
#: 表情层允许的最大嵌套深度，防止损坏数据把布局求解拖进无限递归。
MAX_DEPTH = 256
#: PNG 文件头；分层图元数据只认这种容器。
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
#: 分层图元数据写在哪种 PNG 文本块里；值是一段 ASCII JSON。
LAYER_TEXT_KEY = "dotabyss.layer"
#: 元数据版本，读取端按它拒绝未来格式。
LAYER_SCHEMA = 1


class PortraitError(RuntimeError):
    """立绘预制体无法合成时抛出；消息里带具体原因。"""


@dataclass(frozen=True)
class _Node:
    """布局求解需要的最小 RectTransform 字段。"""

    game_object: int
    father: int | None
    children: tuple[int, ...]
    anchored: tuple[float, float]
    size_delta: tuple[float, float]
    pivot: tuple[float, float]
    scale: tuple[float, float]
    anchor_min: tuple[float, float]
    anchor_max: tuple[float, float]


class _Layout:
    """RectTransform 层级求解（带记忆化与深度护栏）。"""

    def __init__(self, nodes: dict[int, _Node]) -> None:
        """保存节点表并初始化缓存。

        Args:
            nodes: ``path_id`` 到节点的映射。
        """
        self.nodes = nodes
        self._rect: dict[int, tuple[float, float]] = {}
        self._world: dict[int, tuple[tuple[float, float], tuple[float, float]]] = {}
        self._rect_visiting: set[int] = set()
        self._world_visiting: set[int] = set()

    def rect_size(self, path_id: int) -> tuple[float, float]:
        """节点自身矩形尺寸（不含自身缩放）。

        Args:
            path_id: 节点 path id。

        Returns:
            tuple[float, float]: 宽高。

        Raises:
            PortraitError: 层级成环或超过 :data:`MAX_DEPTH`。
        """
        if path_id in self._rect:
            return self._rect[path_id]
        if path_id in self._rect_visiting or len(self._rect_visiting) > MAX_DEPTH:
            raise PortraitError("RectTransform 层级成环或过深")
        node = self.nodes[path_id]
        father = node.father
        self._rect_visiting.add(path_id)
        try:
            if father is None or father not in self.nodes:
                value = node.size_delta
            else:
                fw, fh = self.rect_size(father)
                value = (
                    fw * (node.anchor_max[0] - node.anchor_min[0]) + node.size_delta[0],
                    fh * (node.anchor_max[1] - node.anchor_min[1]) + node.size_delta[1],
                )
        finally:
            self._rect_visiting.discard(path_id)
        self._rect[path_id] = value
        return value

    def world(self, path_id: int) -> tuple[tuple[float, float], tuple[float, float]]:
        """节点中心与到根的累计缩放（单位：根局部单位）。

        Args:
            path_id: 节点 path id。

        Returns:
            tuple: ``(中心, 累计缩放)``。

        Raises:
            PortraitError: 层级成环或超过 :data:`MAX_DEPTH`。
        """
        if path_id in self._world:
            return self._world[path_id]
        if path_id in self._world_visiting or len(self._world_visiting) > MAX_DEPTH:
            raise PortraitError("RectTransform 层级成环或过深")
        node = self.nodes[path_id]
        father = node.father
        self._world_visiting.add(path_id)
        try:
            if father is None or father not in self.nodes:
                value = ((0.0, 0.0), node.scale)
            else:
                (fx, fy), (fsx, fsy) = self.world(father)
                fw, fh = self.rect_size(father)
                anchor_x = -fw / 2 + (node.anchor_min[0] + node.anchor_max[0]) / 2 * fw
                anchor_y = -fh / 2 + (node.anchor_min[1] + node.anchor_max[1]) / 2 * fh
                own_w, own_h = self.rect_size(path_id)
                offset_x = (0.5 - node.pivot[0]) * own_w * node.scale[0]
                offset_y = (0.5 - node.pivot[1]) * own_h * node.scale[1]
                value = (
                    (
                        fx + (anchor_x + node.anchored[0] + offset_x) * fsx,
                        fy + (anchor_y + node.anchored[1] + offset_y) * fsy,
                    ),
                    (fsx * node.scale[0], fsy * node.scale[1]),
                )
        finally:
            self._world_visiting.discard(path_id)
        self._world[path_id] = value
        return value

    def is_descendant(self, node_id: int, ancestor_id: int) -> bool:
        """判断节点是否为某祖先的后代（不含自身）。

        Args:
            node_id: 待判断节点。
            ancestor_id: 祖先节点。

        Returns:
            bool: 是后代返回 True；层级损坏时返回 False。
        """
        current = self.nodes.get(node_id)
        for _ in range(MAX_DEPTH):
            if current is None or current.father is None:
                return False
            if current.father == ancestor_id:
                return True
            current = self.nodes.get(current.father)
        return False

    def drawn_rect(self, path_id: int) -> tuple[tuple[float, float], tuple[float, float]]:
        """节点在根坐标系里的绘制矩形。

        Args:
            path_id: 节点 path id。

        Returns:
            tuple: ``(中心, 绘制尺寸)``。
        """
        center, scale = self.world(path_id)
        width, height = self.rect_size(path_id)
        return center, (width * scale[0], height * scale[1])


@dataclass(frozen=True)
class _Image:
    """预制体里的一个图片节点。"""

    name: str
    active: bool
    sprite: object
    rect: int


@dataclass(frozen=True)
class _Scene:
    """解析后的预制体：布局、命名、图片节点与 Sprite 表。"""

    layout: _Layout
    names: dict[int, str]
    sprites: dict[int, object]
    images: tuple[_Image, ...]

    def body(self) -> _Image:
        """取整身图节点。

        Returns:
            _Image: ``Body`` 节点。

        Raises:
            PortraitError: 预制体里没有 ``Body`` 图层。
        """
        body = next((item for item in self.images if item.name == BODY_NODE), None)
        if body is None:
            raise PortraitError("预制体中找不到 Body 图层")
        return body


@dataclass(frozen=True)
class PortraitLayer:
    """一个可独立显隐的立绘图层。

    Attributes:
        order: 叠放顺序，0 是最底层；顺序与 Unity UI 的兄弟节点绘制顺序一致。
        name: 相对预制体根的路径，如 ``StandZoomPos/Pose/Body/FaceContent/Normal``。
        x: 相对角色锚点的横向偏移（预制体根单位，右为正）。
        y: 相对角色锚点的纵向偏移（CSS 口径，下为正）。
        width: 绘制宽度（预制体根单位）。
        height: 绘制高度（预制体根单位）。
        active: 预制体里的初始激活状态。
    """

    order: int
    name: str
    x: float
    y: float
    width: int
    height: int
    active: bool

    def document(self) -> dict:
        """转成写进 PNG 元数据的字典。

        Returns:
            dict: 只含可 JSON 化的标量。
        """
        return {
            "schema": LAYER_SCHEMA,
            "order": self.order,
            "name": self.name,
            "x": round(self.x, 2),
            "y": round(self.y, 2),
            "width": self.width,
            "height": self.height,
            "active": self.active,
        }


@dataclass(frozen=True)
class PortraitExport:
    """一次立绘导出的全部产物。

    Attributes:
        composite: 合成 PNG（整身图 + 当前激活表情）。
        layers: 分层图，元素为 ``(图层描述, PNG 字节)``；顺序与叠放一致。
        height: 整身图绘制高度（预制体根单位），播放层用它换算表情锚点。
    """

    composite: bytes
    layers: tuple[tuple[PortraitLayer, bytes], ...]
    height: float


def layer_file_name(layer: PortraitLayer) -> str:
    """返回分层图的落盘名。

    把图层路径拍平成单个文件名（``/`` 换成 ``_``），同一立绘内互不重名；同名
    同内容在不同立绘之间可以复用同一个资源桶，便于派生阶段按文件名核对。

    Args:
        layer: 图层描述。

    Returns:
        str: 形如 ``Body_FaceContent_Normal.png`` 的文件名。
    """
    flat = re.sub(r"[^A-Za-z0-9_.-]+", "_", layer.name).strip("_")
    return (flat or "layer") + ".png"


def is_body_layer(name: str) -> bool:
    """判断图层路径是否是整身图（``Body``）。

    Args:
        name: 图层相对预制体根的路径。

    Returns:
        bool: 末段为 ``Body`` 时返回 True。
    """
    return name == BODY_NODE or name.endswith("/" + BODY_NODE)


def scene_rect(center: tuple[float, float], size: tuple[float, float]) -> tuple[float, float]:
    """把预制体根坐标里的图层中心换成播放层用的左上角。

    Unity 的 Y 轴向上，CSS 的 Y 轴向下。播放层用 ``left/top`` 摆放图层，
    横向取 ``中心 x - 宽/2``，纵向取 ``-(中心 y + 高/2)``。

    Args:
        center: 图层中心（预制体根单位）。
        size: 图层绘制尺寸（预制体根单位）。

    Returns:
        tuple[float, float]: 相对角色锚点的 ``(left, top)``。
    """
    return (center[0] - size[0] / 2, -(center[1] + size[1] / 2))


def render_portrait(raw: bytes) -> bytes:
    """把一个立绘预制体的 bundle 合成为一张 PNG。

    Args:
        raw: bundle 原始字节（调用方已做过结构校验）。

    Returns:
        bytes: PNG 字节，透明底，尺寸等于整身图。

    Raises:
        PortraitError: bundle 解析失败、找不到 ``Body`` 图层或读不出贴图。
    """
    canvas = _composite(_load_scene(raw))
    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()


def export_portrait(raw: bytes) -> PortraitExport:
    """导出合成图与逐层 PNG，供播放层切换表情。

    分层图按预制体的绘制矩形裁切（不是整身画布），位置换算成以角色锚点为原点
    的 CSS 坐标：横向 ``中心 - 宽/2``，纵向 ``-(中心 + 高/2)``。每个 PNG 的
    ``tEXt`` 块写入 :func:`PortraitLayer.document`，由派生阶段读回。

    Args:
        raw: bundle 原始字节。

    Returns:
        PortraitExport: 合成图、分层图与整身高度。

    Raises:
        PortraitError: 预制体结构不完整或贴图读不出来。
    """
    scene = _load_scene(raw)
    body = scene.body()
    body_center, body_size = scene.layout.drawn_rect(body.rect)
    if not body_size[0] or not body_size[1]:
        raise PortraitError("Body 图层绘制尺寸为 0，布局数据异常")
    canvas = _composite(scene)
    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG", optimize=False)

    ordered = _ordered_images(scene)
    layers: list[tuple[PortraitLayer, bytes]] = []
    for order, image in enumerate(ordered):
        center, size = scene.layout.drawn_rect(image.rect)
        width = max(1, round(size[0]))
        height = max(1, round(size[1]))
        left, top = scene_rect(center, size)
        layer = PortraitLayer(
            order=order,
            name=_layer_name(scene, image.rect),
            x=left,
            y=top,
            width=width,
            height=height,
            active=image.active,
        )
        layers.append((layer, _encode_layer(_layer_image(scene.sprites, image, layer), layer)))
    return PortraitExport(
        composite=buffer.getvalue(),
        layers=tuple(layers),
        height=body_size[1],
    )


def read_layer_metadata(raw: bytes) -> dict | None:
    """从 PNG 字节里读出 ``dotabyss.layer`` 元数据。

    只扫描到 ``IDAT`` 之前的块，不解码像素，派生阶段可以快速过一遍几百张图。

    Args:
        raw: PNG 字节（也可以是文件开头的一段，只要覆盖到文本块）。

    Returns:
        dict | None: 元数据字典；不是 PNG、没有该块或格式不认识时返回 ``None``。
    """
    if len(raw) < 8 or not raw.startswith(PNG_MAGIC):
        return None
    position = 8
    keyword = LAYER_TEXT_KEY.encode("ascii")
    while position + 8 <= len(raw):
        length = struct.unpack_from(">I", raw, position)[0]
        kind = raw[position + 4:position + 8]
        if kind == b"IDAT" or kind == b"IEND":
            return None
        start = position + 8
        if kind == b"tEXt":
            payload = raw[start:start + length]
            name, _, value = payload.partition(b"\x00")
            if name == keyword:
                try:
                    document = json.loads(value.decode("ascii"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    return None
                return document if isinstance(document, dict) else None
        position = start + length + 4
    return None


def read_layer_metadata_file(path: Path) -> dict | None:
    """读取 PNG 文件的图层元数据，只加载到文本块为止。

    Args:
        path: PNG 文件路径。

    Returns:
        dict | None: 元数据字典；文件不是 PNG、过短或没有该块时返回 ``None``。
    """
    try:
        with Path(path).open("rb") as handle:
            head = handle.read(8)
            if head != PNG_MAGIC:
                return None
            keyword = LAYER_TEXT_KEY.encode("ascii")
            while True:
                header = handle.read(8)
                if len(header) < 8:
                    return None
                length = struct.unpack(">I", header[:4])[0]
                kind = header[4:]
                if kind in {b"IDAT", b"IEND"}:
                    return None
                if length > 1 << 20:
                    return None
                payload = handle.read(length)
                handle.read(4)
                if kind != b"tEXt":
                    continue
                name, _, value = payload.partition(b"\x00")
                if name != keyword:
                    continue
                try:
                    document = json.loads(value.decode("ascii"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    return None
                return document if isinstance(document, dict) else None
    except OSError:
        return None


def _load_scene(raw: bytes) -> _Scene:
    """解析 bundle，读出租布局、命名与图片节点。

    Args:
        raw: bundle 原始字节。

    Returns:
        _Scene: 解析结果。

    Raises:
        PortraitError: bundle 解析失败或缺少 RectTransform。
    """
    import UnityPy

    try:
        env = UnityPy.load(raw)
        objects = list(env.objects)
    except Exception as exc:  # noqa: BLE001 - 任何解析失败都转成可读的导出失败
        raise PortraitError(f"bundle 解析失败:{exc!r}") from exc

    names: dict[int, str] = {}
    active: dict[int, bool] = {}
    sprites: dict[int, object] = {}
    nodes: dict[int, _Node] = {}
    by_go: dict[int, int] = {}
    for obj in objects:
        kind = obj.type.name
        if kind == "GameObject":
            try:
                data = obj.read()
                names[obj.path_id] = str(data.m_Name)
                active[obj.path_id] = bool(data.m_IsActive)
            except Exception:  # noqa: BLE001 - 读不出的对象按缺省处理
                continue
        elif kind == "Sprite":
            sprites[obj.path_id] = obj
        elif kind == "RectTransform":
            try:
                tree = obj.read_typetree()
                father = (tree.get("m_Father") or {}).get("m_PathID")
                node = _Node(
                    game_object=int(tree["m_GameObject"]["m_PathID"]),
                    father=int(father) if father else None,
                    children=tuple(
                        int(child["m_PathID"])
                        for child in tree.get("m_Children") or []
                        if isinstance(child, dict) and child.get("m_PathID")
                    ),
                    anchored=(tree["m_AnchoredPosition"]["x"], tree["m_AnchoredPosition"]["y"]),
                    size_delta=(tree["m_SizeDelta"]["x"], tree["m_SizeDelta"]["y"]),
                    pivot=(tree["m_Pivot"]["x"], tree["m_Pivot"]["y"]),
                    scale=(tree["m_LocalScale"]["x"], tree["m_LocalScale"]["y"]),
                    anchor_min=(tree["m_AnchorMin"]["x"], tree["m_AnchorMin"]["y"]),
                    anchor_max=(tree["m_AnchorMax"]["x"], tree["m_AnchorMax"]["y"]),
                )
            except (KeyError, TypeError, ValueError):
                continue
            nodes[obj.path_id] = node
            by_go[node.game_object] = obj.path_id

    images: list[_Image] = []
    for obj in objects:
        if obj.type.name != "MonoBehaviour":
            continue
        try:
            tree = obj.read_typetree()
        except Exception:  # noqa: BLE001 - 非 UI 组件读不出类型树
            continue
        if not {"m_Sprite", "m_GameObject"} <= set(tree):
            continue
        sprite_id = int(tree["m_Sprite"]["m_PathID"] or 0)
        if not sprite_id or sprite_id not in sprites:
            continue
        game_object = int(tree["m_GameObject"]["m_PathID"])
        rect_id = by_go.get(game_object)
        if rect_id is None:
            continue
        images.append(_Image(
            name=names.get(game_object, ""),
            active=active.get(game_object, False),
            sprite=sprite_id,
            rect=rect_id,
        ))

    if not nodes:
        raise PortraitError("预制体里没有 RectTransform，无法还原布局")
    return _Scene(
        layout=_Layout(nodes),
        names=names,
        sprites=sprites,
        images=tuple(images),
    )


def _composite(scene: _Scene):
    """把整身图与当前激活的表情合成到一张位图。

    Args:
        scene: 解析后的预制体。

    Returns:
        PIL.Image.Image: RGBA 位图，尺寸等于整身图设计尺寸。

    Raises:
        PortraitError: 整身图尺寸为空或表情层贴图读不出来。
    """
    from PIL import Image

    body = scene.body()
    body_image = _sprite_image(scene.sprites[body.sprite]).convert("RGBA")
    body_px = body_image.size
    if not body_px[0] or not body_px[1]:
        raise PortraitError("Body 图层尺寸为空")
    body_center, body_size = scene.layout.drawn_rect(body.rect)
    if not body_size[0]:
        raise PortraitError("Body 图层绘制宽度为 0，布局数据异常")
    root_per_px = body_size[0] / body_px[0]

    face_root = next(
        (pid for pid, node in scene.layout.nodes.items()
         if scene.names.get(node.game_object) == FACE_ROOT_NODE),
        None,
    )
    canvas = Image.new("RGBA", body_px, (0, 0, 0, 0))
    canvas.alpha_composite(body_image, (0, 0))
    for image in scene.images:
        if face_root is None or not scene.layout.is_descendant(image.rect, face_root):
            continue
        if not image.active:
            continue
        center, size = scene.layout.drawn_rect(image.rect)
        face_image = _sprite_image(scene.sprites[image.sprite]).convert("RGBA")
        width = max(1, round(size[0] / root_per_px))
        height = max(1, round(size[1] / root_per_px))
        resized = face_image.resize((width, height), Image.LANCZOS)
        # Unity 的 Y 轴向上，位图 Y 轴向下。
        center_x = body_px[0] / 2 + (center[0] - body_center[0]) / root_per_px
        center_y = body_px[1] / 2 - (center[1] - body_center[1]) / root_per_px
        canvas.alpha_composite(
            resized, (round(center_x - width / 2), round(center_y - height / 2))
        )
    return canvas


def _ordered_images(scene: _Scene) -> list[_Image]:
    """按 Unity UI 的绘制顺序排列图层：父节点先画，子节点按兄弟顺序后画。

    Unity UI 不按嵌套深度排序：同一父节点下先画自己，再按 ``m_Children`` 的
    顺序画子节点。``BackContent`` 与 ``Body`` 是兄弟节点，且 ``BackContent``
    在前，所以背景层必须排在整身图前面；按深度排序会把它压到身体上，露出本应
    被身体遮住的黑色剪影。

    Args:
        scene: 解析后的预制体。

    Returns:
        list[_Image]: 从最底层到最上层的图层。
    """
    nodes = scene.layout.nodes
    roots = [
        path_id for path_id, node in nodes.items()
        if node.father is None or node.father not in nodes
    ]
    order: dict[int, int] = {}
    stack = list(reversed(roots))
    while stack:
        path_id = stack.pop()
        if path_id in order:
            continue
        order[path_id] = len(order)
        node = nodes.get(path_id)
        if node is None:
            continue
        stack.extend(reversed(node.children))
    indexed = list(enumerate(scene.images))
    indexed.sort(key=lambda item: (order.get(item[1].rect, len(order)), item[0]))
    return [image for _, image in indexed]


def _layer_name(scene: _Scene, rect_id: int) -> str:
    """拼出图层相对预制体根的路径，去掉预制体根节点名。

    Args:
        scene: 解析后的预制体。
        rect_id: 图层 RectTransform 的 path id。

    Returns:
        str: 形如 ``StandZoomPos/Pose/Body/FaceContent/Normal`` 的路径；层级损坏时
        返回已经拼出的部分。
    """
    chain: list[str] = []
    current: int | None = rect_id
    for _ in range(MAX_DEPTH):
        node = scene.layout.nodes.get(current) if current is not None else None
        if node is None:
            break
        name = scene.names.get(node.game_object, "")
        if name:
            chain.append(name)
        current = node.father
    chain.reverse()
    if len(chain) > 1:
        chain = chain[1:]
    return "/".join(chain)


def _layer_image(sprites: dict[int, object], image: _Image, layer: PortraitLayer):
    """把一层贴图缩放到它的绘制尺寸。

    Args:
        sprites: Sprite 表。
        image: 图层节点。
        layer: 图层矩形。

    Returns:
        PIL.Image.Image: RGBA 位图。

    Raises:
        PortraitError: 贴图读取失败。
    """
    from PIL import Image

    sprite = _sprite_image(sprites[image.sprite]).convert("RGBA")
    if sprite.size == (layer.width, layer.height):
        return sprite
    return sprite.resize((layer.width, layer.height), Image.LANCZOS)


def _encode_layer(image, layer: PortraitLayer) -> bytes:
    """把一层位图编码成带元数据的 PNG。

    Args:
        image: PIL 位图。
        layer: 图层描述。

    Returns:
        bytes: PNG 字节。

    Raises:
        PortraitError: 编码结果缺少 PNG 文件头。
    """
    from PIL import PngImagePlugin

    buffer = io.BytesIO()
    info = PngImagePlugin.PngInfo()
    info.add_text(
        LAYER_TEXT_KEY,
        json.dumps(layer.document(), ensure_ascii=True, separators=(",", ":")),
    )
    image.save(buffer, format="PNG", pnginfo=info, optimize=False)
    data = buffer.getvalue()
    if not data.startswith(PNG_MAGIC):
        raise PortraitError("分层图编码结果缺少 PNG 文件头")
    return data


def _sprite_image(sprite: object):
    """读出一张 Sprite 的位图，并把图集裁掉的透明边补回设计尺寸。

    Args:
        sprite: UnityPy 的 Sprite 对象。

    Returns:
        PIL.Image.Image: RGBA 位图。

    Raises:
        PortraitError: 贴图读取失败或数据不自洽到无法合成。
    """
    from PIL import Image

    try:
        image = sprite.read().image.convert("RGBA")
        tree = sprite.read_typetree()
    except Exception as exc:  # noqa: BLE001 - 缺图集或外部贴图时给出可读失败
        raise PortraitError(f"Sprite 读取失败:{exc!r}") from exc
    rect = tree.get("m_Rect") or {}
    width = int(round(rect.get("width", image.width)))
    height = int(round(rect.get("height", image.height)))
    if (width, height) == image.size:
        return image
    offset = (tree.get("m_RD") or {}).get("textureRectOffset") or {}
    x = int(round(offset.get("x", 0.0)))
    y = height - int(round(offset.get("y", 0.0))) - image.height
    if x < 0 or y < 0 or x + image.width > width or y + image.height > height:
        raise PortraitError(
            f"Sprite 裁剪偏移超出设计框:{image.size} -> {(width, height)} at {(x, y)}"
        )
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    canvas.alpha_composite(image, (x, y))
    return canvas
