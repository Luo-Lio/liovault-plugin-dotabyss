"""从 ``Novel.unity`` 场景还原 DOTABYSS 原生剧情窗口。

参考实现把剧情界面拆成 ``theme.json``（窗口底图与文字度量）和
``window.json``（Unity UI 节点树）两部分。LioVault 只需要对话框本身，因此把
两者合成一份文档：节点树带每层的绘制矩形、九宫格边框与配色，文字节点带字号、
颜色与描边，字体以 TMP 的 SDF 图集导出成两张遮罩（填充与描边）加一张字形表。

导出产物：

- ``window.json``：布局与字体（图片只写落盘名，不写路径）；
- 若干 PNG：每个「贴图 + 配色」组合一张，按内容取摘要命名；
- 两张字体遮罩 PNG：由 SDF 图集按阈值二值化得到。

派生阶段把落盘名换成代际内路径，写进 ``ui/window.json``；播放层据此摆位。

复杂度：解析与遍历 O(对象数)，贴图导出 O(各贴图像素)，字体为 O(图集像素)。
"""

from __future__ import annotations

import hashlib
import io
import json
from dataclasses import dataclass
from typing import Any, Sequence

#: 设计稿尺寸；Unity 场景的 Canvas 参考分辨率。
FRAME_WIDTH = 1920
FRAME_HEIGHT = 1080
#: 文档格式与版本；播放层据此拒绝不认识的文档。
WINDOW_FORMAT = "dotabyss-window"
WINDOW_VERSION = 1
#: 对话框根节点名（实测）。
MESSAGE_ROOT = "MessageArea"
#: 剧情菜单根节点名；按钮（自动、跳过、记录、设置、隐藏）都在它下面。
MENU_ROOT = "MenuArea"
#: 标题节点名；标题文本在它的 ``Text`` 子节点里。
TITLE_ROOT = "NovelTitle"
#: 背景画布节点名；脚本平移 BACK 时不能露出舞台外的空白。
BACKGROUND_ROOT = "BgCanvas"
#: 背景画布缺数据时的兜底尺寸（设计稿单位，实测 2744 见方）。
DEFAULT_BACKGROUND = (2744.0, 2744.0)
#: 独立预制体里的弹窗与气泡视图：``视图名 -> 预制体根节点名``。
PREFAB_VIEWS = (
    ("Popup_NovelLog", "Popup_NovelLog"),
    ("Popup_NovelOption", "Popup_NovelOption"),
    ("Popup_NovelSkip", "Popup_NovelSkip"),
    ("CharaBalloon", "CharaBalloon"),
    ("UserBalloon", "UserBalloon"),
    ("NarrationBalloon", "NarrationBalloon"),
)
#: 播放器内置资源里的视图：设置面板不在 Addressables 包里，只能从客户端
#: ``resources.assets`` 读；读不到时视图缺省，播放层隐藏设置入口。
CLIENT_VIEWS = (("options", "Popup_Option"),)
#: 客户端资源里的组件没有类型树，只能按脚本类名借用场景中同类组件的类型树。
#: 键是 :func:`_role` 从字段指纹推断出的角色，值是客户端脚本类名。
ROLE_BY_CLASS = {
    "Image": "image",
    "TextMeshProUGUI": "text",
    "RectMask2D": "rectmask",
    "Mask": "mask",
}
#: SDF 图集二值化的灰度阈值：填充取中值，描边取更低的阈值得到外扩轮廓。
SDF_FILL_LEVEL = 128
SDF_OUTLINE_LEVEL = 99
#: 阈值附近的过渡带宽度（SDF 值域 0–255），让边缘不至于是硬锯齿。
SDF_RAMP = 8
#: 图集与层级护栏：损坏数据不得把导出拖进超大分配或无限递归。
MAX_ATLAS_SIDE = 8192
MAX_DEPTH = 64
MAX_NODES = 4000
#: 点击特效的根节点名。客户端构建里有多个同名节点（相机、转场），
#: 只认子树里挂 ParticleSystem 的那个。
CLICK_ROOT = "TouchEffect"
#: 粒子坐标到像素的换算：Unity 粒子单位 × 108 得到设计稿像素（实测值）。
CLICK_PIXELS_PER_UNIT = 108.0
#: 点击特效的层数与单层粒子数上限；超出说明资源不对，不能拖死播放层。
CLICK_MAX_LAYERS = 64
CLICK_MAX_PARTICLES = 50


class WindowError(RuntimeError):
    """原生窗口无法导出时抛出；消息里带具体原因。"""


@dataclass(frozen=True)
class WindowExport:
    """一次原生窗口导出的全部产物。

    Attributes:
        document: ``window.json`` 字节；图片字段是落盘名。
        images: ``(落盘名, PNG 字节)`` 列表，含窗口贴图与字体遮罩。
    """

    document: bytes
    images: tuple[tuple[str, bytes], ...]


def export_window(
    scene: bytes,
    dependencies: Sequence[bytes] = (),
    extra: Sequence[bytes] = (),
) -> WindowExport:
    """解析剧情 UI，导出对话框、菜单、弹窗、标题与背景的节点树。

    ``scene`` 是 ``Assets/Project/LazyAssets/Scenes/Novel.unity`` 所在的 bundle；
    它的依赖包（图集、TMP 字体与材质）必须一并传入，否则外部引用解析不到。
    菜单与标题在场景里，弹窗与气泡是独立预制体，设置面板在客户端
    ``resources.assets`` 里；这些都以 ``extra`` 传入，按根节点名识别。

    缺某个预制体或客户端资源时不失败：文档里少一个视图，并在 ``missing``
    里记下根节点名，播放层据此隐藏对应入口，而不是画一个空壳。

    Args:
        scene: 场景 bundle 字节。
        dependencies: 场景 bundle 的依赖包字节，按闭包顺序排列。
        extra: 弹窗预制体包与客户端资源字节。

    Returns:
        WindowExport: 文档与图片。

    Raises:
        WindowError: bundle 解析失败、缺少对话框根节点、找不到对话框贴图，或
            字体图集超出支持范围。
    """
    import UnityPy

    try:
        env = UnityPy.load(scene, *dependencies, *extra)
        objects = list(env.objects)
    except Exception as exc:  # noqa: BLE001 - 任何解析失败都转成可读的导出失败
        raise WindowError(f"剧情界面 bundle 解析失败:{exc!r}") from exc
    if not objects:
        raise WindowError("剧情界面 bundle 里没有对象")

    # 客户端 ``data.unity3d`` 没有类型树，先把场景闭包里能解析的组件按字段指纹
    # 登记成模板（Image/TMP/裁剪），再拿模板去读客户端同类组件。模板必须在
    # 「场景 + 依赖」单独一份环境里取：把客户端文件混进同一环境后，场景组件的
    # ``parse_as_dict()`` 会一个字段都读不出。
    templates: dict[str, Any] = _templates(list(UnityPy.load(scene, *dependencies).objects))

    images: dict[str, bytes] = {}
    fonts: dict[str, dict[str, Any]] = {}
    root = _root_game_object(objects, MESSAGE_ROOT) or _find_game_object(objects, MESSAGE_ROOT)
    if root is None:
        raise WindowError(f"剧情界面缺少 {MESSAGE_ROOT} 节点")
    rows = _rows(root, images, fonts, templates)
    if not rows:
        raise WindowError("对话框节点树为空")
    # 场景里 MessageArea 处于隐藏态，Unity 记录的是 y=-540；运行时归零，
    # 播放层要的是归零后的位置，否则整个窗口会掉到画面外。
    rows[0]["position"] = [0.0, 0.0]
    views: dict[str, list[dict[str, Any]]] = {"message": rows}
    missing: list[str] = []

    def add_view(view: str, name: str) -> None:
        """按根节点名补一个视图；找不到时记进 ``missing``。"""
        found = _root_game_object(objects, name) or _find_game_object(objects, name)
        if found is None:
            missing.append(name)
            return
        try:
            view_rows = _rows(found, images, fonts, templates)
        except WindowError:
            missing.append(name)
            return
        if view_rows:
            views[view] = view_rows
        else:
            missing.append(name)

    add_view("menu", MENU_ROOT)
    for view, name in PREFAB_VIEWS:
        add_view(view, name)
    for view, name in CLIENT_VIEWS:
        add_view(view, name)

    # 字体遮罩在遍历阶段只收集图集，这里统一二值化，避免同一字体重复编码。
    images.update(mask_images(fonts))
    # 点击特效是可选装饰：读不到就少一层粒子，不影响对话框。
    try:
        click = _click_document(objects, images)
    except Exception:  # noqa: BLE001 - 粒子层结构异常只丢特效
        click = None
    document = {
        "schema": 1,
        "format": WINDOW_FORMAT,
        "version": WINDOW_VERSION,
        "frame": {"width": FRAME_WIDTH, "height": FRAME_HEIGHT},
        "messageHeight": rows[0]["size"][1],
        "views": views,
        "fonts": fonts,
        "title": _title_document(objects, images, fonts, templates),
        "background": _background_document(objects),
        "click": click,
        "missing": missing,
    }
    return WindowExport(
        document=(json.dumps(document, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"),
        images=tuple(sorted(images.items())),
    )


def _title_document(
    objects: list[Any],
    images: dict[str, bytes],
    fonts: dict[str, dict[str, Any]],
    templates: dict[str, Any],
) -> dict[str, Any] | None:
    """读出章节标题框的尺寸与文字样式。

    标题根是 ``NovelTitle``，它的子节点 ``Text`` 才是 TMP 文本。参考实现用整块
    3600×234 的设计稿矩形居中绘制，所以尺寸取标题根而不是文本节点。

    Args:
        objects: 场景对象表。
        images: 图片表，就地写入。
        fonts: 字体表，就地写入。
        templates: 类型树模板表，就地补登记。

    Returns:
        dict | None: ``{"size": [宽, 高], "text": 文字样式}``；缺节点时返回 ``None``。
    """
    root = _find_game_object(objects, TITLE_ROOT)
    if root is None:
        return None
    transform = _transform(root)
    if transform is None:
        return None
    try:
        size = transform.read_typetree()["m_SizeDelta"]
    except Exception:  # noqa: BLE001 - 缺尺寸时退回参考实现的实测值
        size = {"x": 3600.0, "y": 234.0}
    for row in _rows(root, images, fonts, templates):
        if row.get("text"):
            return {
                "size": [_number(size["x"]), _number(size["y"])],
                "text": row["text"],
            }
    return None


def _background_document(objects: list[Any]) -> dict[str, Any]:
    """读出背景画布的设计尺寸；缺节点时用实测的 2744 见方。

    Args:
        objects: 场景对象表。

    Returns:
        dict: ``{"size": [宽, 高]}``。
    """
    root = _find_game_object(objects, BACKGROUND_ROOT)
    if root is not None:
        try:
            for component in _components(root):
                if component.type.name != "MonoBehaviour":
                    continue
                props = component.read_typetree()
                pointer = props.get("_imageBG") or {}
                if not pointer.get("m_PathID"):
                    continue
                image = _ref(component, pointer)
                game = _ref(image, image.read_typetree()["m_GameObject"])
                transform = _transform(game)
                if transform is None:
                    continue
                size = transform.read_typetree()["m_SizeDelta"]
                return {"size": [_number(size["x"]), _number(size["y"])]}
        except Exception:  # noqa: BLE001 - 结构变化时退回实测尺寸，不阻断导出
            pass
    return {"size": list(DEFAULT_BACKGROUND)}


def _click_document(
    objects: list[Any], images: dict[str, bytes]
) -> dict[str, Any] | None:
    """导出点击特效：``TouchEffect`` 子树里的粒子层。

    剧情窗口每次点按都会在指针位置放一簇粒子。原版把这些层做成
    ``TouchEffect`` 下的 ``ParticleSystem``，参数与贴图都在客户端构建里；
    这里按层导出位置、寿命、尺寸曲线与颜色渐变，播放层照着画一遍。

    客户端里还有同名的相机与转场节点，所以只认「子树里有 ParticleSystem」
    的那个根；层数、单层粒子数都有上限，损坏资源不会把播放层拖死。

    Args:
        objects: 客户端资源对象表。
        images: 图片表（落盘名到 PNG 字节），就地写入。

    Returns:
        dict | None: ``duration``、``pixelsPerUnit`` 与 ``layers``；没有可用的
        粒子层时返回 ``None``。

    复杂度:
        时间 O(对象数 + 粒子层数 × 每层组件数)，空间 O(索引 + 贴图像素)。
    """
    index: dict[tuple[str, int], Any] = {}
    for obj in objects:
        index.setdefault((obj.assets_file.name, obj.path_id), obj)

    def internal(owner: Any, pointer: dict[str, Any]) -> Any | None:
        """按 ``m_PathID`` 在本表内找对象；跨包引用不在这里解析。"""
        return index.get((owner.assets_file.name, int(pointer.get("m_PathID", 0))))

    def components_of(game: Any) -> list[Any]:
        return [
            internal(game, item.get("component") or {})
            for item in game.parse_as_dict().get("m_Component") or []
        ]

    def transform_of(game: Any) -> Any | None:
        return next(
            (
                item
                for item in components_of(game)
                if item is not None and item.type.name in ("Transform", "RectTransform")
            ),
            None,
        )

    def parent_of(game: Any) -> Any | None:
        transform = transform_of(game)
        if transform is None:
            return None
        father = internal(transform, transform.parse_as_dict().get("m_Father") or {})
        if father is None:
            return None
        return internal(father, father.parse_as_dict().get("m_GameObject") or {})

    def children_of(game: Any) -> list[Any]:
        transform = transform_of(game)
        if transform is None:
            return []
        children: list[Any] = []
        for item in transform.parse_as_dict().get("m_Children") or []:
            child = internal(transform, item)
            if child is None:
                continue
            node = internal(child, child.parse_as_dict().get("m_GameObject") or {})
            if node is not None:
                children.append(node)
        return children

    roots: list[Any] = []
    seen_roots: set[int] = set()
    for game in objects:
        if game.type.name != "GameObject":
            continue
        kinds = {item.type.name for item in components_of(game) if item is not None}
        if "ParticleSystem" not in kinds:
            continue
        node, depth = parent_of(game), 0
        while node is not None and depth <= MAX_DEPTH:
            if _game_name(node) == CLICK_ROOT and node.path_id not in seen_roots:
                seen_roots.add(node.path_id)
                roots.append(node)
                break
            node, depth = parent_of(node), depth + 1
    if not roots:
        return None

    layers: list[dict[str, Any]] = []
    seen_layers: set[int] = set()
    for root in roots:
        stack: list[tuple[Any, int]] = [(root, 0)]
        while stack and len(layers) < CLICK_MAX_LAYERS:
            game, depth = stack.pop()
            if depth > MAX_DEPTH:
                continue
            components = components_of(game)
            particles = next(
                (item for item in components if item is not None and item.type.name == "ParticleSystem"),
                None,
            )
            renderer = next(
                (
                    item
                    for item in components
                    if item is not None and item.type.name == "ParticleSystemRenderer"
                ),
                None,
            )
            if particles is not None and renderer is not None and game.path_id not in seen_layers:
                seen_layers.add(game.path_id)
                layer = _click_layer(game, particles, renderer, components, images)
                if layer is not None:
                    layers.append(layer)
            stack.extend((child, depth + 1) for child in reversed(children_of(game)))
    if not layers:
        return None
    return {
        "duration": round(
            max(layer["delay"] + layer["lifetime"] for layer in layers), 3
        ),
        "pixelsPerUnit": CLICK_PIXELS_PER_UNIT,
        "layers": layers,
    }


def _click_layer(
    game: Any,
    particles: Any,
    renderer: Any,
    components: list[Any],
    images: dict[str, bytes],
) -> dict[str, Any] | None:
    """读出一层点击粒子的参数与贴图；缺贴图或参数不成立时返回 ``None``。

    Args:
        game: 粒子层所属的 GameObject。
        particles: ``ParticleSystem`` 组件。
        renderer: ``ParticleSystemRenderer`` 组件。
        components: 该节点上的全部组件。
        images: 图片表，就地写入。

    Returns:
        dict | None: 播放层可直接使用的层参数。
    """
    try:
        data = particles.parse_as_dict()
        rendered = renderer.parse_as_dict()
    except Exception:  # noqa: BLE001 - 单层读不出就跳过这一层
        return None
    transform = next(
        (
            item
            for item in components
            if item is not None and item.type.name in ("Transform", "RectTransform")
        ),
        None,
    )
    pointers = rendered.get("m_Materials") or []
    if transform is None or not pointers:
        return None
    try:
        local = transform.parse_as_dict()
        material = _ref(renderer, pointers[0])
        props = material.parse_as_dict().get("m_SavedProperties") or {}
        textures = _texture_map(props.get("m_TexEnvs"))
        env = textures.get("_BaseMap") or textures.get("_MainTex") or {}
        pointer = env.get("m_Texture") or {}
        if not pointer.get("m_PathID"):
            return None
        image = _ref(material, pointer).parse_as_object().image.convert("RGBA")
        payload = _png_bytes(image)
    except Exception:  # noqa: BLE001 - 贴图缺失或跨包引用断了，跳过这一层
        return None

    initial = data.get("InitialModule") or {}
    lifetime = _number((initial.get("startLifetime") or {}).get("scalar"))
    size = _number((initial.get("startSize") or {}).get("scalar"))
    color = (initial.get("startColor") or {}).get("maxGradient") or {}
    fade = ((data.get("ColorModule") or {}).get("gradient") or {}).get("maxGradient") or {}
    if lifetime <= 0 or size <= 0 or not color or not fade:
        return None
    bursts = (data.get("EmissionModule") or {}).get("m_Bursts") or []
    count = _number(
        ((bursts[0] if bursts else {}).get("countCurve") or {}).get("scalar")
    )
    name = f"image-{hashlib.sha256(payload).hexdigest()[:20]}.png"
    images[name] = payload
    shape = data.get("ShapeModule") or {}
    scale = local.get("m_LocalScale") or {}
    return {
        "name": _game_name(game),
        "file": name,
        "delay": _number((data.get("startDelay") or {}).get("scalar")),
        "lifetime": lifetime,
        "size": size,
        "scale": _number(scale.get("x", 1.0)),
        "rotation": _number((initial.get("startRotation") or {}).get("scalar")),
        "count": max(1, min(CLICK_MAX_PARTICLES, int(count))),
        "sizeCurve": (data.get("SizeModule") or {}).get("curve") or {},
        "color": color,
        "fade": fade,
        "shape": {"m_Scale": shape.get("m_Scale") or {"x": 0.0, "y": 0.0, "z": 0.0}},
    }


def _texture_map(value: Any) -> dict[str, Any]:
    """把材质里的 ``m_TexEnvs`` 归一成 ``贴图名 -> 环境参数``。

    UnityPy 对同一字段可能给出字典、单键字典列表，或 ``first/second``
    形式的键值对列表；三种都收，认不出的条目直接忽略。

    Args:
        value: ``m_SavedProperties.m_TexEnvs`` 的原始值。

    Returns:
        dict: 贴图名到环境参数的映射。
    """
    result: dict[str, Any] = {}
    if isinstance(value, dict):
        return dict(value)
    for item in value or []:
        if isinstance(item, dict):
            if "first" in item and "second" in item:
                result[str(item["first"])] = item["second"]
            else:
                result.update(item)
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            result[str(item[0])] = item[1]
    return result


def _root_game_object(objects: list[Any], name: str) -> Any | None:
    """按名字找根层 GameObject；同名节点嵌套在别处时不算。

    Args:
        objects: 场景对象表。
        name: 节点名。

    Returns:
        GameObject | None: 根节点；没有根层同名节点时返回 ``None``。
    """
    for obj in objects:
        if obj.type.name != "GameObject" or obj.peek_name() != name:
            continue
        if _is_root_game_object(obj):
            return obj
    return None


def _is_root_game_object(game: Any) -> bool:
    """判断 GameObject 是否没有父节点。

    Args:
        game: GameObject 对象。

    Returns:
        bool: 没有父 Transform 时返回 True。
    """
    transform = _transform(game)
    if transform is None:
        return True
    try:
        father = transform.read_typetree().get("m_Father") or {}
    except Exception:  # noqa: BLE001 - 读不出父节点时按根处理
        return True
    return not father.get("m_PathID")


def _rows(
    root: Any,
    images: dict[str, bytes],
    fonts: dict[str, dict[str, Any]],
    templates: dict[str, Any],
) -> list[dict[str, Any]]:
    """把对话框节点树摊平成播放层直接可用的一维行表。

    Args:
        root: 根 GameObject。
        images: 累积的图片表（落盘名到 PNG 字节），就地写入。
        fonts: 累积的字体表（字体名到文档），就地写入。
        templates: 类型树模板表，就地补登记。

    Returns:
        list[dict]: 每行含路径、矩形、显隐，以及可选的 ``image``/``text``。

    Raises:
        WindowError: 节点过多、层级过深，或贴图/字体读不出来。
    """
    rows: list[dict[str, Any]] = []
    stack: list[tuple[Any, str, int]] = [(root, "", 0)]
    while stack:
        game, path, depth = stack.pop()
        if depth > MAX_DEPTH or len(rows) > MAX_NODES:
            raise WindowError("对话框层级过深或节点过多")
        row = _row(game, path, images, fonts, templates)
        if row is not None:
            rows.append(row)
        children = _children(game)
        # 逆序入栈，出栈顺序与场景书写顺序一致，父节点总在子节点之前。
        for child in reversed(children):
            name = _game_name(child)
            stack.append((child, f"{path}/{name}" if path else name, depth + 1))
    return rows


def _row(
    game: Any,
    path: str,
    images: dict[str, bytes],
    fonts: dict[str, dict[str, Any]],
    templates: dict[str, Any],
) -> dict[str, Any] | None:
    """读取单个节点的矩形、图片与文本。

    Args:
        game: GameObject 对象。
        path: 相对对话框根的节点路径；根节点为空串。
        images: 图片表，就地写入。
        fonts: 字体表，就地写入。
        templates: 类型树模板表，就地补登记与查询。

    Returns:
        dict | None: 行数据；节点没有 RectTransform 时返回 ``None``。
    """
    transform = _transform(game)
    if transform is None:
        return None
    try:
        rect = transform.read_typetree()
    except Exception as exc:  # noqa: BLE001 - 结构异常按缺布局处理，但不静默出错
        raise WindowError(f"节点 {path or _game_name(game)} 缺少布局数据:{exc!r}") from exc
    # 预制体根常是普通 Transform（没有锚点），参考实现同样跳过这类节点，
    # 让第一个带 RectTransform 的子节点成为视图根。
    if "m_AnchorMin" not in rect:
        return None
    rotation = rect.get("m_LocalRotation") or {}
    row: dict[str, Any] = {
        "path": path,
        "name": _game_name(game),
        "active": bool(_game_active(game)),
        "anchor": [
            _number(rect["m_AnchorMin"]["x"]), _number(rect["m_AnchorMin"]["y"]),
            _number(rect["m_AnchorMax"]["x"]), _number(rect["m_AnchorMax"]["y"]),
        ],
        "pivot": [_number(rect["m_Pivot"]["x"]), _number(rect["m_Pivot"]["y"])],
        "position": [
            _number(rect["m_AnchoredPosition"]["x"]), _number(rect["m_AnchoredPosition"]["y"]),
        ],
        "size": [_number(rect["m_SizeDelta"]["x"]), _number(rect["m_SizeDelta"]["y"])],
        "scale": [_number(rect["m_LocalScale"]["x"]), _number(rect["m_LocalScale"]["y"])],
        "rotation": _number(-_degrees(rotation.get("z", 0.0), rotation.get("w", 1.0))),
    }
    classes: list[str] = []
    clip = False
    for component in _components(game):
        if component.type.name != "MonoBehaviour":
            continue
        try:
            props = _props(component, templates)
        except Exception:  # noqa: BLE001 - 与布局无关的组件读不出就跳过
            continue
        script = props.get("m_Script") or {}
        if script.get("m_PathID"):
            classes.append(_class_name(component, script))
        # 滚动区靠 RectMask2D/Mask 裁掉溢出内容；播放层用 overflow:hidden。
        # MonoScript 在 Unity 内置包里，类名常解析不到，所以按序列化字段识别：
        # RectMask2D 有 m_Padding+m_Softness，Mask 有 m_ShowMaskGraphic。
        clip = clip or (
            ("m_Padding" in props and "m_Softness" in props)
            or "m_ShowMaskGraphic" in props
        )
        image = _image_entry(component, props, images)
        if image is not None:
            row["image"] = image
        text = _text_entry(component, props, fonts)
        if text is not None:
            row["text"] = text
    if classes:
        row["classes"] = classes
    if clip:
        row["clip"] = True
    return row


def _image_entry(
    component: Any, props: dict[str, Any], images: dict[str, bytes]
) -> dict[str, Any] | None:
    """读出一个 Image 组件的贴图与九宫格参数。

    配色在这里烘进像素：游戏里同一张白色渐变贴图靠 ``m_Color`` 染成黑色或淡蓝，
    播放层若只调透明度会画出错误的颜色。

    Args:
        component: 组件对象。
        props: 组件的类型树。
        images: 图片表，就地写入。

    Returns:
        dict | None: 图片字段；组件没有 sprite 时返回 ``None``。

    Raises:
        WindowError: Sprite 读不出来。
    """
    pointer = props.get("m_Sprite") or {}
    if not pointer.get("m_PathID"):
        return None
    sprite = _ref(component, pointer)
    try:
        parsed = sprite.parse_as_object()
        image = _sprite_image(parsed)
    except WindowError:
        raise
    except Exception as exc:  # noqa: BLE001 - 缺图集或外部贴图时给出可读失败
        raise WindowError(f"贴图 {sprite.peek_name()} 读取失败:{exc!r}") from exc
    color = props.get("m_Color") or {}
    tint = tuple(_number(color.get(channel, 1.0)) for channel in ("r", "g", "b"))
    image = _tinted(image, tint)
    data = _png_bytes(image)
    name = f"image-{hashlib.sha256(data).hexdigest()[:20]}.png"
    images[name] = data
    border = parsed.m_Border
    return {
        "file": name,
        "name": str(sprite.peek_name()),
        "sliced": props.get("m_Type") == 1,
        # CSS border-image-slice 的顺序是「上右下左」，Unity 的 Border 是 xyzw。
        "border": [_number(border.w), _number(border.z), _number(border.y), _number(border.x)],
        "preserveAspect": bool(props.get("m_PreserveAspect", False)),
        "opacity": _number(color.get("a", 1.0)),
    }


def _text_entry(
    component: Any, props: dict[str, Any], fonts: dict[str, dict[str, Any]]
) -> dict[str, Any] | None:
    """读出一个 TMP 文本组件的字号、配色与描边。

    Args:
        component: 组件对象。
        props: 组件的类型树。
        fonts: 字体表，就地写入。

    Returns:
        dict | None: 文本字段；组件不是 TMP 文本时返回 ``None``。

    Raises:
        WindowError: 字体资产读不出来或多图集。
    """
    if "m_fontSize" not in props:
        return None
    pointer = props.get("m_fontAsset") or {}
    font = None
    if pointer.get("m_PathID"):
        font = _font_document(component, pointer, fonts)
    color = props.get("m_fontColor") or {"r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0}
    face = {channel: float(color.get(channel, 1.0)) for channel in "rgba"}
    outline = 0.0
    outline_color = {"r": 0.0, "g": 0.0, "b": 0.0, "a": 1.0}
    material_pointer = props.get("m_sharedMaterial") or {}
    if material_pointer.get("m_PathID"):
        material = _ref(component, material_pointer).read_typetree()
        face, outline, outline_color = _text_material(material, color)
    style: dict[str, Any] = {
        "value": str(props.get("m_text", "")),
        "font": font,
        "size": _number(props["m_fontSize"]),
        "color": {channel: _number(face[channel]) for channel in "rgba"},
        "outline": _number(outline),
        "horizontal": int(props.get("m_HorizontalAlignment", 1)),
        "vertical": int(props.get("m_VerticalAlignment", 256)),
        "spacing": _number(props.get("m_characterSpacing", 0.0)),
    }
    if outline:
        style["outlineColor"] = {
            channel: _number(outline_color.get(channel, 1.0)) for channel in "rgba"
        }
    return style


def _text_material(
    material: dict[str, Any], vertex: dict[str, Any]
) -> tuple[dict[str, float], float, dict[str, float]]:
    """从 TMP 材质里取字面颜色与描边宽度。

    参考实现的口径：字面颜色 = 顶点色 × ``_FaceColor``；描边优先取
    ``_OutlineWidth``，为零时看 ``UNDERLAY_ON`` 关键字，用下划线的扩张量折算。

    Args:
        material: 材质类型树。
        vertex: 文本组件的顶点色。

    Returns:
        tuple: ``(字面颜色, 描边宽度, 描边颜色)``。
    """
    saved = material.get("m_SavedProperties") or {}
    colors = dict(saved.get("m_Colors") or [])
    floats = dict(saved.get("m_Floats") or [])
    face = colors.get("_FaceColor") or {"r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0}
    color = {channel: float(vertex.get(channel, 1.0)) * float(face.get(channel, 1.0)) for channel in "rgba"}
    outline = float(floats.get("_OutlineWidth", 0.0) or 0.0)
    outline_color = colors.get("_OutlineColor") or {"r": 0.0, "g": 0.0, "b": 0.0, "a": 1.0}
    keywords = material.get("m_ValidKeywords") or []
    if not keywords:
        keywords = str(material.get("m_ShaderKeywords", "")).split()
    if not outline and "UNDERLAY_ON" in keywords:
        outline = max(
            0.0,
            float(floats.get("_UnderlayDilate", 0.0) or 0.0)
            * float(floats.get("_ScaleRatioC", 1.0) or 1.0)
            / 2.0,
        )
        outline_color = colors.get("_UnderlayColor") or outline_color
    return color, outline, outline_color


def _font_document(
    component: Any, pointer: dict[str, Any], fonts: dict[str, dict[str, Any]]
) -> str:
    """把 TMP 字体资产导成「字形表 + 两张遮罩」。

    字体不带可提取的 OTF 字节（``m_SourceFontFile`` 为空），所以按参考实现的
    办法直接读 SDF 图集：阈值 128 得到字形实心遮罩，阈值 99 得到外扩轮廓，
    播放层把两张遮罩当作位图字体来画。同一字体只导出一次。

    Args:
        component: 引用字体的组件。
        pointer: 字体资产的引用。
        fonts: 字体表，就地写入。

    Returns:
        str: 字体名。

    Raises:
        WindowError: 字体资产不可读、图集过大或多图集。
    """
    asset = _ref(component, pointer)
    name = str(asset.peek_name())
    if name in fonts:
        return name
    try:
        data = asset.read_typetree()
    except Exception as exc:  # noqa: BLE001 - 字体结构异常时给出可读失败
        raise WindowError(f"字体资产 {name} 读取失败:{exc!r}") from exc
    glyphs = data.get("m_GlyphTable") or []
    characters = data.get("m_CharacterTable") or []
    if not glyphs or not characters:
        raise WindowError(f"字体资产 {name} 没有字形数据")
    atlases = data.get("m_AtlasTextures") or []
    if len(atlases) != 1:
        raise WindowError(f"字体资产 {name} 使用多图集，暂不支持")
    atlas = _ref(asset, atlases[0]).parse_as_object()
    if atlas.m_Width > MAX_ATLAS_SIDE or atlas.m_Height > MAX_ATLAS_SIDE:
        raise WindowError(f"字体图集过大:{atlas.m_Width}×{atlas.m_Height}")
    if any(int(glyph.get("m_AtlasIndex", 0)) != 0 for glyph in glyphs):
        raise WindowError(f"字体资产 {name} 的字形分布在多个图集")
    try:
        source = atlas.image.convert("RGBA")
    except Exception as exc:  # noqa: BLE001 - 图集像素读不出来
        raise WindowError(f"字体图集 {atlas.m_Name} 读取失败:{exc!r}") from exc
    digest = hashlib.sha256(name.encode("utf-8")).hexdigest()[:12]
    fill_name = f"font-{digest}-fill.png"
    outline_name = f"font-{digest}-outline.png"
    fonts[name] = {
        "size": _number((data.get("m_FaceInfo") or {}).get("m_PointSize", 0.0)),
        "ascent": _number((data.get("m_FaceInfo") or {}).get("m_AscentLine", 0.0)),
        "descent": _number((data.get("m_FaceInfo") or {}).get("m_DescentLine", 0.0)),
        "lineHeight": _number((data.get("m_FaceInfo") or {}).get("m_LineHeight", 0.0)),
        "padding": int(data.get("m_AtlasPadding", 0)),
        "width": int(atlas.m_Width),
        "height": int(atlas.m_Height),
        "fill": fill_name,
        "outline": outline_name,
        "glyphs": _glyphs(glyphs, characters),
        # 遮罩字节随文档返回，由调用方一并落盘。
        "_masks": (fill_name, outline_name, source),
    }
    return name


def _glyphs(
    glyphs: list[dict[str, Any]], characters: list[dict[str, Any]]
) -> dict[str, list[int]]:
    """把字形表与字符表拼成「码位 → 矩形与度量」。

    Args:
        glyphs: ``m_GlyphTable``。
        characters: ``m_CharacterTable``。

    Returns:
        dict[str, list[int]]: 键是十进制码位字符串（与 JS 对象取值方式一致），
        值是 ``[x, y, 宽, 高, 水平 bearing, 垂直 bearing, 步进]``。
    """
    by_index = {int(glyph["m_Index"]): glyph for glyph in glyphs}
    table: dict[str, list[int]] = {}
    for character in characters:
        glyph = by_index.get(int(character["m_GlyphIndex"]))
        if glyph is None:
            continue
        rect = glyph["m_GlyphRect"]
        metrics = glyph["m_Metrics"]
        table[str(int(character["m_Unicode"]))] = [
            int(rect["m_X"]), int(rect["m_Y"]), int(rect["m_Width"]), int(rect["m_Height"]),
            _number(metrics["m_HorizontalBearingX"]),
            _number(metrics["m_HorizontalBearingY"]),
            _number(metrics["m_HorizontalAdvance"]),
        ]
    return table


def _mask(atlas: Any, level: int) -> Any:
    """按 SDF 阈值把图集转成单色遮罩。

    Args:
        atlas: RGBA 图集。
        level: 阈值中心；高于中心的像素不透明。

    Returns:
        PIL.Image.Image: 白色、alpha 为遮罩的位图。
    """
    from PIL import Image

    alpha = atlas.getchannel("A")
    mask = alpha.point(
        lambda value: max(0, min(255, round((value - level + SDF_RAMP) * 255 / (2 * SDF_RAMP))))
    )
    result = Image.new("RGBA", atlas.size, (255, 255, 255, 0))
    result.putalpha(mask)
    return result


def _tinted(image: Any, tint: tuple[float, float, float]) -> Any:
    """把 Image 组件的配色乘进贴图，透明度留给播放层控制。

    Args:
        image: RGBA 贴图。
        tint: ``(r, g, b)``，0–1。

    Returns:
        PIL.Image.Image: 已着色的新位图。
    """
    if all(abs(channel - 1.0) < 1e-6 for channel in tint):
        return image
    from PIL import Image, ImageChops

    # 用乘法而不是合成：PIL 的 composite 会按遮罩把 RGB 也插值一遍，半透明
    # 像素会被画暗一半；乘法只改颜色，透明度随后原样放回。
    solid = Image.new(
        "RGB", image.size,
        tuple(round(255 * max(0.0, min(1.0, channel))) for channel in tint),
    )
    result = ImageChops.multiply(image.convert("RGB"), solid).convert("RGBA")
    result.putalpha(image.getchannel("A"))
    return result


def _sprite_image(sprite: Any) -> Any:
    """按图集矩形裁出一张 UI Sprite。

    图集变体把贴图整体缩小（DOTABYSS 用 0.75 倍图集），所以先按
    ``downscaleMultiplier`` 取像素，再还原到设计尺寸；旋转打包的图块按标记转正。

    Args:
        sprite: UnityPy 的 Sprite 对象。

    Returns:
        PIL.Image.Image: RGBA 位图。

    Raises:
        WindowError: 尺寸非法或过大。
    """
    from PIL import Image
    from UnityPy.enums import SpritePackingRotation
    from UnityPy.export import SpriteHelper

    data = sprite.m_RD
    if sprite.m_SpriteAtlas:
        atlas = sprite.m_SpriteAtlas.deref_parse_as_object()
        data = next(value for key, value in atlas.m_RenderDataMap if key == sprite.m_RenderDataKey)
    texture = SpriteHelper.get_image(sprite, data.texture, data.alphaTexture)
    rect = data.textureRect
    scale = data.downscaleMultiplier or 1
    piece = texture.crop((
        round(rect.x * scale), round(rect.y * scale),
        round((rect.x + rect.width) * scale), round((rect.y + rect.height) * scale),
    ))
    settings = SpriteHelper.SpriteSettings(data.settingsRaw)
    rotations = {
        SpritePackingRotation.kSPRFlipHorizontal: Image.Transpose.FLIP_LEFT_RIGHT,
        SpritePackingRotation.kSPRFlipVertical: Image.Transpose.FLIP_TOP_BOTTOM,
        SpritePackingRotation.kSPRRotate180: Image.Transpose.ROTATE_180,
        SpritePackingRotation.kSPRRotate90: Image.Transpose.ROTATE_270,
    }
    if settings.packed and settings.packingRotation in rotations:
        piece = piece.transpose(rotations[settings.packingRotation])
    width = round(sprite.m_Rect.width * scale)
    height = round(sprite.m_Rect.height * scale)
    if width <= 0 or height <= 0 or width * height > 32 * 1024 * 1024:
        raise WindowError(f"Sprite 尺寸非法:{sprite.m_Name} {(width, height)}")
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    offset = data.textureRectOffset
    canvas.paste(piece, (round(offset.x * scale), round(offset.y * scale)))
    return canvas.transpose(Image.Transpose.FLIP_TOP_BOTTOM).resize(
        (round(sprite.m_Rect.width), round(sprite.m_Rect.height)), Image.Resampling.LANCZOS
    )


def _png_bytes(image: Any) -> bytes:
    """把位图编码成 PNG。"""
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()


def _find_game_object(objects: list[Any], name: str) -> Any | None:
    """按名字找 GameObject；同名时取第一个。"""
    for obj in objects:
        if obj.type.name == "GameObject" and obj.peek_name() == name:
            return obj
    return None


def _game_name(game: Any) -> str:
    """读 GameObject 名字，读不出时返回空串。"""
    try:
        return str(game.parse_as_dict().get("m_Name", ""))
    except Exception:  # noqa: BLE001 - 名字只用于展示与路径
        return ""


def _game_active(game: Any) -> bool:
    """读 GameObject 的初始激活状态。"""
    try:
        return bool(game.parse_as_dict().get("m_IsActive", False))
    except Exception:  # noqa: BLE001 - 读不出按未激活处理
        return False


def _components(game: Any) -> list[Any]:
    """列出 GameObject 的全部组件对象。"""
    try:
        data = game.parse_as_dict()
    except Exception as exc:  # noqa: BLE001 - 结构异常时给出可读失败
        raise WindowError(f"节点 {_game_name(game)} 的组件表读不出来:{exc!r}") from exc
    return [_ref(game, value["component"]) for value in data.get("m_Component") or []]


def _transform(game: Any) -> Any | None:
    """取 GameObject 的 RectTransform 或 Transform。"""
    for component in _components(game):
        if component.type.name in {"RectTransform", "Transform"}:
            return component
    return None


def _children(game: Any) -> list[Any]:
    """按场景顺序列出子 GameObject。"""
    transform = _transform(game)
    if transform is None:
        return []
    try:
        data = transform.read_typetree()
    except Exception as exc:  # noqa: BLE001 - 子节点读不出时给出可读失败
        raise WindowError(f"节点 {_game_name(game)} 的子节点表读不出来:{exc!r}") from exc
    result: list[Any] = []
    for pointer in data.get("m_Children") or []:
        child_transform = _ref(transform, pointer)
        result.append(_ref(child_transform, child_transform.read_typetree()["m_GameObject"]))
    return result


def _props(component: Any, templates: dict[str, Any]) -> dict[str, Any]:
    """读出一个 MonoBehaviour 的字段，必要时借用同类组件的类型树。

    场景包与 Addressables 预制体包自带完整类型树，直接 ``read_typetree()`` 即可；
    客户端 ``data.unity3d`` 里没有类型树，读出来只剩 ``m_Script``。这时按脚本
    类名查角色，再用场景里同类组件的类型树重读（实测客户端 Image、TMP 均可完整
    读出 ``m_Sprite``、``m_text``）。

    Args:
        component: MonoBehaviour 对象。
        templates: ``角色 -> 类型树节点``；见 :func:`_templates`。

    Returns:
        dict: 组件字段。

    Raises:
        Exception: 既读不出也找不到模板时，把原始异常交给调用方按「跳过」处理。
    """
    try:
        return component.read_typetree()
    except Exception:
        base = component.read_typetree(check_read=False)
        kind = _class_name(component, base.get("m_Script") or {})
        node = templates.get(ROLE_BY_CLASS.get(kind, ""))
        if node is None:
            raise
        return component.read_typetree(nodes=node)


def _templates(objects: list[Any]) -> dict[str, Any]:
    """按字段指纹从场景闭包里收集可复用的类型树。

    客户端的 MonoBehaviour 没有类型树，但同一个 Unity 版本里同名字段的布局是
    一样的，因此只要拿到场景里一张 Image/TMP/裁剪组件的类型树，就能读客户端
    同类组件。类型树按角色而非类名登记，因为场景包解析脚本类名需要
    ``globalgamemanagers.assets``，本机导出不应依赖它。

    Args:
        objects: 场景与依赖包的对象表。

    Returns:
        dict: ``角色 -> TypeTreeNode``；解析不出字段的对象不登记。
    """
    templates: dict[str, Any] = {}
    for obj in objects:
        if obj.type.name != "MonoBehaviour":
            continue
        try:
            props = obj.parse_as_dict()
        except Exception:  # noqa: BLE001 - 读不出的对象不参与模板
            continue
        if len(props) <= 4:
            continue
        role = _role(props)
        node = getattr(obj.serialized_type, "node", None)
        if role and node is not None:
            templates.setdefault(role, node)
    return templates


def _role(props: dict[str, Any]) -> str:
    """按序列化字段判断组件角色。

    Args:
        props: 组件的类型树字段。

    Returns:
        str: ``image``/``text``/``rectmask``/``mask``；认不出时返回空串。
    """
    if "m_Sprite" in props:
        return "image"
    if "m_fontSize" in props:
        return "text"
    if "m_Padding" in props and "m_Softness" in props:
        return "rectmask"
    if "m_ShowMaskGraphic" in props:
        return "mask"
    return ""


def _class_name(component: Any, script: dict[str, Any]) -> str:
    """读组件对应的脚本类名（如 ``Image``、``TextMeshProUGUI``）。"""
    try:
        return str(_ref(component, script).read_typetree().get("m_ClassName", ""))
    except Exception:  # noqa: BLE001 - 类名只用于记录，读不出就留空
        return ""


def _ref(owner: Any, pointer: dict[str, Any]) -> Any:
    """把 ``m_FileID``/``m_PathID`` 引用解析成对象，支持跨包引用。"""
    from UnityPy.classes.PPtr import PPtr

    return PPtr(
        m_FileID=int(pointer.get("m_FileID", 0)),
        m_PathID=int(pointer.get("m_PathID", 0)),
        assetsfile=owner.assets_file,
    ).deref()


def _number(value: Any) -> float:
    """把 Unity 的标量转成保留三位小数的浮点数。"""
    try:
        return round(float(value), 3)
    except (TypeError, ValueError):
        return 0.0


def _degrees(z: float, w: float) -> float:
    """从四元数的 z/w 分量取绕 Z 轴的旋转角（度）。"""
    import math

    return math.degrees(2 * math.atan2(z, w))


def mask_images(fonts: dict[str, dict[str, Any]]) -> dict[str, bytes]:
    """把 ``_font_document`` 暂存的图集转成两张遮罩 PNG。

    Args:
        fonts: 字体表；每项可带 ``_masks``。

    Returns:
        dict[str, bytes]: 落盘名到 PNG 字节。
    """
    result: dict[str, bytes] = {}
    for font in fonts.values():
        masks = font.pop("_masks", None)
        if masks is None:
            continue
        fill_name, outline_name, atlas = masks
        result[fill_name] = _png_bytes(_mask(atlas, SDF_FILL_LEVEL))
        result[outline_name] = _png_bytes(_mask(atlas, SDF_OUTLINE_LEVEL))
    return result
