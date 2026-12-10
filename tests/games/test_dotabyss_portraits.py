"""DOTABYSS 立绘合成的布局、裁剪还原与失败路径测试。"""

from __future__ import annotations

import pytest

from games.dotabyss.portraits import (
    MAX_DEPTH,
    PortraitError,
    _Layout,
    _Node,
    render_portrait,
)


def _node(path_id, *, father=None, children=(), size=(100.0, 200.0), anchored=(0.0, 0.0),
          pivot=(0.5, 0.5), scale=(1.0, 1.0), anchor_min=(0.0, 0.0),
          anchor_max=(0.0, 0.0), game_object=None):
    """构造一个只含布局字段的节点。"""
    return _Node(
        game_object=path_id if game_object is None else game_object,
        father=father,
        children=tuple(children),
        anchored=anchored,
        size_delta=size,
        pivot=pivot,
        scale=scale,
        anchor_min=anchor_min,
        anchor_max=anchor_max,
    )


def test_layout_point_anchor_uses_size_delta_and_anchored_position():
    """点锚点节点尺寸取 sizeDelta，中心按锚点加 anchoredPosition 偏移。"""
    layout = _Layout({1: _node(1, size=(100.0, 200.0))})
    child = _node(
        2, father=1, size=(10.0, 20.0), anchored=(5.0, -5.0),
        anchor_min=(0.5, 0.5), anchor_max=(0.5, 0.5),
    )

    layout.nodes[2] = child

    assert layout.rect_size(2) == (10.0, 20.0)
    assert layout.world(2)[0] == (5.0, -5.0)


def test_layout_stretched_anchor_follows_parent_size():
    """拉伸锚点（min=0，max=1）时节点尺寸等于父矩形加 sizeDelta。"""
    layout = _Layout({
        1: _node(1, size=(100.0, 200.0)),
        2: _node(2, father=1, size=(0.0, 0.0), anchor_min=(0.0, 0.0), anchor_max=(1.0, 1.0)),
        3: _node(3, father=1, size=(20.0, 40.0), anchor_min=(0.0, 0.0), anchor_max=(0.5, 0.5)),
    })

    assert layout.rect_size(2) == (100.0, 200.0)
    assert layout.rect_size(3) == (70.0, 140.0)


def test_layout_pivot_and_scale_affect_center_and_drawn_size():
    """pivot 不在中心时按尺寸补偿，累计缩放同时作用于中心与绘制尺寸。"""
    layout = _Layout({
        1: _node(1, size=(100.0, 200.0), scale=(2.0, 2.0)),
        2: _node(
            2, father=1, size=(10.0, 10.0), anchored=(10.0, 0.0), pivot=(0.0, 0.0),
            anchor_min=(0.5, 0.5), anchor_max=(0.5, 0.5),
        ),
    })

    center, scale = layout.world(2)

    assert center == (30.0, 10.0)  # x: (10 + 0.5*10) * 2;y: 0.5*10*2
    assert scale == (2.0, 2.0)
    drawn_center, drawn_size = layout.drawn_rect(2)
    assert drawn_center == (30.0, 10.0)
    assert drawn_size == (20.0, 20.0)


def test_layout_detects_cycle_and_excessive_depth():
    """层级成环或过深时抛 PortraitError，不进入无限递归。"""
    cycle = _Layout({
        1: _node(1, father=2),
        2: _node(2, father=1),
    })
    with pytest.raises(PortraitError, match="成环|过深"):
        cycle.rect_size(1)

    deep: dict[int, _Node] = {}
    for path_id in range(MAX_DEPTH + 5):
        deep[path_id] = _node(path_id, father=path_id - 1 if path_id else None)
    with pytest.raises(PortraitError, match="成环|过深"):
        _Layout(deep).rect_size(MAX_DEPTH + 4)


def test_layout_is_descendant_walks_ancestors_only():
    """后代判定只看祖先链，兄弟节点与自身都不算后代。"""
    layout = _Layout({
        1: _node(1),
        2: _node(2, father=1),
        3: _node(3, father=2),
        4: _node(4, father=1),
        5: _node(5, father=None),
    })

    assert layout.is_descendant(3, 1) is True
    assert layout.is_descendant(3, 2) is True
    assert layout.is_descendant(4, 2) is False
    assert layout.is_descendant(2, 2) is False
    assert layout.is_descendant(5, 1) is False


class _FakeSprite:
    """提供 :func:`_sprite_image` 需要的最小读接口。"""

    def __init__(self, image, rect, offset):
        """保存位图、设计矩形与裁剪偏移。"""
        self.image = image
        self.rect = rect
        self.offset = offset

    def read(self):
        """返回带 ``image`` 属性的对象。"""
        from types import SimpleNamespace

        return SimpleNamespace(image=self.image)

    def read_typetree(self):
        """返回 Sprite 类型树里参与裁剪还原的字段。"""
        return {
            "m_Rect": {"width": self.rect[0], "height": self.rect[1]},
            "m_RD": {"textureRectOffset": {"x": self.offset[0], "y": self.offset[1]}},
        }


def test_sprite_image_restores_untrimmed_design_size():
    """被图集裁掉的透明边按 textureRectOffset 补回，y 轴从下往上换算。"""
    from PIL import Image

    from games.dotabyss.portraits import _sprite_image

    cropped = Image.new("RGBA", (2, 2), (255, 0, 0, 255))
    sprite = _FakeSprite(cropped, (4, 4), (1, 1))

    restored = _sprite_image(sprite)

    assert restored.size == (4, 4)
    assert restored.getpixel((1, 1)) == (255, 0, 0, 255)
    assert restored.getpixel((0, 0))[3] == 0


def test_sprite_image_rejects_inconsistent_crop_offset():
    """裁剪偏移落在设计框外时报错，不猜位置。"""
    from PIL import Image

    from games.dotabyss.portraits import _sprite_image

    sprite = _FakeSprite(Image.new("RGBA", (4, 4)), (2, 2), (3, 3))

    with pytest.raises(PortraitError, match="裁剪偏移"):
        _sprite_image(sprite)


def test_render_portrait_rejects_non_bundle_bytes():
    """非 bundle 字节转成可读的 PortraitError，由导出层记进 failures。"""
    with pytest.raises(PortraitError):
        render_portrait(b"not a unity bundle")


def test_scene_rect_flips_unity_y_axis():
    """图层左上角按「中心 - 半宽」和「-(中心 + 半高)」换算成 CSS 坐标。"""
    from games.dotabyss.portraits import scene_rect

    assert scene_rect((151.0, -526.0), (1364.0, 1477.0)) == (-531.0, -212.5)
    assert scene_rect((0.0, 0.0), (10.0, 20.0)) == (-5.0, -10.0)


def test_layer_file_name_flattens_path_and_keeps_extension():
    """图层路径拍平成单个文件名，层级仍可读。"""
    from games.dotabyss.portraits import PortraitLayer, layer_file_name

    layer = PortraitLayer(
        order=1, name="StandZoomPos/Pose/Body/FaceContent/Normal/Closed",
        x=0.0, y=0.0, width=10, height=10, active=False,
    )

    assert layer_file_name(layer) == "StandZoomPos_Pose_Body_FaceContent_Normal_Closed.png"


def test_is_body_layer_matches_only_leaf_body():
    """只有末段为 Body 的路径算整身图，Body/FaceContent 不算。"""
    from games.dotabyss.portraits import is_body_layer

    assert is_body_layer("Body") is True
    assert is_body_layer("StandZoomPos/Pose/Body") is True
    assert is_body_layer("StandZoomPos/Pose/Body/FaceContent/Normal") is False
    assert is_body_layer("BodyCopy") is False


def test_ordered_images_follows_unity_sibling_draw_order():
    """背景层与整身图是兄弟时按 m_Children 顺序画，表情层压在身体上。"""
    from games.dotabyss.portraits import _Image, _Scene, _ordered_images

    nodes = {
        1: _node(1, children=(2, 6)),
        2: _node(2, father=1, children=(3, 4, 5)),
        3: _node(3, father=2, children=(7,)),
        4: _node(4, father=2, children=(8,)),
        5: _node(5, father=2, children=(9,)),
        6: _node(6, father=1),
        7: _node(7, father=3),
        8: _node(8, father=4),
        9: _node(9, father=5),
    }
    names = {
        1: "Root", 2: "Pose", 3: "BackContent", 4: "Body", 5: "FrontContent",
        6: "SilhouettePanel", 7: "BackContent01", 8: "FaceContent", 9: "Pose01",
    }
    images = (
        _Image(name="FaceContent", active=True, sprite=1, rect=8),
        _Image(name="Body", active=True, sprite=2, rect=4),
        _Image(name="BackContent01", active=True, sprite=3, rect=7),
        _Image(name="Pose01", active=True, sprite=4, rect=9),
    )
    scene = _Scene(layout=_Layout(nodes), names=names, sprites={}, images=images)

    assert [image.name for image in _ordered_images(scene)] == [
        "BackContent01", "Body", "FaceContent", "Pose01",
    ]


def test_layer_png_metadata_round_trips(tmp_path):
    """分层图写入的 tEXt 元数据能被字节与文件两种方式读回。"""
    from PIL import Image

    from games.dotabyss.portraits import (
        PortraitLayer, _encode_layer, read_layer_metadata, read_layer_metadata_file,
    )

    layer = PortraitLayer(
        order=2, name="Pose/Body/FaceContent/Normal", x=-12.5, y=3.25,
        width=20, height=10, active=True,
    )
    data = _encode_layer(Image.new("RGBA", (20, 10)), layer)

    assert read_layer_metadata(data) == layer.document()
    target = tmp_path / "layer.png"
    target.write_bytes(data)
    assert read_layer_metadata_file(target) == layer.document()


def test_layer_metadata_missing_or_invalid_returns_none(tmp_path):
    """普通 PNG、非 PNG 与不存在文件都返回 None，不抛异常。"""
    from PIL import Image

    from games.dotabyss.portraits import read_layer_metadata, read_layer_metadata_file

    plain = tmp_path / "plain.png"
    Image.new("RGBA", (2, 2)).save(plain, format="PNG")

    assert read_layer_metadata(b"not a png") is None
    assert read_layer_metadata(b"") is None
    assert read_layer_metadata_file(plain) is None
    assert read_layer_metadata_file(tmp_path / "missing.png") is None
