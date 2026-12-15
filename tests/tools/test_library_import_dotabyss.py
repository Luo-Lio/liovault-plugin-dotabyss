"""DOTABYSS 资源包扫描与按需导入。"""

from __future__ import annotations

import hashlib
import json
import zipfile
from pathlib import Path

import pytest

from collector.pipeline import Cancelled
from core.library import schema
from core.library.manifest import read_manifest
from core.library.schema import IndexEntry, SourceRef
from core.library.writer import GenerationWriter
from games.dotabyss.module import MODULE
from tools.library_import import PackageError, run_import_task, scan_package


SOURCE = {"asset_version": "1234", "catalog_hash": "a" * 64}
CHAR1 = "100000001"
CHAR2 = "200000002"
HMN1 = "hmn_100000001001"
MEN1 = "men_100000001002"
HMR1 = "hmr_100000001101"
HMN2 = "hmn_200000002001"
MAIN = "mas_0001"
SIDE = "evs_0001"
SPRITE1 = "Assets/CharaStand/100000001_G.prefab"
SPRITE1_X = "Assets/CharaStand/100000001_X.prefab"
SPRITE2 = "Assets/CharaStand/200000002_G.prefab"
MODEL1 = "l2d_1001"
VOICE1 = "Assets/Voice/100000001.acb"
VOICE2 = "Assets/Voice/200000002.acb"
STORY_VOICE = "Assets/Voice/hmn_100000001001.acb"
BGV1 = "Assets/Bgv/hmn_100000001001.acb"
BG1 = "Assets/Bg/hmn_100000001001.png"
BG2 = "Assets/Bg/hmr_100000001101.png"
BG3 = "Assets/Bg/hmn_200000002001.png"
BG_MAIN = "Assets/Bg/mas_0001.png"
BG_SIDE = "Assets/Bg/evs_0001.png"
EFFECT = "Assets/Effect/unrelated.prefab"
UI_ENTRY = "Assets/UI/window.prefab"


def list_staging(library_root: Path) -> list[Path]:
    """列出测试库暂存区的所有内容，包括空目录。"""
    staging = library_root / ".staging"
    if not staging.exists():
        return []
    return sorted([staging, *staging.rglob("*")])


def _json(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")


def _asset(root: Path, key: str, kind: str, group: str, content: bytes) -> dict:
    digest = hashlib.sha256(content).hexdigest()
    name = key.rsplit("/", 1)[-1].replace(".prefab", ".bin")
    relative = f"assets/{kind}/{digest[:8]}/{name}"
    destination = root / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(content)
    return {
        "key": key,
        "kind": kind,
        "group": group,
        "tags": [],
        "files": [{"path": relative, "role": "text", "bytes": len(content), "sha256": digest}],
        "source_bundles": [],
        "depends_on": [],
        "complete": True,
        "ext": {},
        "closure_issues": [],
    }


def _story_entry(root: Path, key: str, dependencies: list[str] | None = None) -> dict:
    entry = _asset(root, key, "story", key, (key + " source").encode())
    entry["depends_on"] = list(dependencies or [])
    return entry


def _identity(generation: str = "g0001") -> dict:
    return {
        "schema": schema.SCHEMA,
        "game": "dotabyss",
        "generation": generation,
        "source": SOURCE,
        "source_mode": "offline_snapshot",
    }


def _story_program(root: Path, key: str, *, resource_key: str, audio: str, model: str, scene: str) -> None:
    document = {
        **_identity(),
        "commands": [
            {"resource_key": resource_key, "voice": audio, "model": model},
            {"resource": audio},
        ],
        "actors": {"s1:chara_1": {"resource_key": SPRITE1, "scene": scene}},
    }
    _json(root / "derived" / "stories" / f"{key}.json", document)


def _package(tmp_path: Path, *, as_zip: bool = False) -> tuple[Path, dict[str, dict]]:
    root = tmp_path / "package-tree"
    root.mkdir(parents=True)
    entries: dict[str, dict] = {}
    entries[SPRITE1] = _asset(root, SPRITE1, "charastand", "CharaStand100000001_G", b"sprite-one-g")
    entries[SPRITE1_X] = _asset(root, SPRITE1_X, "charastand", "CharaStand100000001_X", b"sprite-one-x")
    entries[SPRITE2] = _asset(root, SPRITE2, "charastand", "CharaStand200000002_G", b"sprite-two")
    entries[MODEL1] = _asset(root, "Assets/Live2D/1001", "live2d", MODEL1, b"model-one")
    entries[VOICE1] = _asset(root, VOICE1, "voice", f"outv_{CHAR1}", b"voice-one")
    entries[VOICE2] = _asset(root, VOICE2, "voice", f"outv_{CHAR2}", b"voice-two")
    entries[STORY_VOICE] = _asset(root, STORY_VOICE, "voice", HMN1, b"story-voice")
    entries[BGV1] = _asset(root, BGV1, "bgv", HMN1, b"story-bgv")
    entries[BG1] = _asset(root, BG1, "bg", "hmn_100000001001", b"story-background")
    entries[BG2] = _asset(root, BG2, "bg", "hmr_100000001101", b"adult-background")
    entries[BG3] = _asset(root, BG3, "bg", "hmn_200000002001", b"second-background")
    entries[BG_MAIN] = _asset(root, BG_MAIN, "bg", "mas_0001", b"main-background")
    entries[BG_SIDE] = _asset(root, BG_SIDE, "bg", "evs_0001", b"side-background")
    entries[EFFECT] = _asset(root, EFFECT, "effect", "unrelated", b"effect")
    entries[UI_ENTRY] = _asset(root, UI_ENTRY, "ui", "window", b"window-ui")
    entries[HMN1] = _story_entry(root, HMN1, [BG1, "missing-dependency"])
    entries[MEN1] = _story_entry(root, MEN1, [BG1])
    entries[HMR1] = _story_entry(root, HMR1, [BG2])
    entries[HMN2] = _story_entry(root, HMN2, [BG3])
    entries[MAIN] = _story_entry(root, MAIN, [BG_MAIN])
    entries[SIDE] = _story_entry(root, SIDE, [BG_SIDE])

    roster = [
        {
            "id": CHAR1,
            "name": "角色一",
            "art_id": CHAR1,
            "skins": [{
                "skin_id": 1,
                "art_id": CHAR1,
                "label": "常服",
                "variants": {
                    "G": {"art_id": f"{CHAR1}_G", "key": SPRITE1, "image": None,
                          "scene": "portraits/one.json", "icon": None},
                    "X": {"art_id": f"{CHAR1}_X", "key": SPRITE1_X, "image": None,
                          "scene": "portraits/one.json", "icon": None},
                },
            }],
            "live2d": [{"id": MODEL1, "path": "live2d/one.json"}],
            "voice": {"path": "voices/100000001.json", "count": 1},
        },
        {
            "id": CHAR2,
            "name": "角色二",
            "art_id": CHAR2,
            "skins": [{
                "skin_id": 2,
                "art_id": CHAR2,
                "label": "常服",
                "variants": {
                    "G": {"art_id": f"{CHAR2}_G", "key": SPRITE2, "image": None,
                          "scene": "portraits/two.json", "icon": None},
                },
            }],
            "live2d": [],
            "voice": {"path": "voices/200000002.json", "count": 1},
        },
    ]
    stories = [
        {"key": HMN1, "title": "日常剧情", "series": "chara", "character_id": CHAR1,
         "program_path": f"stories/{HMN1}.json"},
        {"key": MEN1, "title": "家庭剧情", "series": "home", "character_id": CHAR1,
         "program_path": f"stories/{MEN1}.json"},
        {"key": HMR1, "title": "酒馆剧情", "series": "tavern", "character_id": CHAR1,
         "program_path": f"stories/{HMR1}.json"},
        {"key": HMN2, "title": "第二角色剧情", "series": "chara", "character_id": CHAR2,
         "program_path": f"stories/{HMN2}.json"},
        {"key": MAIN, "title": "主线", "series": "main", "character_id": "",
         "program_path": f"stories/{MAIN}.json"},
        {"key": SIDE, "title": "支线", "series": "side", "character_id": "",
         "program_path": f"stories/{SIDE}.json"},
    ]
    catalog = {
        **_identity(),
        "characters": [
            {"id": CHAR1, "name": "角色一", "portrait_key": SPRITE1},
            {"id": CHAR2, "name": "角色二", "portrait_key": SPRITE2},
        ],
        "stories": stories,
        "roster": roster,
        "ui": "ui/window.json",
        "live2d": {MODEL1: "live2d/one.json"},
    }
    _json(root / "derived" / "catalog.json", catalog)
    _story_program(root, HMN1, resource_key=BG1,
                   audio=entries[BGV1]["files"][0]["path"], model=MODEL1,
                   scene="portraits/one.json")
    _story_program(root, MEN1, resource_key=BG1,
                   audio=entries[BGV1]["files"][0]["path"], model=MODEL1,
                   scene="portraits/one.json")
    _story_program(root, HMR1, resource_key=BG2,
                   audio=entries[BGV1]["files"][0]["path"], model=MODEL1,
                   scene="portraits/one.json")
    _story_program(root, HMN2, resource_key=BG3,
                   audio=entries[VOICE2]["files"][0]["path"], model="",
                   scene="portraits/two.json")
    _story_program(root, MAIN, resource_key=BG_MAIN,
                   audio=entries[STORY_VOICE]["files"][0]["path"], model=MODEL1,
                   scene="portraits/one.json")
    _story_program(root, SIDE, resource_key=BG_SIDE,
                   audio=entries[STORY_VOICE]["files"][0]["path"], model=MODEL1,
                   scene="portraits/one.json")
    for name in ("one", "two"):
        _json(root / "derived" / "portraits" / f"{name}.json", _identity())
    _json(root / "derived" / "live2d" / "one.json", _identity())
    _json(root / "derived" / "voices" / f"{CHAR1}.json", _identity())
    _json(root / "derived" / "voices" / f"{CHAR2}.json", _identity())
    _json(root / "derived" / "ui" / "window.json", _identity())

    index = {
        "schema": schema.SCHEMA,
        "game": "dotabyss",
        "generation": "g0001",
        "source": SOURCE,
        "entries": list(entries.values()),
    }
    _json(root / "index" / "g0001.json", index)
    (root / "liovault-package.json").write_text("{}", encoding="utf-8")

    if not as_zip:
        return root, entries
    archive = tmp_path / "dotabyss-package.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
        for path in root.rglob("*"):
            if path.is_file():
                output.write(path, ("dotabyss/" + path.relative_to(root).as_posix()))
    return archive, entries


def _active_library(root: Path) -> None:
    """写入一份仅供测试使用的本地活树与旧 catalog。"""
    writer = GenerationWriter(root, "dotabyss", "g0007")
    local_file = writer.add_raw("assets/local/old.bin", b"local", "text")
    entry = IndexEntry(
        key="local-entry", kind="other", group="local", tags=[], files=[local_file],
        source_bundles=[], depends_on=[], complete=True, ext={},
    )
    old_source = SourceRef("old-version", "b" * 64)
    old_catalog = {
        **_identity("g0007"),
        "source": old_source.to_dict(),
        "stories": [{"key": "stale_local_story", "character_id": CHAR1}],
        "characters": [],
        "roster": [],
        "ui": None,
        "live2d": {},
    }
    index = writer.write_index(old_source, [entry])
    writer.stage_derived("derived/catalog.json", json.dumps(old_catalog).encode(), "text")
    writer.verify_staging()
    writer.commit(index)
    writer.materialize_derived()


def _payload(
    package: Path, *, characters=None, story_groups=None, ui=False, delete_package=False
) -> dict:
    return {
        "action": "import",
        "game": "dotabyss",
        "package_path": str(package),
        "import_selection": {
            "characters": characters or [],
            "story_groups": story_groups or [],
            "ui": ui,
        },
        "delete_package": delete_package,
    }


def _run(root: Path, payload: dict, **kwargs) -> str:
    return run_import_task(library_root=root, payload=payload, module=MODULE, **kwargs)


@pytest.mark.parametrize("as_zip,kind", [(False, "directory"), (True, "zip")])
def test_scan_reports_available_categories_and_package_kind(tmp_path, as_zip, kind):
    package, _entries = _package(tmp_path, as_zip=as_zip)

    document = scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)

    assert document["ok"] is True
    assert document["kind"] == kind
    assert document["generation"] == "g0001"
    assert document["source"] == SOURCE
    assert document["entryCount"] == 21
    assert document["catalog"] == {"characters": 2, "stories": 6, "roster": 2}
    characters = {item["id"]: item for item in document["characters"]}
    assert characters[CHAR1]["categories"] == ["sprites", "voice", "story", "r18"]
    assert characters[CHAR1]["stories"] == 3
    assert characters[CHAR2]["categories"] == ["sprites", "voice", "story"]
    assert characters[CHAR2]["stories"] == 1
    assert document["storyGroups"] == [
        {"id": "main", "label": "主线剧情", "count": 1},
        {"id": "side", "label": "支线剧情", "count": 1},
    ]
    assert document["ui"] is True
    assert document["localVersion"] == ""
    assert document["sameVersion"] is False


def test_scan_shows_story_for_hmr_only_character(tmp_path):
    package, _entries = _package(tmp_path)
    catalog_path = package / "derived" / "catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    catalog["stories"] = [
        story for story in catalog["stories"] if story["key"] not in {HMN1, MEN1}
    ]
    _json(catalog_path, catalog)
    index_path = package / "index" / "g0001.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    index["entries"] = [
        entry for entry in index["entries"] if entry["key"] not in {HMN1, MEN1}
    ]
    _json(index_path, index)
    (package / "derived" / "stories" / f"{HMN1}.json").unlink()
    (package / "derived" / "stories" / f"{MEN1}.json").unlink()

    document = scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)

    character = next(item for item in document["characters"] if item["id"] == CHAR1)
    assert "story" in character["categories"]
    assert "r18" in character["categories"]
    assert character["stories"] == 1


def test_scan_falls_back_to_story_key_prefixes_when_series_is_missing(tmp_path):
    package, _entries = _package(tmp_path)
    catalog_path = package / "derived" / "catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    for story in catalog["stories"]:
        story.pop("series", None)
    _json(catalog_path, catalog)

    document = scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)

    characters = {item["id"]: item for item in document["characters"]}
    assert characters[CHAR1]["stories"] == 3
    assert characters[CHAR1]["categories"][-2:] == ["story", "r18"]
    assert document["storyGroups"] == [
        {"id": "main", "label": "主线剧情", "count": 1},
        {"id": "side", "label": "支线剧情", "count": 1},
    ]


def test_scan_story_group_counts_require_index_entry_and_program(tmp_path):
    package, _entries = _package(tmp_path)
    index_path = package / "index" / "g0001.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    index["entries"] = [entry for entry in index["entries"] if entry["key"] != MAIN]
    _json(index_path, index)
    (package / "derived" / "stories" / f"{SIDE}.json").unlink()

    document = scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)

    assert document["storyGroups"] == [
        {"id": "main", "label": "主线剧情", "count": 0},
        {"id": "side", "label": "支线剧情", "count": 0},
    ]


def test_import_main_story_group_does_not_include_other_stories_or_ui(tmp_path):
    package, _entries = _package(tmp_path)

    generation = _run(
        tmp_path / "library", _payload(package, story_groups=["main"])
    )

    library = tmp_path / "library" / "dotabyss"
    index = json.loads((library / "index" / f"{generation}.json").read_text())
    keys = {entry["key"] for entry in index["entries"]}
    assert {MAIN, BG_MAIN} <= keys
    assert not ({HMN1, MEN1, HMR1, HMN2, SIDE, UI_ENTRY} & keys)
    catalog = json.loads((library / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert {story["key"] for story in catalog["stories"]} == {MAIN}
    assert (library / "derived" / "stories" / f"{MAIN}.json").is_file()
    assert not (library / "derived" / "ui" / "window.json").exists()


def test_import_ui_only_copies_ui_entry_and_window_document(tmp_path):
    package, _entries = _package(tmp_path)

    generation = _run(tmp_path / "library", _payload(package, ui=True))

    library = tmp_path / "library" / "dotabyss"
    index = json.loads((library / "index" / f"{generation}.json").read_text())
    assert {entry["key"] for entry in index["entries"]} == {UI_ENTRY}
    assert (library / "derived" / "ui" / "window.json").is_file()
    assert not (library / "derived" / "stories").exists()
    catalog = json.loads((library / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert catalog["stories"] == []


def test_import_story_group_selection_deduplicates_and_uses_canonical_order(tmp_path):
    package, _entries = _package(tmp_path)

    generation = _run(
        tmp_path / "library",
        _payload(package, story_groups=["side", "main", "side"]),
    )

    library = tmp_path / "library" / "dotabyss"
    index = json.loads((library / "index" / f"{generation}.json").read_text())
    keys = {entry["key"] for entry in index["entries"]}
    assert {MAIN, SIDE, BG_MAIN, BG_SIDE} <= keys
    assert not ({HMN1, MEN1, HMR1, HMN2, UI_ENTRY} & keys)
    catalog = json.loads((library / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert {story["key"] for story in catalog["stories"]} == {MAIN, SIDE}
    # 剧情程序的 actors 是对象时也要展开：立绘场景与角色资源不能漏。
    assert (library / "derived" / "portraits" / "one.json").is_file()
    for item in _entries[SPRITE1]["files"]:
        assert (library / item["path"]).is_file()


def test_scan_rejects_bad_paths_and_missing_catalog(tmp_path):
    with pytest.raises(PackageError, match="绝对路径"):
        scan_package(tmp_path / "library", "dotabyss", "relative/package.zip", module=MODULE)
    with pytest.raises(PackageError, match="不存在"):
        scan_package(tmp_path / "library", "dotabyss", str(tmp_path / "missing.zip"), module=MODULE)

    package, _entries = _package(tmp_path)
    (package / "derived" / "catalog.json").unlink()
    with pytest.raises(PackageError, match="catalog.json"):
        scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)


def test_import_voice_merges_index_and_filters_catalog(tmp_path):
    package, entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)

    generation = _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["voice"]}],
    ))

    assert generation == "g0008"
    manifest = read_manifest(library)
    active = next(game for game in manifest.games if game.id == "dotabyss")
    assert active.generation == generation
    index = json.loads((library / "dotabyss" / "index" / f"{generation}.json").read_text())
    keys = [entry["key"] for entry in index["entries"]]
    assert keys[0] == "local-entry"
    assert set(keys[1:]) == {VOICE1, STORY_VOICE}
    assert all((library / "dotabyss" / file["path"]).is_file()
               for key in (VOICE1, STORY_VOICE)
               for file in entries[key]["files"])
    assert (library / "dotabyss" / "derived" / "voices" / f"{CHAR1}.json").is_file()
    catalog = json.loads((library / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert catalog["generation"] == generation
    assert catalog["source"] == SOURCE
    assert catalog["stories"] == []
    assert [item["id"] for item in catalog["roster"]] == [CHAR1]
    assert catalog["roster"][0]["voice"]["path"] == f"voices/{CHAR1}.json"


@pytest.mark.parametrize(
    "categories,expected,excluded",
    [
        (["story"], {HMN1, MEN1, HMR1}, {HMN2, MAIN, SIDE}),
        (["r18"], {HMR1}, {HMN1, MEN1, HMN2, MAIN, SIDE}),
        (["story", "r18"], {HMN1, MEN1, HMR1}, {HMN2, MAIN, SIDE}),
    ],
)
def test_import_story_selects_dependencies_and_requested_story_types(
    tmp_path, categories, expected, excluded
):
    package, entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)

    generation = _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": categories}],
    ))

    index = json.loads((library / "dotabyss" / "index" / f"{generation}.json").read_text())
    keys = {entry["key"] for entry in index["entries"]}
    assert expected <= keys
    assert not (excluded & keys)
    required = {SPRITE1, BGV1}
    if HMN1 in expected or MEN1 in expected:
        required.add(BG1)
    if HMR1 in expected:
        required.add(BG2)
    assert required <= keys
    for key in required:
        for item in entries[key]["files"]:
            assert (library / "dotabyss" / item["path"]).is_file()
    for key in expected:
        assert (library / "dotabyss" / "derived" / "stories" / f"{key}.json").is_file()
    # 只导入剧情时，程序引用的立绘场景与角色资源也要一起复制。
    assert (library / "dotabyss" / "derived" / "portraits" / "one.json").is_file()
    for item in entries[SPRITE1]["files"]:
        assert (library / "dotabyss" / item["path"]).is_file()
    catalog = json.loads((library / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert {item["key"] for item in catalog["stories"]} == expected
    if HMN1 in expected:
        missing = next(entry for entry in index["entries"] if entry["key"] == HMN1)
        assert missing["complete"] is False
        assert "import-missing:missing-dependency" in missing["closure_issues"]


def test_import_skips_catalog_only_character_story(tmp_path):
    package, _entries = _package(tmp_path)
    ghost_key = "hmn_100000001999"
    catalog_path = package / "derived" / "catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    catalog["stories"].append({
        "key": ghost_key,
        "title": "索引外剧情",
        "character_id": CHAR1,
        "program_path": f"stories/{ghost_key}.json",
    })
    _json(catalog_path, catalog)

    generation = _run(tmp_path / "library", _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["story"]}],
    ))

    index = json.loads((tmp_path / "library" / "dotabyss" / "index" / f"{generation}.json").read_text())
    catalog = json.loads((tmp_path / "library" / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert ghost_key not in {entry["key"] for entry in index["entries"]}
    assert ghost_key not in {story["key"] for story in catalog["stories"]}
    assert {HMN1, MEN1, HMR1} <= {story["key"] for story in catalog["stories"]}


def test_import_skips_catalog_only_story_group_item(tmp_path):
    package, _entries = _package(tmp_path)
    ghost_key = "mas_9999"
    catalog_path = package / "derived" / "catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    catalog["stories"].append({
        "key": ghost_key,
        "title": "索引外主线",
        "series": "main",
        "character_id": "",
        "program_path": f"stories/{ghost_key}.json",
    })
    _json(catalog_path, catalog)

    generation = _run(
        tmp_path / "library", _payload(package, story_groups=["main"])
    )

    index = json.loads((tmp_path / "library" / "dotabyss" / "index" / f"{generation}.json").read_text())
    catalog = json.loads((tmp_path / "library" / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert ghost_key not in {entry["key"] for entry in index["entries"]}
    assert ghost_key not in {story["key"] for story in catalog["stories"]}


def test_import_warns_when_optional_derived_file_is_missing(tmp_path):
    package, _entries = _package(tmp_path)
    (package / "derived" / "portraits" / "one.json").unlink()
    events = []

    _run(
        tmp_path / "library",
        _payload(package, characters=[{"id": CHAR1, "categories": ["sprites"]}]),
        on_progress=events.append,
    )

    assert any(
        "缺少可选派生文件" in event.message and "portraits/one.json" in event.message
        for event in events
    )


def test_import_merges_existing_top_level_live2d_mapping(tmp_path):
    package, _entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)
    local_catalog_path = library / "dotabyss" / "derived" / "catalog.json"
    local_catalog = json.loads(local_catalog_path.read_text(encoding="utf-8"))
    local_catalog["live2d"] = {"l2d_legacy": "live2d/legacy.json"}
    _json(local_catalog_path, local_catalog)
    local_live2d = library / "dotabyss" / "derived" / "live2d" / "legacy.json"
    local_live2d.parent.mkdir(parents=True, exist_ok=True)
    local_live2d.write_text("{}", encoding="utf-8")

    generation = _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["sprites"]}],
    ))

    catalog = json.loads((library / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8"))
    assert catalog["generation"] == generation
    assert catalog["live2d"] == {
        MODEL1: "live2d/one.json",
        "l2d_legacy": "live2d/legacy.json",
    }


def test_import_writes_index_before_staging_derived_and_shards(tmp_path, monkeypatch):
    events = []
    methods = (
        "write_index",
        "stage_derived",
        "add_view_shards",
        "verify_staging",
        "commit",
        "materialize_derived",
    )
    for name in methods:
        original = getattr(GenerationWriter, name)

        def wrapper(self, *args, _name=name, _original=original, **kwargs):
            events.append(_name)
            return _original(self, *args, **kwargs)

        monkeypatch.setattr(GenerationWriter, name, wrapper)

    package, _entries = _package(tmp_path)
    _run(tmp_path / "library", _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["voice"]}],
    ))

    assert events.index("write_index") < events.index("stage_derived")
    assert events.index("stage_derived") < events.index("add_view_shards")
    assert events.index("add_view_shards") < events.index("verify_staging")
    assert events.index("verify_staging") < events.index("commit")
    assert events.index("commit") < events.index("materialize_derived")


def test_import_sprites_copies_stand_live2d_and_portrait(tmp_path):
    package, entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)

    generation = _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["sprites"]}],
    ))

    index = json.loads((library / "dotabyss" / "index" / f"{generation}.json").read_text())
    keys = {entry["key"] for entry in index["entries"]}
    assert {SPRITE1, SPRITE1_X, "Assets/Live2D/1001"} <= keys
    assert VOICE1 not in keys and HMN1 not in keys
    for key in (SPRITE1, SPRITE1_X, "Assets/Live2D/1001"):
        source_key = MODEL1 if key == "Assets/Live2D/1001" else key
        for item in entries[source_key]["files"]:
            assert (library / "dotabyss" / item["path"]).is_file()
    assert (library / "dotabyss" / "derived" / "portraits" / "one.json").is_file()
    assert (library / "dotabyss" / "derived" / "live2d" / "one.json").is_file()


def test_import_refuses_different_existing_asset_without_publishing(tmp_path):
    package, entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)
    conflicting = library / "dotabyss" / entries[VOICE1]["files"][0]["path"]
    conflicting.parent.mkdir(parents=True, exist_ok=True)
    conflicting.write_bytes(b"existing different data")

    with pytest.raises(PackageError, match="不同"):
        _run(library, _payload(
            package,
            characters=[{"id": CHAR1, "categories": ["voice"]}],
        ))

    assert conflicting.read_bytes() == b"existing different data"
    assert read_manifest(library).games[0].generation == "g0007"
    assert not (library / "dotabyss" / "index" / "g0008.json").exists()


def test_import_cancel_before_copy_leaves_active_generation_untouched(tmp_path):
    """任务取消时抛出 Cancelled,不切换指针、不留下暂存目录。"""
    package, _entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)

    with pytest.raises(Cancelled):
        _run(
            library,
            _payload(package, characters=[{"id": CHAR1, "categories": ["voice"]}]),
            should_cancel=lambda: True,
        )

    assert read_manifest(library).games[0].generation == "g0007"
    assert not (library / "dotabyss" / "index" / "g0008.json").exists()
    assert list_staging(library) == []


@pytest.mark.parametrize("as_zip,delete_package", [(True, True), (False, True)])
def test_delete_package_only_removes_zip_after_success(tmp_path, as_zip, delete_package):
    package, _entries = _package(tmp_path, as_zip=as_zip)
    library = tmp_path / "library"
    _active_library(library)

    generation = _run(library, _payload(
        package, story_groups=["main", "side"], ui=True,
        delete_package=delete_package,
    ))

    assert package.exists() is (not as_zip)
    index = json.loads((library / "dotabyss" / "index" / f"{generation}.json").read_text())
    keys = {entry["key"] for entry in index["entries"]}
    assert {MAIN, BG_MAIN, SIDE, BG_SIDE, UI_ENTRY} <= keys
    assert EFFECT not in keys
    assert (library / "dotabyss" / "derived" / "ui" / "window.json").is_file()


@pytest.mark.parametrize(
    "payload,message",
    [
        ({"characters": [], "story_groups": [], "ui": False}, r"\u6ca1\u6709\u9009\u62e9\u4efb\u4f55\u8d44\u6e90"),
        ({"characters": [{"id": CHAR1, "categories": ["wat"]}], "story_groups": [], "ui": False}, r"\u672a\u77e5\u5206\u7c7b"),
        ({"characters": [{"id": CHAR1, "categories": ["voice"], "extra": 1}], "story_groups": [], "ui": False}, r"\u952e\u5fc5\u987b\u6b63\u597d"),
        ({"characters": [], "story_groups": ["other"], "ui": False}, r"\u672a\u77e5\u5c0f\u7ec4"),
        ({"characters": [], "public": True}, r"import_selection"),
    ],
)
def test_import_rejects_empty_or_invalid_selection(tmp_path, payload, message):
    package, _entries = _package(tmp_path)
    import_payload = _payload(package)
    import_payload["import_selection"] = payload

    with pytest.raises(PackageError) as error:
        _run(tmp_path / "library", import_payload)
    escaped = str(error.value).encode("unicode_escape").decode("ascii")
    assert message in escaped


def test_scan_rejects_corrupt_zip_and_incompatible_identity(tmp_path):
    broken = tmp_path / "broken.zip"
    broken.write_bytes(b"not a ZIP archive")
    with pytest.raises(PackageError):
        scan_package(tmp_path / "library", "dotabyss", str(broken), module=MODULE)

    package, _entries = _package(tmp_path)
    index_path = package / "index" / "g0001.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    index["schema"] = 999
    _json(index_path, index)
    with pytest.raises(PackageError, match="schema"):
        scan_package(tmp_path / "library", "dotabyss", str(package), module=MODULE)


def test_import_fails_when_selected_story_program_is_missing(tmp_path):
    package, _entries = _package(tmp_path)
    (package / "derived" / "stories" / f"{HMN1}.json").unlink()

    with pytest.raises(PackageError, match="剧情程序"):
        _run(tmp_path / "library", _payload(
            package,
            characters=[{"id": CHAR1, "categories": ["story"]}],
        ))


def test_import_merges_duplicate_categories_and_character_rows(tmp_path):
    package, _entries = _package(tmp_path)
    payload = _payload(
        package,
        characters=[
            {"id": CHAR1, "categories": ["voice", "voice"]},
            {"id": CHAR1, "categories": ["story"]},
        ],
    )

    generation = _run(tmp_path / "library", payload)
    index = json.loads(
        (tmp_path / "library" / "dotabyss" / "index" / f"{generation}.json").read_text()
    )
    keys = {entry["key"] for entry in index["entries"]}
    assert {VOICE1, HMN1, BG1} <= keys


def test_import_keeps_catalog_story_placeholder_without_program(tmp_path):
    """官方占位剧情没有程序时也要保留下载入口,否则新角色显示无剧情。"""
    package, _entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)
    placeholder = "hmn_99999999901"
    local_catalog_path = library / "dotabyss" / "derived" / "catalog.json"
    local_catalog = json.loads(local_catalog_path.read_text(encoding="utf-8"))
    local_catalog["stories"].append({
        "key": placeholder,
        "title": "剧情占位",
        "character_id": "999999999",
        "catalog": True,
        "program_path": f"stories/{placeholder}.json",
    })
    _json(local_catalog_path, local_catalog)

    _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["voice"]}],
    ))

    catalog = json.loads(
        (library / "dotabyss" / "derived" / "catalog.json").read_text(encoding="utf-8")
    )
    assert placeholder in {story["key"] for story in catalog["stories"]}


def test_import_reidentifies_reused_local_derived_documents(tmp_path):
    """复用本地旧程序时,文档身份要跟到新代际,不能留下来源不一致。"""
    package, _entries = _package(tmp_path)
    library = tmp_path / "library"
    _active_library(library)
    program = (
        library / "dotabyss" / "derived" / "stories" / "stale_local_story.json"
    )
    program.parent.mkdir(parents=True, exist_ok=True)
    _json(program, {**_identity("g0007"), "commands": []})

    generation = _run(library, _payload(
        package,
        characters=[{"id": CHAR1, "categories": ["voice"]}],
    ))

    document = json.loads(program.read_text(encoding="utf-8"))
    index = json.loads(
        (library / "dotabyss" / "index" / f"{generation}.json").read_text()
    )
    assert document["generation"] == generation
    assert document["source"] == index["source"]


def test_import_rejects_mismatched_game_module(tmp_path):
    package, _entries = _package(tmp_path)
    payload = _payload(package, story_groups=["main"])
    payload["game"] = "wat"

    with pytest.raises(TypeError, match="import_profile 返回值无效"):
        _run(tmp_path / "library", payload)


def test_import_rejects_package_hash_mismatch(tmp_path):
    package, entries = _package(tmp_path)
    file = package / entries[VOICE1]["files"][0]["path"]
    file.write_bytes(b"tampered")

    with pytest.raises(PackageError, match="SHA-256"):
        _run(tmp_path / "library", _payload(
            package,
            characters=[{"id": CHAR1, "categories": ["voice"]}],
        ))
