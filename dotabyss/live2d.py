"""DOTABYSS 动态 CG（Live2D）导出。

DOTABYSS 的 Live2D 模型不在单个资源文件里：预制体在一个 bundle，``moc3`` 数据
在紧随其后的 ``*.asset`` 依赖包里，贴图与动画片段又挂在预制体上。这里按已确认的
结构导出四样东西，全部由本仓库自己的导出器生成，不依赖第三方项目的导出代码：

- ``model.moc3``：Cubism 模型主体，原样取出 ``MOC3`` 字节；
- ``texture_NN.png``：模型贴图（外加着色器用的 ``GrabMask``）；
- ``performance.json``：把 Unity 动画片段里的参数曲线转成播放层可直接采样的通道；
- ``materials.json``：每个绘制对象的原始混合模式、剔除与发光色。

Cubism 的 ``model3.json`` 不落盘：播放层按 moc3 与贴图即时拼清单，避免把代际
路径写死进文档。动画片段里只有绑定到 ``CubismParameter.Value`` 与
``CubismPart.Opacity`` 的曲线能驱动模型；绑定表存的是 CRC32 哈希，所以先用
「对象路径的每一段后缀」建哈希表再反查，认不出的绑定直接跳过（Unity 自己也会
忽略过期的绑定）。
"""

from __future__ import annotations

import bisect
import math
import re
import struct
import zlib
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Sequence

from core.jsonutil import compact_json_bytes

#: 派生文档格式与版本；播放层据此拒绝不认识的演出数据。
PERFORMANCE_FORMAT = "dotabyss-live2d-performance"
PERFORMANCE_VERSION = 1
PERFORMANCE_FILE = "performance.json"
MATERIALS_FILE = "materials.json"
MOC_FILE = "model.moc3"
#: 单个 moc3 的上限；现网模型约 1.6 MB，超过 16 MB 视为异常。
MAX_MOC_BYTES = 16 * 1024 * 1024
#: 单张贴图的像素上限（2048×2048 的贴图很常见）。
MAX_TEXTURE_PIXELS = 32 * 1024 * 1024
#: 单个演出片段的数量与采样上限，防止损坏资源把导出拖死。
MAX_CLIPS = 512
MAX_BINDINGS = 2000
#: 单个控制器的状态上限；现网模型 5 层、每层几个状态。
MAX_STATES = 2000
#: PPtr 的 path_id 可能以有符号形式出现，按 64 位掩码归一。
PATH_ID_MASK = 0xFFFFFFFFFFFFFFFF
#: 参数/部件曲线只认这两种属性哈希。
VALUE_HASH = zlib.crc32(b"Value")
OPACITY_HASH = zlib.crc32(b"Opacity")
#: 材质着色器白名单；不在表里的着色器说明导出规则需要更新，不能猜。
#:
#: ``Abyss/Live2DLighting`` 是受光变体（材质名 ``LightUnlit*``，混合系数与
#: ``Live2DUnlit`` 相同、发射色为 0）；播放层没有光照计算，按 unlit 播放：
#: 画面比游戏里少一层方向光，但不会露出遮罩或变色。
SHADERS = {
    "Abyss/Live2DUnlit": "unlit",
    "Abyss/Live2DLighting": "unlit",
    "Abyss/Live2DMosaicV2": "mosaic",
    # 特效层（雪、烟、闪电一类 MA_Ef_* 材质）走 MultiEffectUnlit；播放层没有
    # 这些后处理，和 mosaic 一样先隐藏，避免露出整块特效贴图盖住模型。
    "Abyss/MultiEffectUnlit": "effect",
}
#: 贴图名只接受 ``texture_NN``；其余名字是着色器辅助贴图。
TEXTURE_RE = re.compile(r"^texture_(\d+)$")
#: URP 泛光（Bloom）的默认参数。原版相机按体积叠加，没有体积时强度为 0。
BLOOM_BASELINE: dict[str, Any] = {
    "threshold": 1.0,
    "intensity": 0.0,
    "scatter": 0.7,
    "clamp": 65472.0,
    "tint": [1.0, 1.0, 1.0],
    "downscale": 0,
    "maxIterations": 6,
    "skipIterations": 1,
}
#: 会按体积权重叠加的标量参数；``tint`` 是颜色，单独处理。
BLOOM_SCALARS = ("threshold", "intensity", "scatter", "clamp")
BLOOM_INTS = ("downscale", "maxIterations", "skipIterations")


class Live2DError(Exception):
    """导出器可读的失败原因。"""


@dataclass(frozen=True)
class Live2DExport:
    """一次导出的产物。

    Attributes:
        performance: ``performance.json`` 字节。
        materials: ``materials.json`` 字节。
        moc: ``(文件名, 字节)``。
        images: 贴图 ``(文件名, PNG 字节)``，按名称排序。
    """

    performance: bytes
    materials: bytes
    moc: tuple[str, bytes]
    images: tuple[tuple[str, bytes], ...]

    @property
    def files(self) -> list[tuple[str, str, bytes]]:
        """按角色列出全部文件，顺序固定，方便测试与重采比对。"""
        items: list[tuple[str, str, bytes]] = [("model", MOC_FILE, self.moc[1])]
        items.extend(("image", name, data) for name, data in self.images)
        items.append(("document", PERFORMANCE_FILE, self.performance))
        items.append(("document", MATERIALS_FILE, self.materials))
        return items


def export_live2d(prefab: bytes, dependencies: Sequence[bytes] = ()) -> Live2DExport:
    """解析预制体与其依赖包，导出 Live2D 模型。

    Args:
        prefab: Live2D 预制体所在的 bundle 字节。
        dependencies: 预制体的依赖包字节，按闭包顺序排列；``moc3`` 通常在这里。

    Returns:
        Live2DExport: 模型、贴图、演出数据与材质参数。

    Raises:
        Live2DError: bundle 解析失败、找不到 ``MOC3`` 数据、没有可用贴图，
            或动画片段与这套骨骼对不上。

    复杂度:
        时间 O(闭包总字节 + 贴图像素 + 动画曲线数)，空间 O(闭包字节 + 贴图位图)。
    """
    import UnityPy

    try:
        env = UnityPy.load(prefab, *dependencies)
        objects = list(env.objects)
    except Exception as exc:  # noqa: BLE001 - 任何解析失败都转成可读的导出失败
        raise Live2DError(f"Live2D bundle 解析失败:{exc!r}") from exc
    if not objects:
        raise Live2DError("Live2D bundle 里没有对象")
    # 依赖包里有同 path_id 的其他对象（着色器、材质、片段），场景与材质只认
    # 预制体自己的那份，别把基线包里的同名对象当成本模型的定义。UnityPy 按
    # 载入顺序遍历，第一个对象所属的 CAB 就是预制体包。
    first_cab = next(iter(objects)).assets_file.name
    own = [obj for obj in objects if obj.assets_file.name == first_cab]

    scene = _scene(own)
    moc = _moc_bytes(objects)
    textures = _textures(own)
    if not textures:
        raise Live2DError("Live2D 模型没有 texture_NN 贴图")
    rig, defaults = _rig(own, scene)
    if not defaults:
        raise Live2DError("Live2D 预制体里没有参数或部件组件")
    animations = _animations(own, rig)
    if not animations:
        raise Live2DError("Live2D 模型没有可用的动画片段")
    controller = _animator_controller(own)

    performance = {
        "schema": 1,
        "format": PERFORMANCE_FORMAT,
        "version": PERFORMANCE_VERSION,
        "defaults": defaults,
        "animations": animations,
    }
    if controller:
        performance["controller"] = controller
    materials = _materials(own, scene, objects)
    # 后处理是可选效果：体积引用缺失或参数异常时只丢这一层，不让整模型导出失败。
    try:
        materials["postProcessing"] = _postprocess(own, scene)
    except Exception:  # noqa: BLE001 - 任何解析异常都按「没有体积」处理
        materials["postProcessing"] = {
            "version": 1,
            "colorSpace": "linear",
            "bloom": dict(BLOOM_BASELINE),
            "chromaticAberration": 0.0,
        }
    return Live2DExport(
        performance=_json_bytes(performance),
        materials=_json_bytes(materials),
        moc=(MOC_FILE, moc),
        images=tuple(sorted((name, _png(texture)) for name, texture in textures)),
    )


def _json_bytes(value: Any) -> bytes:
    """紧凑序列化，末尾补换行，便于 diff。"""
    return compact_json_bytes(value)


# --------------------------------------------------------------------------
# 场景结构
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class _Scene:
    """预制体的层级视图。

    Attributes:
        paths: 变换 path_id 到 ``A/B/C`` 形式路径的映射。
        components: GameObject path_id 到组件 path_id 列表的映射。
        names: GameObject path_id 到名字的映射。
        path_of: 组件 path_id 到所属对象路径的映射。
        active: 组件 path_id 到「自身与祖先都启用」的映射。
    """

    paths: dict[int, str]
    components: dict[int, list[int]]
    names: dict[int, str]
    path_of: dict[int, str]
    active: dict[int, bool]


def _scene(objects: list[Any]) -> _Scene:
    """把预制体摊成「组件 → 对象路径」的索引。"""
    names: dict[int, str] = {}
    components: dict[int, list[int]] = {}
    transforms: dict[int, dict[str, Any]] = {}
    enabled: dict[int, bool] = {}
    for obj in objects:
        kind = obj.type.name
        if kind == "GameObject":
            data = obj.parse_as_dict()
            names[obj.path_id] = str(data.get("m_Name", ""))
            enabled[obj.path_id] = bool(data.get("m_IsActive", 1))
            components[obj.path_id] = [
                item["component"]["m_PathID"]
                for item in data.get("m_Component") or []
                if (item.get("component") or {}).get("m_PathID")
            ]
        elif kind in ("Transform", "RectTransform"):
            data = obj.parse_as_dict()
            transforms[obj.path_id] = {
                "gameobject": (data.get("m_GameObject") or {}).get("m_PathID"),
                "father": (data.get("m_Father") or {}).get("m_PathID"),
            }
    go_transform = {item["gameobject"]: pid for pid, item in transforms.items()}
    paths: dict[int, str] = {}
    for pid in transforms:
        parts: list[str] = []
        seen: set[int] = set()
        current: int | None = pid
        while current and current in transforms and current not in seen:
            seen.add(current)
            parts.append(names.get(transforms[current]["gameobject"], ""))
            current = transforms[current]["father"]
        paths[pid] = "/".join(reversed(parts))
    # 自身与全部祖先都启用才算生效；Unity 的 Volume 组件只在自己与世界都启用时
    # 参与后处理，读体积参数时要能判断这一点。
    active_transform: dict[int, bool] = {}
    for pid in transforms:
        value = True
        current: int | None = pid
        seen = set()
        while current and current in transforms and current not in seen:
            seen.add(current)
            if not enabled.get(transforms[current]["gameobject"], True):
                value = False
                break
            current = transforms[current]["father"]
        active_transform[pid] = value
    path_of: dict[int, str] = {}
    active: dict[int, bool] = {}
    for go, component_ids in components.items():
        transform = go_transform.get(go)
        path = paths.get(transform, "") if transform else ""
        value = active_transform.get(transform, True) if transform else True
        for component in component_ids:
            path_of[component] = path
            active[component] = value
    return _Scene(
        paths=paths, components=components, names=names, path_of=path_of, active=active
    )


def _moc_bytes(objects: list[Any]) -> bytes:
    """取出 ``MOC3`` 数据；它所在的 MonoBehaviour 只存一段二进制。"""
    for obj in objects:
        if obj.type.name != "MonoBehaviour":
            continue
        data = obj.parse_as_dict()
        raw = data.get("_bytes")
        if not isinstance(raw, (bytes, bytearray, list)):
            continue
        blob = bytes(raw)
        if not blob.startswith(b"MOC3"):
            continue
        if len(blob) > MAX_MOC_BYTES:
            raise Live2DError(f"Live2D moc3 超出上限:{len(blob)} 字节")
        return blob
    raise Live2DError("找不到 MOC3 模型数据")


def _textures(objects: list[Any]) -> list[tuple[str, Any]]:
    """收集模型贴图与着色器辅助贴图。"""
    found: list[tuple[int, str, Any]] = []
    for obj in objects:
        if obj.type.name != "Texture2D":
            continue
        name = str(obj.peek_name() or "")
        match = TEXTURE_RE.fullmatch(name)
        if match:
            found.append((int(match.group(1)), name, obj))
        elif name == "GrabMask":
            found.append((-1, name, obj))
    if not found:
        return []
    result: list[tuple[str, Any]] = []
    for _, name, obj in sorted(found, key=lambda item: (item[0], item[1])):
        texture = obj.read()
        width, height = int(texture.m_Width), int(texture.m_Height)
        if width <= 0 or height <= 0 or width * height > MAX_TEXTURE_PIXELS:
            raise Live2DError(f"Live2D 贴图尺寸无效:{name} {width}x{height}")
        result.append((name + ".png", texture))
    return result


def _png(texture: Any) -> bytes:
    """把 Unity 贴图编码成 PNG。"""
    from io import BytesIO

    buffer = BytesIO()
    texture.image.save(buffer, format="PNG")
    return buffer.getvalue()


def _rig(
    objects: list[Any], scene: _Scene
) -> tuple[dict[int, tuple[str, str]], dict[str, dict[str, Any]]]:
    """建立「路径哈希 → 参数/部件」的绑定表与默认值表。

    参数与部件按组件字段区分：``Value`` 是 Cubism 参数，``Opacity`` 且带
    ``_unmanagedIndex`` 是部件，带 ``_opacityHandler`` 的是模型整体透明度。
    脚本类名需要 MonoScript 包，离线导出拿不到，所以只认字段形态。
    """
    rig: dict[int, tuple[str, str]] = {}
    defaults: dict[str, dict[str, Any]] = {}
    found: list[tuple[str, dict[str, Any]]] = []
    for obj in objects:
        if obj.type.name != "MonoBehaviour":
            continue
        path = scene.path_of.get(obj.path_id)
        if not path:
            continue
        try:
            data = obj.parse_as_dict()
        except Exception:  # noqa: BLE001 - 坏组件不影响其余绑定
            continue
        found.append((path, data))
    for path, data in sorted(found, key=lambda item: item[0]):
        name = path.rsplit("/", 1)[-1]
        if not name:
            continue
        target: str | None = None
        identifier = name
        value: float | None = None
        if "Value" in data and "_opacityHandler" not in data:
            target, value = "Parameter", _number(data.get("Value"))
        elif "_opacityHandler" in data:
            target, identifier = "ModelOpacity", "ModelOpacity"
            value = _number(data.get("Opacity"), 1.0)
        elif "Opacity" in data and "_unmanagedIndex" in data:
            target, value = "PartOpacity", _number(data.get("Opacity"))
        if target is None or value is None:
            continue
        defaults[identifier] = {"target": target, "value": value}
        parts = path.split("/")
        for start in range(len(parts)):
            rig[zlib.crc32("/".join(parts[start:]).encode("utf-8"))] = (target, identifier)
        if target == "ModelOpacity":
            # 模型根对象在动画里的路径是空串（相对 Animator 根），哈希为 0；
            # 绝对路径列表里拿不到它，得单独补一条。
            rig.setdefault(0, (target, identifier))
    return rig, dict(sorted(defaults.items()))


def _number(value: Any, fallback: float | None = None) -> float | None:
    """读有限数值；非法值返回 ``fallback``。"""
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if math.isfinite(parsed) else fallback


# --------------------------------------------------------------------------
# 动画
# --------------------------------------------------------------------------


def _animations(objects: list[Any], rig: dict[int, tuple[str, str]]) -> dict[str, dict[str, Any]]:
    """把动画片段转成参数通道表。

    只取本模型 AnimatorController 引用的片段：依赖包里还带着别的模型与通用
    表情片段，混进来会产出与这套骨骼对不上的通道。没有任何通道的片段跳过，
    属于别的骨骼或已经过期。
    """
    owned = _owned_clips(objects)
    animations: dict[str, dict[str, Any]] = {}
    for obj in objects:
        if obj.type.name != "AnimationClip":
            continue
        if owned and obj.path_id not in owned:
            continue
        if len(animations) >= MAX_CLIPS:
            raise Live2DError(f"Live2D 动画片段超过上限:{MAX_CLIPS}")
        data = obj.parse_as_dict()
        name = str(data.get("m_Name") or obj.peek_name() or "")
        if not name:
            continue
        try:
            parsed = _clip(data, rig)
        except Live2DError:
            # 控制器偶尔引用已经重烘焙过的旧片段；它的绑定表与本骨骼对不上，
            # 跳过即可，别人能用就继续导出。
            continue
        if parsed is None:
            continue
        animations[name] = parsed
    return dict(sorted(animations.items()))


def _owned_clips(objects: list[Any]) -> set[int]:
    """读 AnimatorController 的片段引用；没有控制器时返回空集合。"""
    ids: set[int] = set()
    for obj in objects:
        if obj.type.name != "AnimatorController":
            continue
        try:
            data = obj.parse_as_dict()
        except Exception:  # noqa: BLE001 - 控制器读不出来就退回全量片段
            continue
        for reference in data.get("m_AnimationClips") or []:
            path_id = (reference or {}).get("m_PathID")
            if path_id:
                ids.add(int(path_id))
    return ids


def _animator_controller(objects: list[Any]) -> dict[str, Any] | None:
    """把预制体 Animator 的控制器导成状态机描述。

    演出数据里的动画片段只是「素材」；它们怎么被播放、什么时候停、什么时候切到
    下一段，由 AnimatorController 决定。这段状态机不导出的话，播放层只能把所有
    片段当成一次性动作，等待输入时状态动作会停住，重播也会卡。

    导出结构（与播放层 ``MotionTracks`` 对应）：

    - ``states``：``<层名>.<状态名>`` → 名称、层、顺序、片段、权重、叠加、速度、
      循环，以及带退出时间的目标状态 ``next``；
    - ``actions``：小写触发名 → 目标状态键（剧本里的 ``l2dmotion`` 参数）；
    - ``initial``：每层默认状态；
    - ``transitions``：``<源>><目标>`` → 过渡时长；
    - ``anyTransitions``：任意状态 → 目标状态的过渡。

    拿不到 Animator、控制器损坏或没有状态时返回 ``None``：播放层退回「按名字
    直接播片段」的旧行为，不把模型整体判成不可用。

    Args:
        objects: 预制体自己的对象列表。

    Returns:
        dict[str, Any] | None: 控制器描述；不可用时为 ``None``。

    复杂度:
        时间 O(状态数 + 过渡数)，空间 O(状态数 + 过渡数)。
    """
    by_id = {_path_id(obj.path_id): obj for obj in objects}
    states: dict[str, dict[str, Any]] = {}
    actions: dict[str, str] = {}
    initial: list[str] = []
    transitions: dict[str, dict[str, Any]] = {}
    any_transitions: dict[str, dict[str, Any]] = {}
    for obj in objects:
        if obj.type.name != "Animator":
            continue
        try:
            data = obj.parse_as_dict()
        except Exception:  # noqa: BLE001 - 坏组件不拖垮整包导出
            continue
        owner = _resolve_reference(by_id, data.get("m_Controller"))
        if owner is None:
            continue
        try:
            owner_data = owner.parse_as_dict()
            clips, controller, names = _controller_tables(by_id, owner_data)
        except (KeyError, TypeError, ValueError):
            continue
        if not controller:
            continue
        _read_controller(
            controller,
            names,
            clips,
            states,
            actions,
            initial,
            transitions,
            any_transitions,
        )
    if not states:
        return None
    return {
        "states": dict(sorted(states.items())),
        "actions": dict(sorted(actions.items())),
        "initial": initial,
        "transitions": dict(sorted(transitions.items())),
        "anyTransitions": dict(sorted(any_transitions.items())),
    }


def _controller_tables(
    by_id: dict[int, Any], data: dict[str, Any]
) -> tuple[list[str | None], dict[str, Any], dict[int, str]]:
    """读控制器、片段名与哈希名表；``AnimatorOverrideController`` 先取基控制器。

    Args:
        by_id: path_id 到对象的映射。
        data: Animator 或 AnimatorOverrideController 的字段树。

    Returns:
        tuple: ``(片段名列表, m_Controller 字段树, 哈希名表)``；不是控制器时为空。
    """
    replacements: dict[str, Any] = {}
    if data.get("m_Clips") is not None:
        for item in data.get("m_Clips") or []:
            original = _resolve_reference(by_id, (item or {}).get("m_OriginalClip"))
            override = _resolve_reference(by_id, (item or {}).get("m_OverrideClip"))
            if original is not None and override is not None:
                replacements[_object_name(original)] = override
        base = _resolve_reference(by_id, data.get("m_Controller"))
        if base is None:
            return [], {}, {}
        data = base.parse_as_dict()
    controller = data.get("m_Controller") or {}
    names = _controller_names(data.get("m_TOS") or [])
    clips: list[str | None] = []
    for reference in data.get("m_AnimationClips") or []:
        clip = _resolve_reference(by_id, reference)
        if clip is not None:
            clip = replacements.get(_object_name(clip), clip)
        clips.append(_object_name(clip) if clip is not None else None)
    return clips, controller, names


def _read_controller(
    controller: dict[str, Any],
    names: dict[int, str],
    clips: list[str | None],
    states: dict[str, dict[str, Any]],
    actions: dict[str, str],
    initial: list[str],
    transitions: dict[str, dict[str, Any]],
    any_transitions: dict[str, dict[str, Any]],
) -> None:
    """按层读状态机，把状态、动作与过渡写进各表。

    Args:
        controller: ``m_Controller`` 字段树。
        names: 控制器里的哈希到名字表。
        clips: 控制器引用的片段名，按 ``m_ClipID`` 索引。
        states: 输出：状态键到状态描述。
        actions: 输出：小写触发名到目标状态键。
        initial: 输出：每层默认状态键。
        transitions: 输出：``源>目标`` 到过渡时长。
        any_transitions: 输出：目标状态到任意状态过渡时长。
    """
    machines = [_entry_data(item) for item in controller.get("m_StateMachineArray") or []]
    layers = [_entry_data(item) for item in controller.get("m_LayerArray") or []]
    for order, layer in enumerate(layers):
        index = int(layer.get("m_StateMachineIndex") or 0)
        if index < 0 or index >= len(machines):
            continue
        machine = machines[index]
        layer_name = names.get(int(layer.get("m_Binding") or -1), str(order))
        constants = [_entry_data(item) for item in machine.get("m_StateConstantArray") or []]
        if len(constants) > MAX_STATES:
            raise ValueError(f"Animator 状态过多:{len(constants)}")
        keys = [
            f"{layer_name}.{names.get(int(state.get('m_NameID') or 0), str(position))}"
            for position, state in enumerate(constants)
        ]
        additive = bool(
            layer.get("(int&)m_LayerBlendingMode", layer.get("m_LayerBlendingMode", 0))
        )
        for position, state in enumerate(constants):
            key = keys[position]
            name = names.get(int(state.get("m_NameID") or 0), str(position))
            clip_id = _leaf_clip_id(state)
            clip = clips[clip_id] if clip_id is not None and clip_id < len(clips) else None
            entry: dict[str, Any] = {
                "name": name,
                "layer": layer_name,
                "order": order,
                "clip": clip,
                "weight": 1.0 if order == 0 else _number(layer.get("m_DefaultWeight"), 0.0),
                "additive": additive,
                "speed": _number(state.get("m_Speed"), 1.0),
                "loop": bool(state.get("m_Loop")),
            }
            states[key] = entry
            if clip or name.endswith("Reset"):
                actions[name.lower()] = key
            for item in state.get("m_TransitionConstantArray") or []:
                transition = _entry_data(item)
                destination = int(transition.get("m_DestinationState") or 0)
                if destination < 0 or destination >= len(keys):
                    continue
                duration = {
                    "duration": _number(transition.get("m_TransitionDuration"), 0.0),
                    "fixed": bool(transition.get("m_HasFixedDuration")),
                }
                transitions[f"{key}>{keys[destination]}"] = duration
                conditions = transition.get("m_ConditionConstantArray") or []
                if transition.get("m_HasExitTime") and not conditions:
                    entry["next"] = {
                        "state": keys[destination],
                        "exit": _number(transition.get("m_ExitTime"), 1.0),
                        **duration,
                    }
                for condition in conditions:
                    trigger = names.get(int(_entry_data(condition).get("m_EventID") or 0))
                    if trigger:
                        actions[trigger.lower()] = keys[destination]
        for item in machine.get("m_AnyStateTransitionConstantArray") or []:
            transition = _entry_data(item)
            destination = int(transition.get("m_DestinationState") or 0)
            if destination < 0 or destination >= len(keys):
                continue
            any_transitions[keys[destination]] = {
                "duration": _number(transition.get("m_TransitionDuration"), 0.0),
                "fixed": bool(transition.get("m_HasFixedDuration")),
            }
            for condition in transition.get("m_ConditionConstantArray") or []:
                trigger = names.get(int(_entry_data(condition).get("m_EventID") or 0))
                if trigger:
                    actions[trigger.lower()] = keys[destination]
        default = int(machine.get("m_DefaultState") or 0)
        if 0 <= default < len(keys):
            initial.append(keys[default])


def _controller_names(entries: Iterable[Any]) -> dict[int, str]:
    """把 ``m_TOS`` 的哈希/名字对读成映射；兼容二元组与键值对象两种编码。"""
    names: dict[int, str] = {}
    for entry in entries:
        if isinstance(entry, dict):
            key = entry.get("first", entry.get("key"))
            value = entry.get("second", entry.get("value"))
        elif isinstance(entry, (list, tuple)) and len(entry) >= 2:
            key, value = entry[0], entry[1]
        else:
            continue
        if key is None or value is None:
            continue
        names[int(key)] = str(value)
    return names


def _leaf_clip_id(state: dict[str, Any]) -> int | None:
    """取状态混合树里第一个叶节点的片段编号；没有叶节点时为 ``None``。"""
    for tree in state.get("m_BlendTreeConstantArray") or []:
        for item in (_entry_data(tree).get("m_NodeArray") or []):
            node = _entry_data(item)
            if node.get("m_ChildIndices"):
                continue
            clip_id = node.get("m_ClipID")
            if clip_id is None:
                continue
            return int(clip_id)
    return None


def _entry_data(value: Any) -> dict[str, Any]:
    """取出 Unity 序列化里的 ``{"data": {...}}`` 包装；已是裸字典时原样返回。"""
    if isinstance(value, dict):
        inner = value.get("data")
        if isinstance(inner, dict):
            return inner
        return value
    return {}


def _path_id(value: Any) -> int:
    """把 Unity 的 path_id 归一成 64 位无符号整数。"""
    try:
        return int(value) & PATH_ID_MASK
    except (TypeError, ValueError):
        return 0


def _resolve_reference(by_id: dict[int, Any], reference: Any) -> Any | None:
    """按 PPtr 的 path_id 找对象；空引用或找不到时返回 ``None``。"""
    if not isinstance(reference, dict):
        return None
    path_id = reference.get("m_PathID")
    if not path_id:
        return None
    return by_id.get(_path_id(path_id))


def _object_name(obj: Any) -> str:
    """读对象名；``peek_name`` 不可用时退回字段树里的 ``m_Name``。"""
    try:
        name = obj.peek_name()
    except Exception:  # noqa: BLE001 - 没有名字的对象按空名处理
        name = None
    if name:
        return str(name)
    try:
        return str(obj.parse_as_dict().get("m_Name") or "")
    except Exception:  # noqa: BLE001 - 坏对象按空名处理
        return ""


def _clip(data: dict[str, Any], rig: dict[int, tuple[str, str]]) -> dict[str, Any] | None:
    """转换单个片段；没有任何有效通道时返回 ``None``。"""
    muscle = data.get("m_MuscleClip") or {}
    inner = ((muscle.get("m_Clip") or {}).get("data")) or {}
    streamed = inner.get("m_StreamedClip") or {}
    dense = inner.get("m_DenseClip") or {}
    constants = (inner.get("m_ConstantClip") or {}).get("data") or []
    bindings = (data.get("m_ClipBindingConstant") or {}).get("genericBindings") or []
    if len(bindings) > MAX_BINDINGS:
        raise Live2DError(f"动画片段绑定过多:{len(bindings)}")
    duration = _number(muscle.get("m_StopTime"), 0.0) - _number(muscle.get("m_StartTime"), 0.0)
    if duration is None or not math.isfinite(duration) or duration < 0 or duration > 600:
        raise Live2DError("动画片段时长无效")
    stream_count = int(streamed.get("curveCount") or 0)
    dense_count = int(dense.get("m_CurveCount") or 0)
    if len(bindings) != stream_count + dense_count + len(constants):
        raise Live2DError("动画片段绑定数量与曲线数量不一致")
    streamed_curves = _streamed(streamed.get("data") or [], stream_count)
    rate = _number(data.get("m_SampleRate"), 30.0) or 30.0
    channels: list[dict[str, Any]] = []
    for index, binding in enumerate(bindings):
        if not isinstance(binding, dict):
            continue
        target = rig.get(binding.get("path"))
        if target is None or binding.get("typeID") != 114 or binding.get("isPPtrCurve"):
            continue
        expected = VALUE_HASH if target[0] == "Parameter" else OPACITY_HASH
        if binding.get("attribute") != expected:
            continue
        channel = _channel(index, target, streamed_curves, dense, constants, stream_count, dense_count, rate)
        if channel is not None:
            channels.append(channel)
    if not channels:
        return None
    channels.sort(key=lambda item: (item["target"], item["id"]))
    return {
        "duration": duration,
        "loop": bool(muscle.get("m_LoopTime")),
        "channels": channels,
    }


def _channel(
    index: int,
    target: tuple[str, str],
    curves: list[list[tuple[float, list[float]]]],
    dense: dict[str, Any],
    constants: Iterable[Any],
    stream_count: int,
    dense_count: int,
    rate: float,
) -> dict[str, Any] | None:
    """按曲线位置取出一种编码：样条关键帧、密采样或常量。"""
    kind, identifier = target
    base = {"target": kind, "id": identifier}
    if index < stream_count:
        keys = curves[index] if index < len(curves) else []
        if not keys:
            return None
        kept = [(float(time), [float(value) for value in coefficients]) for time, coefficients in keys]
        kept = _smooth_baked(kept, rate, kind)
        return {**base, "kind": "cubic", "keys": [[time, coefficients] for time, coefficients in kept]}
    if index < stream_count + dense_count:
        values = dense.get("m_SampleArray") or []
        frames = int(dense.get("m_FrameCount") or 0)
        sample_rate = _number(dense.get("m_SampleRate"), 0.0) or 0.0
        offset = index - stream_count
        if frames <= 0 or sample_rate <= 0 or len(values) != frames * dense_count:
            raise Live2DError("密采样动画曲线无效")
        column = [float(values[frame * dense_count + offset]) for frame in range(frames)]
        if not all(math.isfinite(value) for value in column):
            raise Live2DError("动画采样包含非有限值")
        return {
            **base,
            "kind": "dense",
            "rate": sample_rate,
            "begin": _number(dense.get("m_BeginTime"), 0.0) or 0.0,
            "values": column,
        }
    constant = list(constants)[index - stream_count - dense_count]
    value = _number(constant)
    if value is None:
        raise Live2DError("动画常量无效")
    return {**base, "kind": "constant", "value": value}


def _streamed(words: Sequence[int], count: int) -> list[list[tuple[float, list[float]]]]:
    """解析 Unity 的 streamed clip：每帧一组三次曲线系数。"""
    if count <= 0:
        return []
    raw = struct.pack("<" + "I" * len(words), *[int(word) & 0xFFFFFFFF for word in words])
    curves: list[list[tuple[float, list[float]]]] = [[] for _ in range(count)]
    offset = 0
    while offset < len(raw):
        if offset + 8 > len(raw):
            raise Live2DError("动画关键帧数据不完整")
        time, keys = struct.unpack_from("<fi", raw, offset)
        offset += 8
        if keys < 0 or keys > count or offset + keys * 20 > len(raw):
            raise Live2DError("动画关键帧数量无效")
        for _ in range(keys):
            index, *coefficients = struct.unpack_from("<i4f", raw, offset)
            offset += 20
            if index < 0 or index >= count or not all(math.isfinite(value) for value in coefficients):
                raise Live2DError("动画关键帧内容无效")
            if time < 0:
                time_value = 0.0
            elif not math.isfinite(time) or time > 1e20:
                continue
            else:
                time_value = float(time)
            curves[index].append((time_value, coefficients))
    return curves


def _smooth_baked(
    keys: list[tuple[float, list[float]]], rate: float, target: str
) -> list[tuple[float, list[float]]]:
    """把逐帧烘焙的阶梯关键帧改成线性插值。

    原版把连续动作按帧烘焙成零斜率阶梯键；直接播放会在高刷屏上抖成台阶。
    只对「参数、键够多、值够散、间距正好一帧」的曲线动手，真正的曲线与
    稀疏开关保持原样。
    """
    if target != "Parameter" or not math.isfinite(rate) or rate <= 0 or len(keys) < 9:
        return keys
    sampled = [
        key for index, key in enumerate(keys) if index == len(keys) - 1 or key[0] != keys[index + 1][0]
    ]
    if len(sampled) < 9 or any(any(coefficients[:3]) for _, coefficients in sampled):
        return keys
    values = [coefficients[3] for _, coefficients in sampled]
    if len(set(values)) < 8:
        return keys
    span = max(values) - min(values)
    steps = [
        abs((after[0] - before[0]) * rate - 1) < 0.05
        for before, after in zip(sampled, sampled[1:])
    ]
    if sum(steps) < 0.8 * len(steps):
        return keys
    if any(abs(b - a) > span * 0.25 for a, b in zip(values, values[1:])):
        return keys
    result: list[tuple[float, list[float]]] = []
    for index, (time, coefficients) in enumerate(sampled):
        if index < len(steps) and steps[index]:
            delta = sampled[index + 1][0] - time
            if delta > 0:
                coefficients = [0.0, 0.0, (values[index + 1] - values[index]) / delta, values[index]]
        result.append((time, coefficients))
    return result


def sample_channel(channel: dict[str, Any], time: float) -> float:
    """按播放层口径采样一条通道；导出测试与前端实现共用同一语义。"""
    kind = channel.get("kind")
    if kind == "constant":
        return float(channel["value"])
    if kind == "dense":
        values = channel["values"]
        if not values:
            return 0.0
        frame = (time - float(channel.get("begin", 0.0))) * float(channel["rate"])
        frame = max(0.0, min(len(values) - 1, frame))
        index = math.floor(frame)
        after = min(index + 1, len(values) - 1)
        return values[index] + (values[after] - values[index]) * (frame - index)
    keys = channel.get("keys") or []
    if not keys:
        return 0.0
    times = [key[0] for key in keys]
    at = max(0, bisect.bisect_right(times, time) - 1)
    start, (a, b, c, d) = keys[at]
    delta = max(0.0, time - start)
    return ((a * delta + b) * delta + c) * delta + d


# --------------------------------------------------------------------------
# 材质
# --------------------------------------------------------------------------


def _materials(objects: list[Any], scene: _Scene, all_objects: list[Any] | None = None) -> dict[str, Any]:
    """记录每个绘制对象的原始材质参数。

    播放层默认按 Cubism 的 alpha 混合画；加色、正片叠底与马赛克遮罩要靠这份
    参数才能还原，所以即使第一阶段不启用也要先落盘。除混合模式外，每层自己的
    颜色（``_color``）也必须记下来：原版把淡化或半透明的发光层画在这个 alpha 上，
    丢了它这些层会按全强度叠加，整块画面被泛白。

    Args:
        objects: 预制体自己的对象（绘制对象、材质、Cubism 渲染器组件）。
        scene: 预制体层级索引。
        all_objects: 整个闭包的对象；着色器分散在依赖包里，需要一起查。
    """
    shaders: dict[int, str] = {}
    for obj in all_objects if all_objects is not None else objects:
        if obj.type.name != "Shader":
            continue
        # 不同包里会出现同一个 path_id 的其他着色器；先到先得，且只认读得出
        # 名字的那一份，否则会把 Live2D 材质判成未知着色器。
        name = _shader_name(obj)
        if name and obj.path_id not in shaders:
            shaders[obj.path_id] = name
    # Cubism 渲染器是挂在同一个 GameObject 上的 MonoBehaviour，颜色与贴图绑定
    # 都在它身上；先按 GameObject 收一份，画绘制对象时再取。
    owners: dict[int, dict[str, Any]] = {}
    for obj in objects:
        if obj.type.name != "MonoBehaviour":
            continue
        data = obj.parse_as_dict()
        if "_mainTexture" not in data:
            continue
        gameobject = (data.get("m_GameObject") or {}).get("m_PathID")
        if gameobject and gameobject not in owners:
            owners[gameobject] = data
    materials: dict[str, Any] = {}
    known: dict[int, str] = {}
    drawables: dict[str, Any] = {}
    for obj in objects:
        if obj.type.name != "MeshRenderer":
            continue
        data = obj.parse_as_dict()
        # 空材质槽（``m_PathID`` 为 0）在 Unity 里本来就画不出东西，也没有可映射
        # 的材质；跳过它，不要因为预制体里留了一个空槽就让整个模型导出失败。
        pointers = [item for item in data.get("m_Materials") or [] if (item or {}).get("m_PathID")]
        if not pointers:
            continue
        if len(pointers) != 1:
            raise Live2DError("Live2D 绘制对象必须只有一个材质")
        material_id = pointers[0]["m_PathID"]
        name = scene.path_of.get(obj.path_id, "")
        if material_id not in known:
            material = _material(objects, material_id, shaders, len(materials))
            known[material_id] = material["key"]
            materials[material["key"]] = material["value"]
        entry: dict[str, Any] = {"material": known[material_id]}
        renderer = owners.get((data.get("m_GameObject") or {}).get("m_PathID") or 0)
        color = (renderer or {}).get("_color")
        if isinstance(color, dict):
            entry["color"] = [_number(color.get(channel), 0.0) for channel in ("r", "g", "b", "a")]
        # 只有原版显式覆盖过的层才带这两个字段，其余沿用 Cubism 每帧给的乘色/屏色。
        for channel, flag in (
            ("multiply", "_isOverriddenDrawableMultiplyColors"),
            ("screen", "_isOverriddenDrawableScreenColors"),
        ):
            value = (renderer or {}).get("_" + channel + "Color")
            if (renderer or {}).get(flag) and isinstance(value, dict):
                entry[channel] = [_number(value.get(axis), 1.0 if channel == "multiply" else 0.0) for axis in ("r", "g", "b")]
        drawables[name] = entry
    if not drawables:
        raise Live2DError("找不到 Live2D 绘制对象")
    return {
        "schema": 1,
        "format": "dotabyss-live2d-materials",
        "version": 1,
        "materials": dict(sorted(materials.items())),
        "drawables": dict(sorted(drawables.items())),
    }


def _postprocess(
    objects: list[Any],
    scene: _Scene,
    deref: Callable[[Any, dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """导出相机后处理参数：泛光与色差。

    原版把 Bloom 与 ChromaticAberration 挂在模型的 URP Volume 上，由 R18 相机
    叠加。体积可以有多层，按 ``priority`` 从低到高、以 ``weight`` 线性混合；
    不导出这段参数，播放层只能猜一个全局泛光，画面与原版差一层柔光。

    Args:
        objects: 预制体自己的对象。
        scene: 预制体层级索引，用来判断体积组件是否启用。
        deref: PPtr 解引用函数；测试可注入，缺省用 UnityPy。

    Returns:
        dict[str, Any]: ``version``、``colorSpace``、``bloom``、
        ``chromaticAberration``；没有任何体积时返回强度为 0 的基线。

    复杂度:
        时间 O(体积数 × 组件数)，空间 O(组件数)。
    """
    resolve = deref or _pptr_deref
    volumes: list[tuple[float, float, Any]] = []
    for obj in objects:
        if obj.type.name != "MonoBehaviour" or not scene.active.get(obj.path_id, True):
            continue
        data = obj.parse_as_dict()
        pointer = data.get("sharedProfile") or {}
        if not pointer.get("m_PathID"):
            continue
        if not data.get("m_Enabled") or not data.get("m_IsGlobal"):
            continue
        weight = _finite(data.get("weight"), 0.0)
        if weight <= 0:
            continue
        try:
            profile = resolve(obj, pointer)
        except (KeyError, TypeError, ValueError, OSError):
            continue
        if profile is None:
            continue
        volumes.append((_finite(data.get("priority"), 0.0), min(1.0, weight), profile))

    # 基线的 tint 是列表，逐层叠加时要复制一份，不能改模块级常量。
    bloom: dict[str, Any] = {
        key: list(value) if isinstance(value, list) else value
        for key, value in BLOOM_BASELINE.items()
    }
    chroma = 0.0
    for _, weight, profile in sorted(volumes, key=lambda item: item[0]):
        for pointer in profile.parse_as_dict().get("components") or []:
            try:
                component = resolve(profile, pointer)
            except (KeyError, TypeError, ValueError, OSError):
                continue
            if component is None:
                continue
            data = component.parse_as_dict()
            if not data.get("active", True):
                continue
            kind = _post_component_kind(component, data)
            if kind == "chroma":
                value = _override(data, "intensity")
                if value is not None:
                    chroma += (value - chroma) * weight
            elif kind == "bloom":
                _merge_bloom(bloom, data, weight)
    return {
        "version": 1,
        "colorSpace": "linear",
        "bloom": bloom,
        "chromaticAberration": chroma,
    }


def _merge_bloom(bloom: dict[str, Any], data: dict[str, Any], weight: float) -> None:
    """把一个 Bloom 组件的覆盖值按权重叠进当前参数表。"""
    for key in BLOOM_SCALARS:
        value = _override(data, key)
        if value is None:
            continue
        bloom[key] = value if weight >= 1 else bloom[key] + (value - bloom[key]) * weight
    for key in BLOOM_INTS:
        value = _override(data, key)
        if value is None:
            continue
        bloom[key] = int(value)
    tint = data.get("tint") or {}
    if not tint.get("m_OverrideState"):
        return
    value = tint.get("m_Value") or {}
    color = [_finite(value.get(channel), None) for channel in ("r", "g", "b")]
    if any(item is None for item in color):
        return
    if weight >= 1:
        bloom["tint"] = color
    else:
        bloom["tint"] = [
            before + (after - before) * weight
            for before, after in zip(bloom["tint"], color)
        ]


def _post_component_kind(component: Any, data: dict[str, Any]) -> str:
    """判断体积组件是泛光、色差还是无关组件。

    Unity 把组件名写进 ``m_Name``，离线也能读到；读不到时才按字段形态判断，
    并要求字段组合唯一，避免把 Vignette 这类同样带 ``intensity`` 的组件当成色差。
    """
    try:
        name = str(component.peek_name() or "")
    except Exception:  # noqa: BLE001 - 名字读不出来就退回字段判断
        name = ""
    if name == "Bloom":
        return "bloom"
    if name == "ChromaticAberration":
        return "chroma"
    # 名字能读到却不认识（Vignette、ColorAdjustments 等），说明不是这两个组件；
    # 不能再用字段形态去猜，否则带 intensity 的组件会被叠进色差。
    if name:
        return ""
    if {"threshold", "tint", "scatter"} <= set(data):
        return "bloom"
    if "intensity" in data and not (
        {"color", "center", "smoothness", "threshold", "tint"} & set(data)
    ):
        return "chroma"
    return ""


def _override(data: dict[str, Any], key: str) -> float | None:
    """读一个带 ``m_OverrideState`` 的参数；未覆盖或不是有限数时返回 None。"""
    parameter = data.get(key) or {}
    if not parameter.get("m_OverrideState"):
        return None
    return _finite(parameter.get("m_Value"), None)


def _finite(value: Any, fallback: Any) -> Any:
    """把值转成有限浮点数；转换失败或非有限值时返回 ``fallback``。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    return number if math.isfinite(number) else fallback


def _pptr_deref(owner: Any, pointer: dict[str, Any]) -> Any:
    """按 PPtr 找到对象；依赖包缺失时抛 ``OSError``。"""
    from UnityPy.classes.PPtr import PPtr

    return PPtr(
        m_FileID=pointer["m_FileID"],
        m_PathID=pointer["m_PathID"],
        assetsfile=owner.assets_file,
    ).deref()


def _shader_name(obj: Any) -> str:
    """读着色器名；压缩过的着色器只有 ``m_ParsedForm``。"""
    try:
        data = obj.parse_as_dict()
    except Exception:  # noqa: BLE001 - 读不出来就按未知处理
        return ""
    form = data.get("m_ParsedForm") or {}
    return str(form.get("m_Name") or data.get("m_Name") or "")


def _material(
    objects: list[Any], material_id: int, shaders: dict[int, str], index: int
) -> dict[str, Any]:
    """读一份材质；着色器不在白名单时明确失败，不猜混合模式。"""
    source = next((obj for obj in objects if obj.path_id == material_id and obj.type.name == "Material"), None)
    if source is None:
        raise Live2DError(f"材质 {material_id} 不在依赖闭包里")
    data = source.parse_as_dict()
    shader_id = (data.get("m_Shader") or {}).get("m_PathID")
    shader = shaders.get(shader_id, "")
    if shader not in SHADERS:
        raise Live2DError(f"未知的 Live2D 材质着色器:{shader or '空'}")
    properties = data.get("m_SavedProperties") or {}
    floats = {str(name): _number(value, 0.0) for name, value in properties.get("m_Floats") or []}
    colors = {str(name): value for name, value in properties.get("m_Colors") or []}
    emission = colors.get("_EmissionMapColor") or {}
    queue = int(data.get("m_CustomRenderQueue") if data.get("m_CustomRenderQueue") is not None else -1)
    value: dict[str, Any] = {
        "name": str(data.get("m_Name") or ""),
        "shader": SHADERS[shader],
        "queue": queue if queue >= 0 else 2450,
        "blend": [
            floats.get("_SrcColor", 1.0),
            floats.get("_DstColor", 10.0),
            floats.get("_SrcAlpha", 1.0),
            floats.get("_DstAlpha", 10.0),
        ],
        "cull": floats.get("_Cull", 0.0),
        "emission": [_number(emission.get(channel), 0.0) or 0.0 for channel in ("r", "g", "b")],
    }
    if SHADERS[shader] == "mosaic":
        value["mosaic"] = {
            "size": floats.get("_grabEffectValue", 0.0),
            "offset": [floats.get("_ReUV_X", 0.0), floats.get("_ReUV_Y", 0.0)],
        }
    return {"key": f"material{index}", "value": value}
