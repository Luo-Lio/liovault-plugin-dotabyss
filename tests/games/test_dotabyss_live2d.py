"""DOTABYSS 动态 CG（Live2D）导出与派生的合成测试。"""

import hashlib
import json
from types import SimpleNamespace

import pytest

from core.library.schema import IndexEntry, LibraryFile, SourceRef
from tests.games.dotabyss_fixtures import pack_master_data, write_snapshot_files

IDENTITY = {
    "schema": 1,
    "game": "dotabyss",
    "generation": "g0007",
    "source": {"asset_version": "123", "catalog_hash": "a" * 64},
    "source_mode": "official_cdn",
}
MODEL_KEY = (
    "Assets/Project/LazyAssets/R18-Only/Novel/MainChara/hmr_10010100012/"
    "l2d_10010100012/l2d_10010100012.prefab"
)


def _png(size=(2, 2)):
    """生成一张最小的合法 PNG。"""
    from io import BytesIO

    from PIL import Image

    buffer = BytesIO()
    Image.new("RGBA", size, (255, 255, 255, 255)).save(buffer, format="PNG")
    return buffer.getvalue()


def _entry(root, files, *, key=MODEL_KEY, kind="live2d", complete=True):
    """写入若干文件并返回一个索引条目。

    Args:
        root: 代际根目录。
        files: ``(role, 文件名, 内容)`` 列表。
        key: 资源键。
        kind: 条目 kind。
        complete: 条目是否完整。

    Returns:
        IndexEntry: 指向已落盘文件的条目。
    """
    records = []
    for index, (role, name, content) in enumerate(files):
        relative = f"assets/live2d/{index:02d}/{name}"
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        records.append(
            LibraryFile(
                path=relative,
                role=role,
                bytes=len(content),
                sha256=hashlib.sha256(content).hexdigest(),
            )
        )
    return IndexEntry(
        key=key,
        kind=kind,
        group="synthetic",
        tags=[],
        files=records,
        source_bundles=[],
        depends_on=[],
        complete=complete,
        ext={},
    )


def _model_files(*names, moc=True, performance=True, textures=None):
    """构造一套模型文件列表。

    Args:
        names: 额外的贴图文件名；缺省用一张 ``texture_00.png``。
        moc: 是否带 ``model.moc3``。
        performance: 是否带 ``performance.json``。
        textures: 显式贴图列表；传空元组表示不带任何贴图。

    Returns:
        list: ``(role, 文件名, 内容)`` 列表。
    """
    chosen = tuple(names)
    if not chosen:
        chosen = ("texture_00.png",) if textures is None else tuple(textures)
    files = []
    if moc:
        files.append(("model", "model.moc3", b"MOC3\x04" + b"\x00" * 8))
    if performance:
        files.append(("document", "performance.json", b'{"schema": 1}'))
    files.append(("document", "materials.json", b'{"schema": 1}'))
    for name in chosen:
        files.append(("image", name, _png()))
    return files


def _models(root, entries):
    """调用 `_live2d_models` 并返回 ``(派生文件表, 模型表)``。"""
    from games.dotabyss.module import _live2d_models

    return _live2d_models(entries, root, IDENTITY)


def test_live2d_models_derives_document_with_generation_paths(tmp_path):
    """完整模型生成一份带代际路径的派生文档，并在目录表里登记。"""
    root = tmp_path / "generation"
    root.mkdir()
    entry = _entry(root, _model_files("texture_01.png", "texture_00.png"))

    payloads, by_id = _models(root, [entry])

    assert by_id == {"l2d_10010100012": "live2d/l2d_10010100012.json"}
    document = json.loads(payloads["live2d/l2d_10010100012.json"])
    assert document["model"] == "l2d_10010100012"
    assert document["generation"] == "g0007"
    assert document["format"] == "dotabyss-live2d"
    assert document["version"] == 1
    assert document["source_mode"] == "official_cdn"
    assert document["moc"] == "assets/live2d/00/model.moc3"
    # 贴图按文件名排序，顺序不能靠落盘顺序的偶然结果。
    assert document["textures"] == [
        "assets/live2d/04/texture_00.png",
        "assets/live2d/03/texture_01.png",
    ]
    assert document["performance"] == "assets/live2d/01/performance.json"
    assert document["grabMask"] is None


def test_live2d_models_skips_incomplete_or_partial_models(tmp_path):
    """缺 moc3、缺贴图、缺演出数据或条目不完整时都不产出半套模型。"""
    root = tmp_path / "generation"
    root.mkdir()
    entries = [
        _entry(root, _model_files(moc=False), key=MODEL_KEY.replace("10010100012", "10010100022")),
        _entry(root, _model_files(performance=False), key=MODEL_KEY.replace("10010100012", "10010100032")),
        _entry(root, _model_files(), key=MODEL_KEY.replace("10010100012", "10010100013"), complete=False),
        _entry(root, _model_files(textures=()), key=MODEL_KEY.replace("10010100012", "10010100112")),
    ]

    payloads, by_id = _models(root, entries)

    assert payloads == {}
    assert by_id == {}


def test_live2d_models_ignores_files_missing_on_disk(tmp_path):
    """索引里登记了但代际目录没有的文件不能写进派生文档。"""
    root = tmp_path / "generation"
    root.mkdir()
    entry = _entry(root, _model_files())
    (root / "assets/live2d/00/model.moc3").unlink()

    payloads, by_id = _models(root, [entry])

    assert payloads == {}
    assert by_id == {}


def _loaded_module(tmp_path):
    """用合成快照构造离线模块（只用到主数据与分类表）。"""
    from games.dotabyss import load_local_snapshot

    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, master_raw=pack_master_data()
    )
    _manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
    )
    return module


def test_classify_marks_live2d_prefab_as_model(tmp_path):
    """``l2d_<id>/l2d_<id>.prefab`` 归到 live2d，同目录的 EffectObject 不算。"""
    module = _loaded_module(tmp_path)

    found = module.classify(MODEL_KEY)

    assert found is not None
    assert found["kind"] == "live2d"
    assert found["section"] == "live2d"
    assert found["role"] == "model"
    assert module.classify(MODEL_KEY.replace("l2d_10010100012.prefab", "EffectObject.prefab")) is None


def test_compile_keeps_live2d_model_id_without_derived_path(tmp_path):
    """``l2dshow`` 只写模型 id；派生文档路径由目录表提供，不进素材路径。"""
    from games.dotabyss.module import _compile_commands

    root = tmp_path / "generation"
    root.mkdir()
    compiled = _compile_commands(
        ["l2dshow,l2d_10010100012", "l2dhide", "l2dshow,l2d_missing"],
        [],
        root,
        _loaded_module(tmp_path).master_data,
        None,
        {},
        None,
        None,
        {"l2d_10010100012": "live2d/l2d_10010100012.json"},
    )

    shows = [item for item in compiled["commands"] if item["op"] == "l2dshow"]
    assert shows[0]["model"] == "l2d_10010100012"
    assert "resource" not in shows[0]
    assert shows[1]["args"] == ["l2d_missing"]
    assert compiled["missing"] == {"动态CG:l2d_missing"}


def test_compile_rejects_l2dshow_without_model_argument(tmp_path):
    """空参数的 ``l2dshow`` 记成警告，不静默忽略。"""
    from games.dotabyss.module import _compile_commands

    root = tmp_path / "generation"
    root.mkdir()
    compiled = _compile_commands(
        ["l2dshow"], [], root, _loaded_module(tmp_path).master_data, None, {}, None, None, {}
    )

    assert compiled["missing"] == set()
    assert any("l2dshow" in warning for warning in compiled["warnings"])


class _FakeObject:
    """UnityPy 对象的最小替身：只暴露 ``_materials`` 与状态机读取用到的字段。"""

    def __init__(self, kind, path_id, data):
        from types import SimpleNamespace

        self.type = SimpleNamespace(name=kind)
        self.path_id = path_id
        self._data = data

    def parse_as_dict(self):
        """返回构造时给的字典。"""
        return self._data

    def peek_name(self):
        """返回字典里的 ``m_Name``，模拟 UnityPy 的命名对象。"""
        return self._data.get("m_Name")


def _material_doc(name, shader_path_id=1):
    """构造一份材质对象的字典。"""
    return {
        "m_Name": name,
        "m_Shader": {"m_PathID": shader_path_id},
        "m_SavedProperties": {
            "m_Floats": [["_SrcColor", 1.0], ["_DstColor", 10.0]],
            "m_Colors": [],
        },
    }


def _renderer(path_id, *material_ids):
    """构造一份 MeshRenderer 对象的字典。"""
    return {
        "m_Name": f"renderer{path_id}",
        "m_GameObject": {"m_PathID": path_id},
        "m_Materials": [{"m_PathID": material_id} for material_id in material_ids],
    }


def _cubism_renderer(gameobject, color=None, multiply=None, screen=None):
    """构造一份 Cubism 渲染器组件的字典；颜色与覆盖标记都在这个组件上。"""
    data = {
        "m_Name": f"cubism{gameobject}",
        "m_GameObject": {"m_PathID": gameobject},
        "_mainTexture": {"m_PathID": 99},
    }
    if color is not None:
        data["_color"] = dict(zip("rgba", color))
    if multiply is not None:
        data["_isOverriddenDrawableMultiplyColors"] = True
        data["_multiplyColor"] = dict(zip("rgb", multiply))
    if screen is not None:
        data["_isOverriddenDrawableScreenColors"] = True
        data["_screenColor"] = dict(zip("rgb", screen))
    return data


def _materials_of(shaders, objects, path_of):
    """用替身对象调用 ``_materials``，返回解析出的材质文档。"""
    from types import SimpleNamespace

    from games.dotabyss.live2d import _materials

    every = [
        _FakeObject("Shader", path_id, {"m_ParsedForm": {"m_Name": name}})
        for path_id, name in shaders.items()
    ]
    every.extend(objects)
    return _materials(every, SimpleNamespace(path_of=path_of))


def test_materials_maps_effect_shader_and_keeps_unknown_shader_fatal():
    """特效着色器归成 effect；认不出的着色器仍然报错，不猜混合方式。"""
    from games.dotabyss.live2d import Live2DError

    body = _FakeObject("Material", 2, _material_doc("Body"))
    effect = _FakeObject("Material", 3, _material_doc("MA_Ef_Snow", 4))
    renderers = [
        _FakeObject("MeshRenderer", 10, _renderer(10, 2)),
        _FakeObject("MeshRenderer", 11, _renderer(11, 3)),
    ]
    doc = _materials_of(
        {1: "Abyss/Live2DUnlit", 4: "Abyss/MultiEffectUnlit"},
        [body, effect, *renderers],
        {10: "Model/Body", 11: "Model/Snow"},
    )

    assert doc["materials"]["material0"]["shader"] == "unlit"
    assert doc["materials"]["material1"]["shader"] == "effect"
    assert doc["drawables"] == {
        "Model/Body": {"material": "material0"},
        "Model/Snow": {"material": "material1"},
    }

    unknown = [
        _FakeObject("Material", 2, _material_doc("Body", 9)),
        _FakeObject("MeshRenderer", 10, _renderer(10, 2)),
    ]
    with pytest.raises(Live2DError, match="未知的 Live2D 材质着色器"):
        _materials_of({9: "Abyss/NoSuchShader"}, unknown, {10: "Model/Body"})


def test_materials_skips_empty_material_slot_but_rejects_two_materials():
    """空材质槽跳过；真正的多材质绘制对象仍然报错。"""
    from games.dotabyss.live2d import Live2DError

    body = _FakeObject("Material", 2, _material_doc("Body"))
    empty = _FakeObject("MeshRenderer", 12, _renderer(12, 0))
    real = _FakeObject("MeshRenderer", 14, _renderer(14, 2))
    doc = _materials_of(
        {1: "Abyss/Live2DUnlit"}, [body, empty, real], {12: "Model/Empty", 14: "Model/Body"}
    )
    # 空槽不参与映射，正常绘制对象照旧登记。
    assert doc["drawables"] == {"Model/Body": {"material": "material0"}}

    two = _FakeObject("MeshRenderer", 13, _renderer(13, 2, 2))
    with pytest.raises(Live2DError, match="只有一个材质"):
        _materials_of({1: "Abyss/Live2DUnlit"}, [body, two], {13: "Model/Body"})


def test_materials_keeps_per_drawable_color_and_overrides():
    """每层颜色写进 drawables；没有颜色时只有材质键，旧播放层仍能读。"""
    body = _FakeObject("Material", 2, _material_doc("Body"))
    plain = _FakeObject("MeshRenderer", 10, _renderer(10, 2))
    glow = _FakeObject("MeshRenderer", 11, _renderer(11, 2))
    tinted = _FakeObject("MeshRenderer", 12, _renderer(12, 2))
    doc = _materials_of(
        {1: "Abyss/Live2DUnlit"},
        [
            body,
            plain,
            glow,
            tinted,
            _FakeObject("MonoBehaviour", 20, _cubism_renderer(10, [1.0, 1.0, 1.0, 1.0])),
            _FakeObject("MonoBehaviour", 21, _cubism_renderer(11, [1.0, 1.0, 1.0, 0.5])),
            _FakeObject(
                "MonoBehaviour", 22, _cubism_renderer(12, [0.5, 0.5, 0.5, 1.0], [1.0, 0.5, 1.0], [0.0, 0.0, 0.2])
            ),
        ],
        {10: "Model/Plain", 11: "Model/Glow", 12: "Model/Tinted"},
    )

    assert doc["drawables"]["Model/Plain"] == {
        "material": "material0",
        "color": [1.0, 1.0, 1.0, 1.0],
    }
    assert doc["drawables"]["Model/Glow"] == {
        "material": "material0",
        "color": [1.0, 1.0, 1.0, 0.5],
    }
    assert doc["drawables"]["Model/Tinted"] == {
        "material": "material0",
        "color": [0.5, 0.5, 0.5, 1.0],
        "multiply": [1.0, 0.5, 1.0],
        "screen": [0.0, 0.0, 0.2],
    }


def test_materials_without_cubism_renderer_still_exports():
    """找不到渲染器组件时只写材质键：老预制体不能因此导出失败。"""
    body = _FakeObject("Material", 2, _material_doc("Body"))
    plain = _FakeObject("MeshRenderer", 10, _renderer(10, 2))
    doc = _materials_of({1: "Abyss/Live2DUnlit"}, [body, plain], {10: "Model/Body"})

    assert doc["drawables"] == {"Model/Body": {"material": "material0"}}


#: 控制器测试用的名字表：层名、状态名与触发名。
_CONTROLLER_TOS = [
    [1, "Scene"],
    [2, "scene01"],
    [3, "scene01_loop"],
    [4, "trigger01"],
    [10, "LayerB"],
    [11, "Idle"],
    [12, "Act"],
]


def _blend_tree_state(name_id, clip_id, *, loop, transitions=()):
    """构造一个只有一个叶节点（或没有叶节点）的状态。"""
    nodes = [] if clip_id is None else [{"data": {"m_ClipID": clip_id, "m_ChildIndices": []}}]
    return {
        "m_NameID": name_id,
        "m_Speed": 1.0,
        "m_Loop": loop,
        "m_BlendTreeConstantArray": [{"data": {"m_NodeArray": nodes}}],
        "m_TransitionConstantArray": [{"data": item} for item in transitions],
    }


def _controller_objects():
    """构造 Animator + 两层的 AnimatorController + 两个片段。"""
    controller = {
        "m_LayerArray": [
            {"data": {"m_StateMachineIndex": 0, "m_Binding": 1, "m_DefaultWeight": 0.0,
                      "(int&)m_LayerBlendingMode": 0}},
            {"data": {"m_StateMachineIndex": 1, "m_Binding": 10, "m_DefaultWeight": 0.5,
                      "(int&)m_LayerBlendingMode": 1}},
        ],
        "m_StateMachineArray": [
            {"data": {
                "m_DefaultState": 0,
                "m_StateConstantArray": [
                    {"data": _blend_tree_state(
                        2, 0, loop=True,
                        transitions=[{
                            "m_DestinationState": 1,
                            "m_TransitionDuration": 0.3,
                            "m_HasFixedDuration": True,
                            "m_HasExitTime": True,
                            "m_ExitTime": 0.8,
                            "m_ConditionConstantArray": [],
                        }],
                    )},
                    {"data": _blend_tree_state(3, 1, loop=True)},
                ],
                "m_AnyStateTransitionConstantArray": [],
            }},
            {"data": {
                "m_DefaultState": 0,
                "m_StateConstantArray": [
                    {"data": _blend_tree_state(
                        11, None, loop=True,
                        transitions=[{
                            "m_DestinationState": 1,
                            "m_TransitionDuration": 0.2,
                            "m_HasFixedDuration": False,
                            "m_HasExitTime": False,
                            "m_ConditionConstantArray": [{"data": {"m_EventID": 4}}],
                        }],
                    )},
                    {"data": _blend_tree_state(12, 0, loop=False)},
                ],
                "m_AnyStateTransitionConstantArray": [{"data": {
                    "m_DestinationState": 1,
                    "m_TransitionDuration": 0.25,
                    "m_HasFixedDuration": False,
                    "m_ConditionConstantArray": [{"data": {"m_EventID": 4}}],
                }}],
            }},
        ],
    }
    return [
        _FakeObject("Animator", 100, {"m_Controller": {"m_PathID": 200}}),
        _FakeObject("AnimatorController", 200, {
            "m_TOS": _CONTROLLER_TOS,
            "m_AnimationClips": [{"m_PathID": 300}, {"m_PathID": 301}],
            "m_Controller": controller,
        }),
        _FakeObject("AnimationClip", 300, {"m_Name": "scene01"}),
        _FakeObject("AnimationClip", 301, {"m_Name": "scene01_loop"}),
    ]


def test_animator_controller_exports_layers_states_and_transitions():
    """状态机按层导出：默认状态、过渡、退出时间、权重与叠加开关都要在。"""
    from games.dotabyss.live2d import _animator_controller

    doc = _animator_controller(_controller_objects())

    assert doc is not None
    assert doc["initial"] == ["Scene.scene01", "LayerB.Idle"]

    scene = doc["states"]["Scene.scene01"]
    assert scene["clip"] == "scene01"
    assert scene["layer"] == "Scene"
    assert scene["order"] == 0
    assert scene["weight"] == 1.0
    assert scene["loop"] is True
    # 带退出时间的过渡决定场景片段何时接循环段。
    assert scene["next"] == {
        "state": "Scene.scene01_loop",
        "exit": 0.8,
        "duration": 0.3,
        "fixed": True,
    }

    layer = doc["states"]["LayerB.Act"]
    assert layer["clip"] == "scene01"
    assert layer["order"] == 1
    assert layer["weight"] == 0.5
    assert layer["additive"] is True
    assert layer["loop"] is False

    assert doc["transitions"]["Scene.scene01>Scene.scene01_loop"] == {
        "duration": 0.3,
        "fixed": True,
    }
    assert doc["anyTransitions"]["LayerB.Act"] == {"duration": 0.25, "fixed": False}
    # 触发名走小写，剧本里的 l2dmotion 参数按同一把键查。
    assert doc["actions"]["trigger01"] == "LayerB.Act"
    assert doc["actions"]["scene01"] == "Scene.scene01"


def test_animator_controller_returns_none_without_animator():
    """没有 Animator 或控制器时返回 None，让播放层退回按名播片段。"""
    from games.dotabyss.live2d import _animator_controller

    assert _animator_controller([_FakeObject("AnimationClip", 300, {"m_Name": "scene01"})]) is None
    assert _animator_controller([
        _FakeObject("Animator", 100, {"m_Controller": {"m_PathID": 404}}),
    ]) is None


def _volume_case(weight=1.0, active=True, threshold=0.8, intensity=2.0, chroma=0.2):
    """拼一份「体积 → Bloom / 色差」的对象图与解引用表。"""
    from types import SimpleNamespace

    bloom = _FakeObject("MonoBehaviour", 501, {
        "m_Name": "Bloom",
        "active": 1,
        "threshold": {"m_OverrideState": True, "m_Value": threshold},
        "intensity": {"m_OverrideState": True, "m_Value": intensity},
        "scatter": {"m_OverrideState": False, "m_Value": 0.5},
        "tint": {
            "m_OverrideState": True,
            "m_Value": {"r": 0.9, "g": 0.1, "b": 0.1, "a": 1.0},
        },
    })
    ca = _FakeObject("MonoBehaviour", 502, {
        "m_Name": "ChromaticAberration",
        "active": 1,
        "intensity": {"m_OverrideState": True, "m_Value": chroma},
    })
    vignette = _FakeObject("MonoBehaviour", 503, {
        "m_Name": "Vignette",
        "active": 1,
        "intensity": {"m_OverrideState": True, "m_Value": 0.4},
    })
    profile = _FakeObject("MonoBehaviour", 400, {
        "components": [
            {"m_FileID": 0, "m_PathID": 501},
            {"m_FileID": 0, "m_PathID": 502},
            {"m_FileID": 0, "m_PathID": 503},
        ],
    })
    volume = _FakeObject("MonoBehaviour", 100, {
        "m_Name": "Volume",
        "sharedProfile": {"m_FileID": 0, "m_PathID": 400},
        "m_Enabled": 1,
        "m_IsGlobal": 1,
        "weight": weight,
        "priority": 0,
    })
    table = {400: profile, 501: bloom, 502: ca, 503: vignette}
    scene = SimpleNamespace(active={100: active})

    def deref(owner, pointer):
        return table.get(pointer.get("m_PathID"))

    return [volume], scene, deref


def test_postprocess_reads_bloom_and_chroma_from_volume():
    """体积里的 Bloom 与色差按覆盖值导出，未覆盖的参数保持基线。"""
    from games.dotabyss.live2d import _postprocess

    objects, scene, deref = _volume_case()
    doc = _postprocess(objects, scene, deref)

    assert doc["colorSpace"] == "linear"
    assert doc["bloom"]["threshold"] == pytest.approx(0.8)
    assert doc["bloom"]["intensity"] == pytest.approx(2.0)
    assert doc["bloom"]["scatter"] == pytest.approx(0.7)
    assert doc["bloom"]["tint"] == pytest.approx([0.9, 0.1, 0.1])
    assert doc["bloom"]["maxIterations"] == 6
    assert doc["chromaticAberration"] == pytest.approx(0.2)
    # Vignette 也有 intensity，不能被当成色差叠加。
    assert doc["chromaticAberration"] < 0.25


def test_postprocess_blends_by_weight_and_skips_inactive_volumes():
    """权重 0.5 时按线性混合；未启用或权重为 0 的体积不参与。"""
    from games.dotabyss.live2d import _postprocess

    objects, scene, deref = _volume_case(weight=0.5)
    doc = _postprocess(objects, scene, deref)
    assert doc["bloom"]["intensity"] == pytest.approx(1.0)
    assert doc["bloom"]["threshold"] == pytest.approx(0.9)
    assert doc["bloom"]["tint"] == pytest.approx([0.95, 0.55, 0.55])
    assert doc["chromaticAberration"] == pytest.approx(0.1)

    objects, scene, deref = _volume_case(active=False)
    baseline = _postprocess(objects, scene, deref)
    assert baseline["bloom"]["intensity"] == 0
    assert baseline["chromaticAberration"] == 0

    objects, scene, deref = _volume_case(weight=0)
    assert _postprocess(objects, scene, deref)["bloom"]["intensity"] == 0


def test_postprocess_returns_baseline_without_volume():
    """没有体积时给强度 0 的基线，播放层据此整段跳过后期。"""
    from games.dotabyss.live2d import _postprocess

    doc = _postprocess([], SimpleNamespace(active={}), lambda owner, pointer: None)
    assert doc["bloom"]["intensity"] == 0
    assert doc["bloom"]["tint"] == [1.0, 1.0, 1.0]
    assert doc["chromaticAberration"] == 0
