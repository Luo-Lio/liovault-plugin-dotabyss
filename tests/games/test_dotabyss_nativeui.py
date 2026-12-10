"""DOTABYSS 原生窗口导出与派生改写的合成测试。"""

import hashlib
import json

import pytest

from core.library.schema import GenerationIndex, IndexEntry, LibraryFile, SourceRef

IDENTITY = {
    "schema": 1,
    "game": "dotabyss",
    "generation": "g0007",
    "source": {"asset_version": "123", "catalog_hash": "a" * 64},
    "source_mode": "official_cdn",
}


def _png(size=(2, 2)):
    """生成一张最小的合法 PNG。"""
    from io import BytesIO

    from PIL import Image

    buffer = BytesIO()
    Image.new("RGBA", size, (255, 255, 255, 255)).save(buffer, format="PNG")
    return buffer.getvalue()


def _entry(root, files):
    """写入若干文件并返回一个完整的索引条目。

    Args:
        root: 代际根目录。
        files: ``(role, 文件名, 内容)`` 列表。

    Returns:
        IndexEntry: 指向已落盘文件的条目。
    """
    records = []
    for index, (role, name, content) in enumerate(files):
        relative = f"assets/ui/{index:02d}/{name}"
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
        key="Assets/Project/LazyAssets/Scenes/Novel.unity",
        kind="ui",
        group="synthetic",
        tags=[],
        files=records,
        source_bundles=[],
        depends_on=[],
        complete=True,
        ext={},
    )


def _window_document(image="image-a.png", fill="font-a-fill.png", outline="font-a-outline.png", click=None):
    """构造派生阶段读取的窗口文档。"""
    document = {
        "schema": 1,
        "format": "dotabyss-window",
        "version": 1,
        "frame": {"width": 1920, "height": 1080},
        "messageHeight": 280.5,
        "views": {
            "message": [
                {
                    "path": "", "name": "MessageArea", "active": True,
                    "anchor": [0.0, 0.0, 1.0, 0.0], "pivot": [0.5, 0.0],
                    "position": [0.0, 0.0], "size": [0.0, 280.5],
                    "scale": [1.0, 1.0], "rotation": 0.0,
                },
                {
                    "path": "Normal/Box", "name": "Box", "active": True,
                    "anchor": [0.0, 0.0, 1.0, 0.0], "pivot": [0.5, 0.5],
                    "position": [0.0, 67.37], "size": [0.0, 504.27],
                    "scale": [1.0, 1.0], "rotation": 0.0,
                    "image": {
                        "file": image, "name": "Common_Box_Grad", "sliced": True,
                        "border": [125.0, 3.0, 3.0, 3.0], "preserveAspect": False,
                        "opacity": 1.0,
                    },
                },
            ],
        },
        "fonts": {
            "FOT-UDMarugo_SmallPr6-E SDF": {
                "size": 30.0, "ascent": 26.4, "descent": -3.6, "lineHeight": 60.0,
                "padding": 7, "width": 4096, "height": 4096,
                "fill": fill, "outline": outline,
                "glyphs": {"65": [0, 0, 20, 20, 0.0, 20.0, 25.0]},
            },
        },
    }
    if click is not None:
        document["click"] = click
    return document


def _payload(tmp_path, files, *, complete=True):
    """构造代际根与条目，调用 `_window_payload`。"""
    from games.dotabyss.module import _window_payload

    root = tmp_path / "generation"
    root.mkdir(exist_ok=True)
    entry = _entry(root, files)
    if not complete:
        entry.complete = False
    return _window_payload([entry], root, IDENTITY)


def test_glyphs_map_codepoints_and_skip_unknown_glyph():
    """字形表按键码位输出七元组，找不到字形的字符直接跳过。"""
    from games.dotabyss.nativeui import _glyphs

    glyphs = [{
        "m_Index": 3,
        "m_GlyphRect": {"m_X": 10, "m_Y": 20, "m_Width": 30, "m_Height": 40},
        "m_Metrics": {
            "m_HorizontalBearingX": -1.5,
            "m_HorizontalBearingY": 26.4,
            "m_HorizontalAdvance": 32.0,
        },
    }]
    characters = [
        {"m_Unicode": 0x3042, "m_GlyphIndex": 3},
        {"m_Unicode": 0x3044, "m_GlyphIndex": 99},
    ]

    assert _glyphs(glyphs, characters) == {"12354": [10, 20, 30, 40, -1.5, 26.4, 32.0]}
    assert _glyphs([], []) == {}
    assert _glyphs(glyphs, []) == {}


def test_tinted_multiplies_rgb_and_keeps_alpha():
    """着色只改 RGB，透明度留给播放层控制。"""
    from PIL import Image

    from games.dotabyss.nativeui import _tinted

    source = Image.new("RGBA", (1, 1), (255, 255, 255, 128))
    assert _tinted(source, (1.0, 1.0, 1.0)) is source
    tinted = _tinted(source, (0.0, 0.0, 0.0))
    assert tinted.getpixel((0, 0)) == (0, 0, 0, 128)
    half = _tinted(source, (0.416, 0.337, 0.89))
    assert half.getpixel((0, 0)) == (106, 86, 227, 128)


def test_mask_threshold_is_monotonic_and_clamped():
    """SDF 遮罩按阈值二值化，两端夹到 0 与 255。"""
    from PIL import Image

    from games.dotabyss.nativeui import SDF_FILL_LEVEL, _mask

    atlas = Image.new("RGBA", (4, 1))
    atlas.putdata([(255, 255, 255, alpha) for alpha in (0, 100, 128, 255)])
    mask = _mask(atlas, SDF_FILL_LEVEL).getchannel("A")
    values = [mask.getpixel((x, 0)) for x in range(4)]

    assert values[0] == 0
    assert values[-1] == 255
    assert values == sorted(values)
    assert 0 < values[2] < 255


def test_window_payload_rewrites_files_and_adds_identity(tmp_path):
    """派生文档把落盘名换成代际路径，并带上代际身份。"""
    document = json.dumps(_window_document(), ensure_ascii=False).encode("utf-8")
    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ])

    assert path == "ui/window.json"
    assert list(payloads) == [path]
    result = json.loads(payloads[path])
    assert result["generation"] == "g0007"
    assert result["source_mode"] == "official_cdn"
    assert result["format"] == "dotabyss-window"
    box = result["views"]["message"][1]
    assert box["image"]["file"].startswith("assets/ui/")
    assert box["image"]["file"].endswith("image-a.png")
    font = result["fonts"]["FOT-UDMarugo_SmallPr6-E SDF"]
    assert font["fill"].endswith("font-a-fill.png")
    assert font["outline"].endswith("font-a-outline.png")
    assert font["glyphs"]["65"] == [0, 0, 20, 20, 0.0, 20.0, 25.0]


def test_window_payload_returns_none_when_scene_file_is_missing(tmp_path):
    """缺 window.json 时返回空结果，播放层退回 CSS 文本框。"""
    payloads, path = _payload(tmp_path, [
        ("scene", "other.json", b"{}"),
        ("image", "image-a.png", _png()),
    ])

    assert (payloads, path) == ({}, None)


def test_window_payload_returns_none_when_entry_is_incomplete(tmp_path):
    """条目未标记完整时即使文件存在也不生成窗口文档。"""
    document = json.dumps(_window_document(), ensure_ascii=False).encode("utf-8")

    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ], complete=False)

    assert (payloads, path) == ({}, None)


def test_window_payload_returns_none_when_image_reference_is_unresolved(tmp_path):
    """文档引用的图片不在条目里时整份拒绝，不产出半个窗口。"""
    document = json.dumps(
        _window_document(image="missing.png"), ensure_ascii=False
    ).encode("utf-8")
    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ])

    assert (payloads, path) == ({}, None)


def test_window_payload_returns_none_for_broken_json(tmp_path):
    """损坏的窗口文档不能冒充可用窗口。"""
    payloads, path = _payload(tmp_path, [("scene", "window.json", b"{not json")])

    assert (payloads, path) == ({}, None)


def test_export_bundle_reports_scene_parse_failure():
    """无法解析的场景 bundle 记成导出失败，而不是静默产出空窗口。"""
    from games.dotabyss import DotabyssModule

    result = DotabyssModule().export_bundle(
        b"not-a-unity-bundle",
        [{"key": "Assets/Project/LazyAssets/Scenes/Novel.unity", "role": "scene", "bundle_refs": []}],
    )

    assert result.files == []
    assert result.failures and "剧情界面" in result.failures[0]


def test_export_bundle_reports_unavailable_dependency():
    """依赖包取不到时明确报缺件，不尝试导出缺图的窗口。"""
    from games.dotabyss import DotabyssModule

    result = DotabyssModule().export_bundle(
        b"scene",
        [{
            "key": "Assets/Project/LazyAssets/Scenes/Novel.unity",
            "role": "scene",
            "bundle_refs": [{"name": "scene.bundle"}, {"name": "dep.bundle"}],
        }],
    )

    assert result.files == []
    assert result.failures and "dep.bundle" in result.failures[0]


def test_export_window_rejects_unparsable_bundle():
    """场景字节不是 UnityFS 时给出带原因的错误。"""
    from games.dotabyss.nativeui import WindowError, export_window

    with pytest.raises(WindowError, match="bundle"):
        export_window(b"plain bytes")


def _click_spec(file="click-a.png", **changes):
    """构造一份点击特效字段。"""
    layer = {
        "name": "DotL03", "file": file, "delay": 0.05, "lifetime": 0.5,
        "size": 0.4, "scale": -2.58, "rotation": 0.785, "count": 30,
        "sizeCurve": {}, "color": {}, "fade": {},
        "shape": {"m_Scale": {"x": 1.0, "y": 1.0, "z": 1.0}},
    }
    layer.update(changes)
    return {"duration": 0.8, "pixelsPerUnit": 108.0, "layers": [layer]}


def test_window_payload_rewrites_click_files(tmp_path):
    """点击特效的落盘名同样换成代际路径。"""
    document = json.dumps(_window_document(click=_click_spec()), ensure_ascii=False).encode("utf-8")
    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "click-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ])

    result = json.loads(payloads[path])
    click = result["click"]
    assert click["duration"] == pytest.approx(0.8)
    assert click["pixelsPerUnit"] == pytest.approx(108.0)
    assert click["layers"][0]["file"].startswith("assets/ui/")
    assert click["layers"][0]["file"].endswith("click-a.png")
    assert click["layers"][0]["count"] == 30


def test_window_payload_drops_unresolved_click_layers(tmp_path):
    """贴图对不上或参数不是有限数时只丢那一层；全丢光就不写 click。"""
    click = _click_spec(file="missing.png")
    click["layers"].append(_click_spec(file="click-a.png")["layers"][0])
    document = json.dumps(_window_document(click=click), ensure_ascii=False).encode("utf-8")
    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "click-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ])
    result = json.loads(payloads[path])
    assert len(result["click"]["layers"]) == 1
    assert result["click"]["layers"][0]["file"].endswith("click-a.png")

    broken = _click_spec()
    broken["layers"][0]["lifetime"] = float("nan")
    document = json.dumps(_window_document(click=broken), ensure_ascii=False).encode("utf-8")
    payloads, path = _payload(tmp_path, [
        ("scene", "window.json", document),
        ("image", "image-a.png", _png()),
        ("image", "click-a.png", _png()),
        ("image", "font-a-fill.png", _png()),
        ("image", "font-a-outline.png", _png()),
    ])
    assert json.loads(payloads[path])["click"] is None


def test_click_layer_reads_particle_curve_and_texture():
    """粒子层导出延迟、寿命、曲线与贴图；缺贴图时跳过该层。"""
    from types import SimpleNamespace

    from games.dotabyss.nativeui import _click_layer

    class Fake:
        """只暴露导出器用到的字段。"""

        def __init__(self, kind, path_id, data):
            self.type = SimpleNamespace(name=kind)
            self.path_id = path_id
            self.data = data
            self.assets_file = SimpleNamespace(name="client")

        def parse_as_dict(self):
            """返回构造时给的数据。"""
            return self.data

    image = __import__("PIL.Image", fromlist=["Image"]).new("RGBA", (2, 2), (255, 255, 255, 255))
    texture = Fake("Texture2D", 20, {})
    texture.parse_as_object = lambda: SimpleNamespace(image=image)
    material = Fake("Material", 10, {"m_SavedProperties": {"m_TexEnvs": [
        ["_BaseMap", {"m_Texture": {"m_FileID": 0, "m_PathID": 20}}],
    ]}})

    import games.dotabyss.nativeui as native

    original = native._ref
    native._ref = lambda owner, pointer: {10: material, 20: texture}[int(pointer["m_PathID"])]
    try:
        particles = Fake("ParticleSystem", 30, {
            "startDelay": {"scalar": 0.05},
            "InitialModule": {
                "startLifetime": {"scalar": 0.5},
                "startSize": {"scalar": 0.4},
                "startRotation": {"scalar": 0.785},
                "startColor": {"maxGradient": {"m_NumColorKeys": 1, "key0": {"r": 1, "g": 1, "b": 1, "a": 1}, "ctime0": 0}},
            },
            "EmissionModule": {"m_Bursts": [{"countCurve": {"scalar": 80}}]},
            "SizeModule": {"curve": {"minMaxState": 0, "scalar": 1.0}},
            "ColorModule": {"gradient": {"maxGradient": {"m_NumAlphaKeys": 1, "key0": {"r": 1, "g": 1, "b": 1, "a": 1}, "atime0": 0}}},
            "ShapeModule": {"m_Scale": {"x": 1.0, "y": 1.0, "z": 1.0}},
        })
        renderer = Fake("ParticleSystemRenderer", 31, {"m_Materials": [{"m_FileID": 0, "m_PathID": 10}]})
        transform = Fake("Transform", 32, {"m_LocalScale": {"x": -2.58, "y": 1.0, "z": 1.0}})
        game = Fake("GameObject", 40, {})
        images = {}

        layer = _click_layer(game, particles, renderer, [transform, particles, renderer], images)

        assert layer["delay"] == pytest.approx(0.05)
        assert layer["lifetime"] == pytest.approx(0.5)
        assert layer["scale"] == pytest.approx(-2.58)
        # 单层粒子数夹到 50，避免损坏数据把播放层拖死。
        assert layer["count"] == 50
        assert layer["file"] in images

        empty = Fake("ParticleSystemRenderer", 33, {"m_Materials": []})
        assert _click_layer(game, particles, empty, [transform], images) is None
    finally:
        native._ref = original


def test_click_document_walks_touches_effect_subtree(monkeypatch):
    """只认子树里挂了粒子的 TouchEffect；同名相机节点不算。"""
    from types import SimpleNamespace

    from PIL import Image

    import games.dotabyss.nativeui as native

    objects = []

    def add(kind, path_id, data):
        item = SimpleNamespace(
            type=SimpleNamespace(name=kind),
            path_id=path_id,
            assets_file=SimpleNamespace(name="client"),
        )
        item.parse_as_dict = lambda data=data: data
        objects.append(item)
        return item

    def transform(path_id, game_id, father, children):
        return add("Transform", path_id, {
            "m_GameObject": {"m_PathID": game_id},
            "m_Father": {"m_PathID": father},
            "m_Children": [{"m_PathID": child} for child in children],
            "m_LocalScale": {"x": 1.0, "y": 1.0, "z": 1.0},
        })

    def game(path_id, name, components, transform_id, father, children):
        transform(transform_id, path_id, father, children)
        return add("GameObject", path_id, {
            "m_Name": name,
            "m_Component": [{"component": {"m_PathID": item}} for item in [transform_id, *components]],
        })

    root = game(1, "TouchEffect", [], 11, 0, [21])
    pos = game(2, "Pos", [], 21, 11, [31])
    dot = game(3, "DotL03", [32, 33], 31, 21, [])
    camera = game(4, "TouchEffect", [42], 41, 0, [])
    particles = add("ParticleSystem", 32, {
        "startDelay": {"scalar": 0.05},
        "InitialModule": {
            "startLifetime": {"scalar": 0.5},
            "startSize": {"scalar": 0.4},
            "startRotation": {"scalar": 0.785},
            "startColor": {"maxGradient": {"m_NumColorKeys": 1, "key0": {"r": 1, "g": 1, "b": 1, "a": 1}, "ctime0": 0}},
        },
        "EmissionModule": {"m_Bursts": []},
        "SizeModule": {"curve": {"minMaxState": 0, "scalar": 1.0}},
        "ColorModule": {"gradient": {"maxGradient": {"m_NumAlphaKeys": 1, "key0": {"r": 1, "g": 1, "b": 1, "a": 1}, "atime0": 0}}},
        "ShapeModule": {"m_Scale": {"x": 1.0, "y": 1.0, "z": 1.0}},
    })
    renderer = add("ParticleSystemRenderer", 33, {"m_Materials": [{"m_FileID": 0, "m_PathID": 40}]})
    texture = SimpleNamespace(parse_as_object=lambda: SimpleNamespace(image=Image.new("RGBA", (2, 2), (255, 255, 255, 255))))
    material = SimpleNamespace(parse_as_dict=lambda: {"m_SavedProperties": {"m_TexEnvs": [
        ["_BaseMap", {"m_Texture": {"m_FileID": 0, "m_PathID": 50}}],
    ]}})
    monkeypatch.setattr(native, "_ref", lambda owner, pointer: {40: material, 50: texture}[int(pointer["m_PathID"])])

    images = {}
    document = native._click_document(objects, images)

    assert [layer["name"] for layer in document["layers"]] == ["DotL03"]
    assert document["duration"] == pytest.approx(0.55)
    assert document["pixelsPerUnit"] == pytest.approx(native.CLICK_PIXELS_PER_UNIT)
    assert len(images) == 1

    # 没有 TouchEffect 祖先时整段返回 None（相机的同名节点会被父链排除）。
    assert native._click_document([camera, particles], {}) is None
    # 粒子层节点缺失时也返回 None：不会靠节点名硬凑出空特效。
    assert native._click_document([root, pos], {}) is None
