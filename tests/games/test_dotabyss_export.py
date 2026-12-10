"""DOTABYSS 单图导出的候选回退与失败路径测试。"""

from __future__ import annotations

from types import SimpleNamespace

from PIL import Image
import pytest

from games.dotabyss.export import PNG_MAGIC, export_images


class _Obj:
    """伪造 UnityPy 对象：类型名加读接口。"""

    def __init__(self, kind, name, image=None):
        """保存类型、对象名与位图。"""
        self.type = SimpleNamespace(name=kind)
        self._name = name
        self._image = image or Image.new("RGBA", (2, 2), (10, 20, 30, 255))

    def read(self):
        """返回带 ``m_Name`` 与 ``image`` 的对象。"""
        return SimpleNamespace(m_Name=self._name, image=self._image)


def _load(objects):
    """返回固定对象表的加载器。"""
    return lambda raw: objects


def test_export_images_prefers_same_name_texture():
    """同名 Texture2D 命中时不走回退。"""
    files, failures = export_images(
        b"raw",
        [{"key": "Assets/a/Icon_One.png", "role": "texture"}],
        loader=_load([_Obj("Texture2D", "Icon_One"), _Obj("Texture2D", "Other")]),
    )

    assert failures == []
    assert files[0][0] == "Assets/a/Icon_One.png"
    assert files[0][1] == "texture"
    assert files[0][2] == "Icon_One.png"
    assert files[0][3].startswith(PNG_MAGIC)


def test_export_images_falls_back_to_unique_texture_when_names_differ():
    """包内只有一个纹理时用它，解决对象名与资源名不一致的图标。"""
    files, failures = export_images(
        b"raw",
        [{"key": "Assets/a/Common_Icon_Copy.png", "role": "texture"}],
        loader=_load([_Obj("Texture2D", "sactx-0-2048x2048")]),
    )

    assert failures == []
    assert files[0][2] == "Common_Icon_Copy.png"


def test_export_images_prefers_same_name_sprite_over_unique_texture():
    """同名 Sprite 优先；没有同名时唯一的 Sprite 优先于唯一纹理。"""
    files, _ = export_images(
        b"raw",
        [{"key": "Assets/a/Story_S_hmr_1.png", "role": "texture"}],
        loader=_load([_Obj("Sprite", "Story_S_hmr_1"), _Obj("Texture2D", "atlas")]),
    )
    assert files[0][2] == "Story_S_hmr_1.png"

    files, _ = export_images(
        b"raw",
        [{"key": "Assets/a/Icon_Two.png", "role": "texture"}],
        loader=_load([_Obj("Sprite", "renamed"), _Obj("Texture2D", "atlas-a"), _Obj("Texture2D", "atlas-b")]),
    )
    assert files[0][2] == "Icon_Two.png"


def test_export_images_rejects_ambiguous_bundle_without_guessing():
    """多个纹理且没有同名对象时不猜，逐条记失败。"""
    files, failures = export_images(
        b"raw",
        [{"key": "Assets/a/Missing.png", "role": "texture"}],
        loader=_load([_Obj("Texture2D", "a"), _Obj("Texture2D", "b")]),
    )

    assert files == []
    assert failures == ["Assets/a/Missing.png: 没找到可用图像(纹理 2 / 精灵 0)"]


def test_export_images_reports_parse_failure_for_every_entry():
    """整包解析失败时为每个条目留下原因。"""
    def boom(raw):
        """模拟损坏包。"""
        raise ValueError("bad bundle")

    files, failures = export_images(
        b"raw",
        [
            {"key": "Assets/a/One.png", "role": "texture"},
            {"key": "Assets/a/Two.png", "role": "texture"},
        ],
        loader=boom,
    )

    assert files == []
    assert len(failures) == 2
    assert all("读取失败" in failure for failure in failures)


def test_export_images_handles_empty_entries():
    """没有图片条目时不解析包。"""
    files, failures = export_images(b"raw", [], loader=_load([]))

    assert files == []
    assert failures == []


def test_export_spine_parses_text_assets_and_matches_atlas_pages(monkeypatch):
    """Spine atlas 页按原名顺序导出，并按纹理名忽略大小写匹配。"""
    import sys

    from games.dotabyss.spine import export_spine

    class UnityObject:
        def __init__(self, kind, name, *, script=None, image=None):
            self.type = SimpleNamespace(name=kind)
            self.name = name
            self.script = script
            self.image = image

        def peek_name(self):
            return self.name

        def read(self):
            return SimpleNamespace(m_Name=self.name, m_Script=self.script, image=self.image)

    atlas = b"SpineSD.png\nsize: 2,2\n\nOther.PNG\nsize: 2,2\n"
    objects = [
        UnityObject("TextAsset", "SpineSD.atlas", script=atlas),
        UnityObject("TextAsset", "SpineSD.skel", script=b"binary-skel"),
        UnityObject("Texture2D", "spinesd", image=Image.new("RGBA", (2, 2))),
        UnityObject("Texture2D", "other", image=Image.new("RGBA", (2, 2))),
    ]
    calls = []
    monkeypatch.setitem(
        sys.modules,
        "UnityPy",
        SimpleNamespace(load=lambda *values: (calls.append(values) or SimpleNamespace(objects=objects))),
    )

    result = export_spine(b"prefab", (b"dependency",))

    assert calls == [(b"prefab", b"dependency")]
    assert result.skel == b"binary-skel"
    assert result.atlas == atlas
    assert [name for name, _data in result.images] == ["SpineSD.png", "Other.PNG"]
    assert all(data.startswith(PNG_MAGIC) for _name, data in result.images)


def test_export_spine_deduplicates_same_texture_across_bundles(monkeypatch):
    """同一页面贴图同时出现在 prefab 与 AtlasAsset 包时不得判成冲突。"""
    import sys
    from io import BytesIO

    from games.dotabyss.spine import export_spine

    class UnityObject:
        def __init__(self, kind, name, *, script=None, image=None):
            self.type = SimpleNamespace(name=kind)
            self.name = name
            self.script = script
            self.image = image

        def peek_name(self):
            return self.name

        def read(self):
            return SimpleNamespace(m_Name=self.name, m_Script=self.script, image=self.image)

    objects = [
        UnityObject("TextAsset", "SpineSD.atlas", script=b"SpineSD.png\nsize: 4,4\n"),
        UnityObject("TextAsset", "SpineSD.skel", script=b"binary-skel"),
        UnityObject("Texture2D", "SpineSD", image=Image.new("RGBA", (2, 2), (1, 2, 3, 255))),
        UnityObject("Texture2D", "SpineSD", image=Image.new("RGBA", (4, 4), (4, 5, 6, 255))),
    ]
    monkeypatch.setitem(
        sys.modules, "UnityPy", SimpleNamespace(load=lambda *args: SimpleNamespace(objects=objects))
    )

    result = export_spine(b"prefab", (b"dependency",))

    assert [name for name, _data in result.images] == ["SpineSD.png"]
    assert Image.open(BytesIO(result.images[0][1])).size == (4, 4)


def test_export_spine_reports_unmatched_atlas_page(monkeypatch):
    """多张纹理时缺失 atlas 页不得静默使用错误贴图。"""
    import sys

    from games.dotabyss.spine import SpineError, export_spine

    class UnityObject:
        def __init__(self, kind, name, script=None):
            self.type = SimpleNamespace(name=kind)
            self.name = name
            self.script = script

        def peek_name(self):
            return self.name

        def read(self):
            return SimpleNamespace(
                m_Name=self.name,
                m_Script=self.script,
                image=Image.new("RGBA", (2, 2)),
            )

    objects = [
        UnityObject("TextAsset", "SpineSD.atlas", "Missing.png\nsize: 2,2\n"),
        UnityObject("TextAsset", "SpineSD.skel", b"skel"),
        UnityObject("Texture2D", "first"),
        UnityObject("Texture2D", "second"),
    ]
    monkeypatch.setitem(
        sys.modules, "UnityPy", SimpleNamespace(load=lambda *args: SimpleNamespace(objects=objects))
    )

    with pytest.raises(SpineError, match="atlas 贴图 Missing.png 没有对应 Texture2D"):
        export_spine(b"prefab")


def test_export_spine_round_trips_surrogateescaped_binary_skel(monkeypatch):
    """TextAsset 的 surrogateescape 字符必须还原成原始 120177 字节骨架。"""
    import sys

    from games.dotabyss.spine import export_spine

    class UnityObject:
        def __init__(self, kind, name, payload=None):
            self.type = SimpleNamespace(name=kind)
            self.name = name
            self.payload = payload

        def peek_name(self):
            return self.name

        def read(self):
            if self.type.name == "TextAsset":
                return SimpleNamespace(m_Name=self.name, m_Script=self.payload)
            return SimpleNamespace(
                m_Name=self.name,
                image=Image.new("RGBA", (2, 2), (10, 20, 30, 255)),
            )

    skel_raw = b"SKEL\xff" + b"x" * (120177 - 5)
    skel_text = skel_raw.decode("utf-8", errors="surrogateescape")
    atlas_raw = b"SpineSD.png\nsize: 2,2\n" + b" " * (1732 - len(b"SpineSD.png\nsize: 2,2\n"))
    objects = [
        UnityObject("TextAsset", "SpineSD.atlas", atlas_raw.decode("utf-8")),
        UnityObject("TextAsset", "SpineSD.skel", skel_text),
        UnityObject("Texture2D", "SpineSD"),
    ]
    monkeypatch.setitem(
        sys.modules, "UnityPy", SimpleNamespace(load=lambda *args: SimpleNamespace(objects=objects))
    )

    exported = export_spine(b"prefab")

    assert len(exported.skel) == 120177
    assert exported.skel == skel_raw
    assert len(exported.atlas) == 1732


def test_export_bundle_exports_spine_skel_atlas_and_page_images(monkeypatch):
    """Spine prefab 由专用导出器导出并保持 skeleton 首文件角色。"""
    import games.dotabyss.spine as spine
    from games.dotabyss import DotabyssModule

    key = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit300101000/Prefabs/Chara300101000.prefab"
    )
    monkeypatch.setattr(
        spine,
        "export_spine",
        lambda raw, dependencies: spine.SpineExport(
            skel=b"skel", atlas=b"atlas", images=(("SpineSD.png", b"png-page"),)
        ),
    )
    module = DotabyssModule()
    module.fetch_bundle = lambda ref, **kwargs: b"dependency"
    result = module.export_bundle(b"prefab", [{
        "key": key,
        "role": "skel",
        "bundle_refs": [{"name": "prefab.bundle"}, {"name": "atlas.bundle"}],
    }])

    assert [(role, name) for _key, role, name, _data in result.files] == [
        ("skel", "Chara300101000.skel"),
        ("atlas", "Chara300101000.atlas"),
        ("texture", "SpineSD.png"),
    ]
    assert result.failures == []


def test_export_bundle_reports_spine_dependency_and_export_errors(monkeypatch):
    """Spine 闭包缺包与解析错误都留下导出失败。"""
    import games.dotabyss.spine as spine
    from games.dotabyss import DotabyssModule

    key = (
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
        "Unit300101000/Prefabs/Chara300101000.prefab"
    )
    entry = {
        "key": key,
        "role": "skel",
        "bundle_refs": [{"name": "prefab.bundle"}, {"name": "dependency.bundle"}],
    }
    module = DotabyssModule()

    def unavailable(ref, **kwargs):
        raise FileNotFoundError("bundle missing")

    module.fetch_bundle = unavailable
    dependency_failure = module.export_bundle(b"prefab", [entry])
    assert dependency_failure.files == []
    assert "依赖包 dependency.bundle 不可用" in dependency_failure.failures[0]

    module.fetch_bundle = lambda ref, **kwargs: b"dependency"

    def invalid_export(raw, dependencies):
        raise spine.SpineError("未找到 skel TextAsset")

    monkeypatch.setattr(spine, "export_spine", invalid_export)
    export_failure = module.export_bundle(b"prefab", [entry])
    assert export_failure.files == []
    assert "未找到 skel TextAsset" in export_failure.failures[0]
