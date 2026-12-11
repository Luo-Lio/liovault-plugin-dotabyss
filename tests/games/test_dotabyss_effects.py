"""DOTABYSS 演出特效导出、派生与编译的合成测试。"""

import hashlib
import json
from types import SimpleNamespace

import pytest
from PIL import Image

from core.library.schema import IndexEntry, LibraryFile

IDENTITY = {
    "schema": 1,
    "game": "dotabyss",
    "generation": "g0020",
    "source": {"asset_version": "123", "catalog_hash": "a" * 64},
    "source_mode": "official_cdn",
}
EFFECT = "AttributeAttack/Blue/NovelEF_Demo"
KEY = "Assets/Project/LazyAssets/General/Effects/Novel/" + EFFECT + ".prefab"


def _png(size=(2, 2)):
    """生成一张最小的合法 PNG。"""
    from io import BytesIO

    buffer = BytesIO()
    Image.new("RGBA", size, (255, 255, 255, 255)).save(buffer, format="PNG")
    return buffer.getvalue()


class _Fake:
    """只暴露导出器用到的字段的 UnityPy 对象替身。"""

    def __init__(self, kind, path_id, data):
        self.type = SimpleNamespace(name=kind)
        self.path_id = path_id
        self.data = data
        self.assets_file = SimpleNamespace(name="bundle")

    def parse_as_dict(self):
        """返回构造时给的数据。"""
        return self.data


def _tree(emission=True, position=(0.0, 0.0, 0.0), scale=(1.0, 1.0, 1.0), tint=None):
    """构造一棵 ``根 → Pos → 粒子节点`` 的预制体对象树。

    Args:
        emission: 粒子层是否启用发射。
        position: ``Pos`` 节点的局部位移。
        scale: ``Pos`` 节点的局部缩放。
        tint: 粒子节点材质颜色脚本的数据；``None`` 时不挂这个组件。

    Returns:
        tuple: ``(对象表, 贴图)``。
    """
    texture = _Fake("Texture2D", 50, {})
    texture.parse_as_object = lambda: SimpleNamespace(
        image=Image.new("RGBA", (2, 2), (255, 255, 255, 255))
    )
    material = _Fake("Material", 40, {
        "m_SavedProperties": {
            "m_TexEnvs": [["_BaseMap", {"m_Texture": {"m_PathID": 50}}]],
            "m_Floats": [["_DstBlend", 1.0], ["_SrcBlend", 1.0], ["_Blend", 0.0]],
        },
    })
    particles = _Fake("ParticleSystem", 32, {
        "lengthInSec": 1.5,
        "looping": False,
        "scalingMode": 0,
        "startDelay": {"minMaxState": 0, "scalar": 0.1},
        "InitialModule": {
            "startLifetime": {"minMaxState": 0, "scalar": 0.8},
            "startSize": {"minMaxState": 0, "scalar": 1.5},
            "startSpeed": {"minMaxState": 0, "scalar": 2.0},
            "startColor": {"maxColor": {"r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0}},
        },
        "EmissionModule": {
            "enabled": emission,
            "rateOverTime": {"minMaxState": 0, "scalar": 10.0},
            "m_Bursts": [],
        },
        "ShapeModule": {"enabled": True, "m_Scale": {"x": 1.0, "y": 1.0, "z": 1.0}},
        "VelocityModule": {"enabled": False},
        "SizeModule": {"enabled": False},
        "ColorModule": {"enabled": False},
        "RotationModule": {"enabled": False},
    })
    renderer = _Fake("ParticleSystemRenderer", 33, {
        "m_Materials": [{"m_PathID": 40}],
        "m_RenderMode": 0,
    })

    def node(path_id, transform_id, name, components, father, children, local):
        transform = _Fake("Transform", transform_id, {
            "m_GameObject": {"m_PathID": path_id},
            "m_Father": {"m_PathID": father},
            "m_Children": [{"m_PathID": child} for child in children],
            "m_LocalPosition": dict(zip("xyz", local.get("position", (0.0, 0.0, 0.0)))),
            "m_LocalScale": dict(zip("xyz", local.get("scale", (1.0, 1.0, 1.0)))),
        })
        game = _Fake("GameObject", path_id, {
            "m_Name": name,
            "m_Component": [
                {"component": {"m_PathID": item}} for item in [transform_id, *components]
            ],
        })
        return [game, transform]

    objects = []
    objects += node(1, 11, "NovelEF_Demo", [], 0, [21], {})
    objects += node(2, 21, "Pos", [], 11, [31], {"position": position, "scale": scale})
    objects += node(3, 31, "BT_Light", [32, 33, *([34] if tint is not None else [])], 21, [], {})
    objects += [particles, renderer, material, texture]
    if tint is not None:
        objects.append(_Fake("MonoBehaviour", 34, tint))
    return objects, texture


def _mesh_tree():
    """构造 ``DotNovelBgGrab`` 形态的对象树：根节点只有网格与渲染器。"""
    transform = _Fake("Transform", 11, {
        "m_GameObject": {"m_PathID": 1},
        "m_Father": {"m_PathID": 0},
        "m_Children": [],
        "m_LocalPosition": {"x": 0.0, "y": 0.0, "z": 0.0},
        "m_LocalScale": {"x": 1.0, "y": 1.0, "z": 1.0},
    })
    game = _Fake("GameObject", 1, {
        "m_Name": "NovelEF_Demo",
        "m_Component": [
            {"component": {"m_PathID": 11}},
            {"component": {"m_PathID": 12}},
            {"component": {"m_PathID": 13}},
        ],
    })
    mesh_filter = _Fake("MeshFilter", 12, {})
    mesh_renderer = _Fake("MeshRenderer", 13, {"m_Enabled": 1})
    return [game, transform, mesh_filter, mesh_renderer]


def _install(monkeypatch, objects):
    """让 ``export_effect`` 读到合成对象树。

    实现在 :mod:`collector.effects`;``games.dotabyss.effects`` 只是转发,
    所以这里必须打在实现模块上,补丁才会生效。
    """
    import UnityPy

    import collector.effects as effects

    monkeypatch.setattr(UnityPy, "load", lambda *args: SimpleNamespace(objects=objects))
    lookup = {item.path_id: item for item in objects}
    monkeypatch.setattr(
        effects, "_ref", lambda owner, pointer: lookup[int(pointer["m_PathID"])]
    )


def test_export_effect_walks_layers_and_writes_textures(monkeypatch):
    """导出层参数、累积位移缩放、混合模式与贴图。"""
    from games.dotabyss.effects import export_effect

    objects, _texture = _tree(position=(1.0, 2.0, 0.0), scale=(2.0, 2.0, 2.0))
    _install(monkeypatch, objects)

    exported = export_effect(b"bundle", EFFECT)
    document = json.loads(exported.document)

    assert document["format"] == "dotabyss-effect"
    assert document["version"] == 1
    assert document["effect"] == EFFECT
    assert document["pixelsPerUnit"] == 108.0
    assert len(document["layers"]) == 1
    layer = document["layers"][0]
    assert layer["name"] == "BT_Light"
    assert layer["position"] == [1.0, 2.0, 0.0]
    assert layer["scale"] == [2.0, 2.0, 2.0]
    # 自身局部缩放与 scalingMode 一起导出：播放层据此决定尺寸吃哪一级缩放。
    assert layer["localScale"] == [1.0, 1.0, 1.0]
    assert layer["scalingMode"] == 0
    assert layer["lengthInSec"] == 1.5
    assert layer["looping"] is False
    assert layer["blend"] == "additive"
    assert layer["floats"] == {"_DstBlend": 1.0, "_SrcBlend": 1.0, "_Blend": 0.0}
    assert layer["initial"]["startSize"]["scalar"] == 1.5
    assert layer["emission"]["rateOverTime"]["scalar"] == 10.0
    assert set(dict(exported.images)) == {layer["file"]}


def test_export_effect_writes_material_tint(monkeypatch):
    """粒子节点的材质颜色脚本写进层 ``tint``,供播放层染色。"""
    from games.dotabyss.effects import export_effect

    objects, _texture = _tree(tint={
        "_mainTexColor": {"r": 1.0, "g": 0.5, "b": 0.25, "a": 0.75},
        "_emissionMapColor": {"r": 2.0, "g": 2.0, "b": 2.0, "a": 1.0},
    })
    _install(monkeypatch, objects)

    exported = export_effect(b"bundle", EFFECT)
    document = json.loads(exported.document)
    assert document["layers"][0]["tint"] == {
        "main": [1.0, 0.5, 0.25, 0.75],
        "emission": [2.0, 2.0, 2.0, 1.0],
    }


def test_export_effect_writes_placeholder_when_no_layer_emits(monkeypatch):
    """粒子全部默认不发射时导出空文档，不再记为不可导出。

    真实样本：``VariantEffect/Boss2026501/Eff_ModeChangeAura*.prefab`` 的十个
    粒子节点都开着 ``EmissionModule`` 之外的结构，但发射默认关闭，运行时由
    脚本打开。
    """
    from games.dotabyss.effects import export_effect

    objects, _texture = _tree(emission=False)
    _install(monkeypatch, objects)

    exported = export_effect(b"bundle", EFFECT)
    document = json.loads(exported.document)

    assert document["layers"] == []
    assert document["playable"] is False
    assert document["reason"] == "no-emitting-particles"
    assert document["meshes"] == []
    assert exported.images == ()


def test_export_effect_still_fails_when_emitting_layer_has_no_texture(monkeypatch):
    """有粒子在发射却一层都导不出来，说明缺材质/贴图，仍按导出失败处理。"""
    from games.dotabyss.effects import EffectEmpty, EffectError, export_effect

    objects, texture = _tree()
    _install(monkeypatch, [item for item in objects if item is not texture])

    with pytest.raises(EffectEmpty):
        export_effect(b"bundle", EFFECT)
    # 它是 EffectError 的子类，调用方可以只捕父类得到「导出失败」。
    assert issubclass(EffectEmpty, EffectError)


def test_export_effect_writes_placeholder_for_mesh_only_prefab(monkeypatch):
    """没有粒子组件、只有网格的抓屏预制体导出空文档，不再记为不可导出。"""
    from games.dotabyss.effects import export_effect

    objects = _mesh_tree()
    _install(monkeypatch, objects)

    exported = export_effect(b"bundle", EFFECT)
    document = json.loads(exported.document)

    assert document["layers"] == []
    assert document["playable"] is False
    assert document["reason"] == "no-particle-components"
    assert document["meshes"] == ["NovelEF_Demo"]
    assert exported.images == ()


def test_export_effect_rejects_missing_root(monkeypatch):
    """预制体里没有同名根节点时明确失败。"""
    from games.dotabyss.effects import EffectError, export_effect

    objects, _texture = _tree()
    _install(monkeypatch, objects)

    with pytest.raises(EffectError, match="根节点"):
        export_effect(b"bundle", "Other/NovelEF_Missing")


def test_export_effect_replaces_non_finite_values(monkeypatch):
    """坐标里出现 NaN/Infinity 时换成 0，仍写出可解析的文档。"""
    from games.dotabyss.effects import export_effect

    objects, _texture = _tree(position=(float("nan"), float("inf"), 0.0))
    _install(monkeypatch, objects)

    document = json.loads(export_effect(b"bundle", EFFECT).document)

    assert document["layers"][0]["position"] == [0.0, 0.0, 0.0]


def test_classify_marks_effect_prefabs():
    """``Effects/Novel`` 下的预制体归到 effect，用专属角色分流导出。"""
    from games.dotabyss.module import DotabyssModule

    found = DotabyssModule().classify(KEY)

    assert found is not None
    assert found["kind"] == "effect"
    assert found["section"] == "effect-novel"
    assert found["role"] == "effect"
    assert DotabyssModule().classify(
        "Assets/Project/LazyAssets/General/Effects/Novel/Readme.txt"
    ) is None


def test_export_bundle_reports_effect_parse_failure():
    """无法解析的特效包记成导出失败，而不是静默产出空文档。"""
    from games.dotabyss import DotabyssModule

    result = DotabyssModule().export_bundle(
        b"not-a-unity-bundle",
        [{"key": KEY, "role": "effect", "bundle_refs": []}],
    )

    assert result.files == []
    assert result.failures and "演出特效" in result.failures[0]


def test_export_bundle_reports_unavailable_effect_dependency():
    """依赖包取不到时不导出缺图特效。"""
    from games.dotabyss import DotabyssModule

    result = DotabyssModule().export_bundle(
        b"bundle",
        [{"key": KEY, "role": "effect", "bundle_refs": [{"name": "main"}, {"name": "dep"}]}],
    )

    assert result.files == []
    assert result.failures and "dep" in result.failures[0]


def test_export_bundle_exports_effect_without_default_emission(monkeypatch):
    """粒子默认不发射的预制体也落空文档，而不是记为不可导出。"""
    from games.dotabyss import DotabyssModule

    objects, _texture = _tree(emission=False)
    _install(monkeypatch, objects)

    result = DotabyssModule().export_bundle(
        b"bundle",
        [{"key": KEY, "role": "effect", "bundle_refs": []}],
    )

    assert result.not_exportable == []
    assert result.failures == []
    assert [item[1] for item in result.files] == ["effect"]
    assert json.loads(result.files[0][3])["playable"] is False


def test_export_bundle_marks_effect_without_texture_not_exportable(monkeypatch):
    """有粒子在发射却缺贴图，仍记为不可导出，而不是导出空壳。"""
    from games.dotabyss import DotabyssModule

    objects, texture = _tree()
    _install(monkeypatch, [item for item in objects if item is not texture])

    result = DotabyssModule().export_bundle(
        b"bundle",
        [{"key": KEY, "role": "effect", "bundle_refs": []}],
    )

    assert result.files == []
    assert result.not_exportable == [KEY]
    assert result.failures == []


def test_export_bundle_exports_mesh_only_effect(monkeypatch):
    """纯网格预制体落一份说明文档，条目有文件，代际不会因此不完整。"""
    from games.dotabyss import DotabyssModule

    _install(monkeypatch, _mesh_tree())

    result = DotabyssModule().export_bundle(
        b"bundle",
        [{"key": KEY, "role": "effect", "bundle_refs": []}],
    )

    assert result.not_exportable == []
    assert result.failures == []
    assert [role for _key, role, _name, _data in result.files] == ["effect"]


def _entry(root, files, key=KEY, kind="effect"):
    """写入若干文件并返回一个完整的索引条目。"""
    records = []
    for index, (role, name, content) in enumerate(files):
        relative = f"assets/{kind}/{index:02d}/{name}"
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        records.append(LibraryFile(
            path=relative,
            role=role,
            bytes=len(content),
            sha256=hashlib.sha256(content).hexdigest(),
        ))
    return IndexEntry(
        key=key,
        kind=kind,
        group="synthetic",
        tags=[],
        files=records,
        source_bundles=[],
        depends_on=[],
        complete=True,
        ext={},
    )


def _effect_document(layers, **changes):
    """构造派生阶段读取的特效文档。"""
    document = {
        "schema": 1,
        "format": "dotabyss-effect",
        "version": 1,
        "effect": EFFECT,
        "pixelsPerUnit": 108.0,
        "layers": layers,
    }
    document.update(changes)
    return json.dumps(document, ensure_ascii=False).encode("utf-8")


def _layer(file="image-a.png", **changes):
    """构造一层的参数。"""
    layer = {
        "name": "BT_Light",
        "file": file,
        "position": [0.0, 0.0, 0.0],
        "scale": [1.0, 1.0, 1.0],
        "lengthInSec": 1.0,
        "looping": False,
        "startDelay": {},
        "blend": "additive",
        "renderMode": 0,
    }
    layer.update(changes)
    return layer


def test_effects_payload_rewrites_files_and_indexes_by_path(tmp_path):
    """派生文档换成代际路径，并按小写特效路径建表。"""
    from games.dotabyss.module import _effects_payload

    payloads, by_effect = _effects_payload(
        [_entry(tmp_path, [
            ("effect", "NovelEF_Demo.json", _effect_document([_layer()])),
            ("image", "image-a.png", _png()),
        ])],
        tmp_path,
        IDENTITY,
    )

    effect = EFFECT.casefold()
    canonical = f"Effects/Novel/{EFFECT}".casefold()
    # 同一份文档要能被三种写法找到：旧短路径、``Effects/Novel/`` 形式、
    # 以及脚本里 dotprefabload 用的完整相对路径。
    assert set(by_effect) == {effect, canonical}
    assert by_effect[effect] == by_effect[canonical]
    document = json.loads(payloads[by_effect[canonical]])
    assert document["generation"] == "g0020"
    assert document["source_mode"] == "official_cdn"
    assert document["effect"] == f"Effects/Novel/{EFFECT}"
    assert document["layers"][0]["file"].endswith("image-a.png")
    assert document["layers"][0]["file"].startswith("assets/effect/")


def test_effects_payload_aliases_variant_effect_for_spine_skill_reference(tmp_path):
    """像素技能的 Spine 写法与 VariantEffect 资源指同一个特效。"""
    from games.dotabyss.module import _effects_payload

    key = (
        "Assets/Project/LazyAssets/General/Novel/VariantEffect/"
        "Unit100901000G/Eff_FireTornado000.prefab"
    )
    short = "Unit100901000G/Eff_FireTornado000"
    payloads, by_effect = _effects_payload(
        [_entry(
            tmp_path,
            [
                ("effect", "Eff_FireTornado000.json", _effect_document([_layer()], effect=short)),
                ("image", "image-a.png", _png()),
            ],
            key=key,
        )],
        tmp_path,
        IDENTITY,
    )

    expected = {
        "novel/varianteffect/unit100901000g/eff_firetornado000",
        short.casefold(),
        "spine/chara/unit100901000g/skill/prefabs/eff_firetornado000",
    }
    assert set(by_effect) == expected
    document = json.loads(payloads[by_effect[short.casefold()]])
    assert document["effect"] == "Novel/VariantEffect/Unit100901000G/Eff_FireTornado000"


def test_effects_payload_drops_layers_without_textures(tmp_path):
    """贴图没落盘的层丢掉；一层不剩时整份特效跳过。"""
    from games.dotabyss.module import _effects_payload

    payloads, by_effect = _effects_payload(
        [_entry(tmp_path, [
            ("effect", "NovelEF_Demo.json", _effect_document([
                _layer(file="image-a.png"),
                _layer(file="image-missing.png"),
            ])),
            ("image", "image-a.png", _png()),
        ])],
        tmp_path,
        IDENTITY,
    )

    document = json.loads(payloads[by_effect[EFFECT.casefold()]])
    assert len(document["layers"]) == 1

    empty, mapping = _effects_payload(
        [_entry(tmp_path, [
            ("effect", "NovelEF_Demo.json", _effect_document([_layer(file="away.png")])),
        ])],
        tmp_path,
        IDENTITY,
    )
    assert empty == {} and mapping == {}


def test_effects_payload_keeps_empty_playable_false_document(tmp_path):
    """导出器判定没有可发射粒子时，保留空文档供引用方编译期查表。"""
    from games.dotabyss.module import _effects_payload

    payloads, by_effect = _effects_payload(
        [_entry(tmp_path, [
            ("effect", "NovelEF_Demo.json", _effect_document([], playable=False)),
        ])],
        tmp_path,
        IDENTITY,
    )

    document = json.loads(payloads[by_effect[EFFECT.casefold()]])
    assert document["playable"] is False
    assert document["layers"] == []
    # 文档仍带代际身份，播放层据此走正常校验路径。
    assert document["generation"] == "g0020"
    assert document["effect"] == f"Effects/Novel/{EFFECT}"


def test_effects_payload_skips_unknown_format(tmp_path):
    """format 或 version 对不上的文档不进派生目录。"""
    from games.dotabyss.module import _effects_payload

    for changes in ({"format": "other"}, {"version": 2}):
        payloads, mapping = _effects_payload(
            [_entry(tmp_path, [
                ("effect", "NovelEF_Demo.json", _effect_document([_layer()], **changes)),
                ("image", "image-a.png", _png()),
            ])],
            tmp_path,
            IDENTITY,
        )
        assert payloads == {} and mapping == {}


def _compile(lines, effects, present=("effect",)):
    """编译一段只有特效命令的脚本。"""
    from games.dotabyss.module import _compile_commands

    entries = [{"key": KEY, "kind": kind, "files": []} for kind in present]
    return _compile_commands(lines, entries, None, None, None, {}, None, None, {}, effects)


def test_compile_binds_effect_path_only_for_load_and_showall():
    """``prefabloadui``/``prefabshowall`` 写派生路径；``prefabshowui`` 的 ON 不是资源。"""
    compiled = _compile(
        [
            f"prefabloadui,uieffect_0,{EFFECT}",
            "prefabshowui,uieffect_0,ON",
            f"prefabshowall,alleffect_0,{EFFECT}",
            "prefabshowui,uieffect_0,OFF",
            "prefabhideall,alleffect_0",
            "prefabdeleteui,uieffect_0",
        ],
        {EFFECT.casefold(): "effects/abc.json"},
    )

    actions = compiled["commands"]
    assert actions[0]["effect"] == "effects/abc.json"
    assert "effect" not in actions[1]
    assert actions[2]["effect"] == "effects/abc.json"
    assert "effect" not in actions[3]
    assert compiled["missing"] == set()


def test_compile_binds_dotprefabload_full_relative_path_and_spine_alias():
    """``dotprefabload`` 用完整相对路径；Spine 技能写法走 VariantEffect 别名。"""
    effects = {
        f"effects/novel/{EFFECT}".casefold(): "effects/abc.json",
        "spine/chara/unit100901000g/skill/prefabs/eff_firetornado000": "effects/variant.json",
    }

    compiled = _compile(
        [
            f"dotprefabload,ef_0,Effects/Novel/{EFFECT}",
            "dotprefabload,ef_1,Spine/Chara/Unit100901000G/Skill/Prefabs/Eff_FireTornado000",
        ],
        effects,
    )

    actions = compiled["commands"]
    assert actions[0]["effect"] == "effects/abc.json"
    assert actions[1]["effect"] == "effects/variant.json"
    assert compiled["missing"] == set()


def test_compile_reports_missing_effect_only_when_kind_is_collected():
    """同类已有导出条目时才逐条报缺件；整类没采时不刷屏。"""
    effects = {EFFECT.casefold(): "effects/abc.json"}
    known = _compile(["prefabloadui,uieffect_0,Missing/NovelEF_Nope"], effects)
    assert known["missing"] == {"演出特效:Missing/NovelEF_Nope"}

    absent = _compile(["prefabloadui,uieffect_0,Missing/NovelEF_Nope"], effects, ())
    assert absent["missing"] == set()


def test_compile_warns_on_prefab_command_without_path():
    """缺第二个参数时记警告，不静默丢掉。"""
    compiled = _compile(["prefabloadui,uieffect_0"], {})

    assert compiled["missing"] == set()
    assert any("prefabloadui" in warning for warning in compiled["warnings"])
