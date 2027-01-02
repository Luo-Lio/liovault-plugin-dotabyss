"""DOTABYSS 公开版本与清单更新用例（不联网）。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import struct
import urllib.error
import urllib.parse
from pathlib import Path

import pytest

from games.dotabyss.catalog import parse_catalog
from games.dotabyss.module import load_local_snapshot
from games.dotabyss.public_version import (
    PublicVersion,
    decode_version,
    unpack_client_container,
)
from games.dotabyss.update import (
    CatalogCandidate,
    _candidate,
    fetch_public_catalog,
    latest_catalog,
    new_asset_keys,
    refresh_download_manifest,
)
from tests.games.dotabyss_fixtures import (
    CHAIN_FLAG,
    NIL,
    BinaryCatalogBuilder,
    write_snapshot_files,
)

CDN = "https://catalog.example/windows/"
PUBLIC_BASE = "https://public.example/resources/webgl/r18/aas/13814/aa/"


class _Response:
    """最小 HTTP 响应替身。"""

    def __init__(self, body: bytes, headers: dict[str, str] | None = None) -> None:
        self.body = body
        self.status = 200
        self.headers = headers or {"Content-Length": str(len(body))}

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *exc_info) -> None:
        return None

    def read(self, size: int = -1) -> bytes:
        return self.body if size < 0 else self.body[:size]


class _Opener:
    """按 URL 返回固定字节并记录访问。"""

    def __init__(self, routes: dict[str, bytes], headers: dict[str, dict[str, str]] | None = None) -> None:
        self.routes = routes
        self.headers = headers or {}
        self.calls: list[str] = []

    def open(self, request, *args, **kwargs):
        url = request.full_url
        self.calls.append(url)
        if url not in self.routes:
            raise urllib.error.HTTPError(url, 403, "Access Denied", {}, None)
        return _Response(self.routes[url], self.headers.get(url))


def _catalog_with_keys(keys: list[str], group: str = "general-sound-cri") -> bytes:
    """构造只含指定素材键的合成 catalog（每个键一个 bundle）。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    pairs: list[tuple[str, list[str]]] = []
    for index, key in enumerate(keys):
        builder.add_location(f"asset-{index}", key, key, asset_provider, "UnityEngine.TextAsset")
        md5_hex = hashlib.md5(f"{group}-{index}".encode()).hexdigest()
        name = f"{group}_assets_assets_project_lazyassets_{index}_{md5_hex}.bundle"
        record = builder.add_bundle_record(name, f"{index + 1:032x}")
        builder.add_location(
            f"bundle-{index}",
            name,
            name,
            bundle_provider,
            "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
            internal_id_value=record,
        )
        builder.set_dependencies(f"asset-{index}", [f"bundle-{index}"])
        pairs.append((key, [f"asset-{index}"]))
    return builder.finish(pairs)[0]


def _remote_supplement_catalog(key: str) -> tuple[bytes, str, str]:
    """构造用 RemoteLoadPath 完整路径引用 bundle 的补充 catalog。"""
    builder = BinaryCatalogBuilder()
    asset_provider = "UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider"
    bundle_provider = "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider"
    builder.add_location("asset", key, key, asset_provider, "UnityEngine.Texture2D")
    md5_hex = hashlib.md5(b"remote-supplement").hexdigest()
    leaf_name = (
        "r18-only-icon-shop-purchaseitemthumb_assets_assets_project_lazyassets_"
        f"purchaseitemthumb_5010598_{md5_hex}.bundle"
    )
    prefix = "{Absf.Asset.AddressableAssets.AddressablesProfileDefine.RemoteLoadPath}"
    prefix_id = builder.add_auto_string(prefix)
    leaf_id = builder.add_bundle_record(leaf_name, "9" * 32)
    prefix_offset = len(builder.data)
    builder.data.extend(struct.pack("<II", prefix_id, NIL))
    chain_offset = len(builder.data)
    builder.data.extend(struct.pack("<II", leaf_id, CHAIN_FLAG | prefix_offset))
    full_internal_id = f"{prefix}/{leaf_name}"
    builder.add_location(
        "remote-bundle",
        leaf_name,
        full_internal_id,
        bundle_provider,
        "UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource",
        internal_id_value=CHAIN_FLAG | chain_offset,
    )
    builder.set_dependencies("asset", ["remote-bundle"])
    raw, _layout = builder.finish([(key, ["asset"])])
    return raw, full_internal_id, leaf_name


VOICE_PC = (
    "Assets/Project/LazyAssets/General/Sound/Cri/PC/workunit_outgame_voice/"
    "charavoice/outv_100101000.acb"
)
VOICE_WEBGL = VOICE_PC.replace("/PC/", "/WebGL/")
VOICE_NEW = (
    "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/workunit_outgame_voice/"
    "charavoice/outv_999999000.acb"
)
VOICE_STORY_WEBGL = (
    "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/workunit_novel_voice/"
    "chara/chara_111801000/hmn_11180100001.acb"
)
SPINE_PREFAB = (
    "Assets/Project/LazyAssets/General/Novel/Spine/Chara/Unit300101000/"
    "Prefabs/Chara300101000.prefab"
)


def _version(asset_version: str = "13814") -> PublicVersion:
    base = PUBLIC_BASE.replace("13814", asset_version)
    return PublicVersion(
        asset_version=asset_version,
        bundle_base=base,
        catalog_url=base + "catalog_1.bin",
        hash_url=base + "catalog_1.hash",
    )


def _public_version_payload(asset_version: str = "13814") -> tuple[bytes, str, bytes]:
    """按协议生成一份 /version 响应与密钥。"""
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    key = bytes(range(32))

    def encrypt(cipher_key: bytes, iv: bytes, payload: bytes) -> bytes:
        cipher = Cipher(algorithms.AES(cipher_key), modes.CBC(iv))
        encryptor = cipher.encryptor()
        return encryptor.update(payload) + encryptor.finalize()

    session = b"s:40:\"0123456789012345678901234567890123456789\";"
    iv = bytes(range(16))
    session_padded = session + bytes([16 - len(session) % 16]) * (16 - len(session) % 16)
    value = encrypt(key, iv, session_padded)
    iv_text = base64.b64encode(iv).decode()
    value_text = base64.b64encode(value).decode()
    mac = hmac.new(key, (iv_text + value_text).encode(), hashlib.sha256).hexdigest()
    envelope = json.dumps({"iv": iv_text, "value": value_text, "mac": mac}).encode()
    header = urllib.parse.quote(base64.b64encode(envelope).decode())

    payload = json.dumps(
        {"status": "OK", "versions": {"AssetVersionWebDmmR18": [asset_version]}}
    ).encode()
    body_key = hmac.new(key, b"0123456789012345678901234567890123456789", hashlib.sha256).digest()
    body_iv = bytes(range(16, 32))
    body_padded = payload + bytes([16 - len(payload) % 16]) * (16 - len(payload) % 16)
    body = body_iv + encrypt(body_key, body_iv, body_padded)
    return body, header, key


def test_decode_version_round_trip_and_bad_mac():
    """会话封包与响应体能解出版本；MAC 不符时拒绝。"""
    body, header, key = _public_version_payload()
    version = decode_version(body, header, key)

    assert version.asset_version == "13814"
    assert version.bundle_base.endswith("/aas/13814/aa/")

    envelope = json.loads(base64.b64decode(urllib.parse.unquote(header)))
    envelope["mac"] = "0" * 64
    tampered = urllib.parse.quote(base64.b64encode(json.dumps(envelope).encode()).decode())
    with pytest.raises(RuntimeError, match="校验失败"):
        decode_version(body, tampered, key)


def test_unpack_client_container_rejects_out_of_range():
    """容器目录越界时直接报错。"""
    with pytest.raises(RuntimeError, match="容器"):
        unpack_client_container(b"not-a-container")


def test_new_asset_keys_ignores_platform_only_differences():
    """PC/WebGL 路径相同视为同一素材，只返回真正新增的地址。"""
    base = CatalogCandidate(
        path=Path("base.bin"), source="installed", asset_version="1",
        catalog_hash="0" * 64, bundle_count=0, key_count=1, keys=frozenset(),
        asset_keys=frozenset({VOICE_PC}),
    )
    public = CatalogCandidate(
        path=Path("public.bin"), source="official", asset_version="2",
        catalog_hash="0" * 64, bundle_count=0, key_count=2, keys=frozenset(),
        asset_keys=frozenset({VOICE_WEBGL, VOICE_NEW}),
    )

    assert new_asset_keys(base, public) == frozenset({VOICE_NEW})


def test_fetch_public_catalog_uses_version_cache_and_hash_marker(tmp_path):
    """公开清单按版本落盘；哈希不变时复用，哈希变化时重新下载。"""
    raw = _catalog_with_keys([VOICE_NEW])
    version = _version()
    marker = b"0" * 32
    opener = _Opener({
        version.hash_url: marker,
        version.catalog_url: raw,
    })

    first, returned = fetch_public_catalog(tmp_path, version=version, opener=opener)
    second, _ = fetch_public_catalog(tmp_path, version=version, opener=opener)

    assert first == second
    assert first.name == "catalog_13814.bin"
    assert returned.asset_version == "13814"
    assert opener.calls.count(version.catalog_url) == 1
    assert parse_catalog(first.read_bytes())

    changed = _Opener({
        version.hash_url: b"1" * 32,
        version.catalog_url: raw,
    })
    third, _ = fetch_public_catalog(tmp_path, version=version, opener=changed)
    assert third == first
    assert changed.calls.count(version.catalog_url) == 1

    bad = _Opener({
        version.hash_url: b"not-a-hash",
        version.catalog_url: raw,
    })
    with pytest.raises(RuntimeError, match="32 位十六进制"):
        fetch_public_catalog(tmp_path / "bad", version=version, opener=bad)


def test_fetch_public_catalog_offline_reads_cache_without_network(tmp_path):
    """refresh=False 只读已缓存的 catalog，不请求 hash 或 bundle。"""
    raw = _catalog_with_keys([VOICE_NEW])
    version = _version()
    writer = _Opener({
        version.hash_url: b"0" * 32,
        version.catalog_url: raw,
    })
    cached, _ = fetch_public_catalog(tmp_path, version=version, opener=writer)

    offline = _Opener({})
    again, _ = fetch_public_catalog(
        tmp_path, version=version, opener=offline, refresh=False
    )

    assert again == cached
    assert offline.calls == []
    with pytest.raises(FileNotFoundError, match="缓存不存在"):
        fetch_public_catalog(
            tmp_path / "missing", version=version, opener=offline, refresh=False
        )
    assert offline.calls == []


def test_catalog_parse_cache_reuses_same_file(tmp_path, monkeypatch):
    """fetch 校验与候选读取共享同一路径的解析结果。"""
    from games.dotabyss import update as update_module

    raw = _catalog_with_keys([VOICE_NEW])
    version = _version()
    opener = _Opener({version.hash_url: b"0" * 32, version.catalog_url: raw})
    original_parse = update_module.parse_catalog
    calls = 0

    def counting_parse(raw):
        nonlocal calls
        calls += 1
        return original_parse(raw)

    monkeypatch.setattr(update_module, "parse_catalog", counting_parse)

    catalog_path, _ = fetch_public_catalog(tmp_path, version=version, opener=opener)
    _candidate(catalog_path, "official")
    fetch_public_catalog(tmp_path, version=version, opener=opener)

    assert calls == 1


def test_catalog_parse_cache_reparses_when_file_changes(tmp_path, monkeypatch):
    """文件版本变化后不复用旧的解析结果。"""
    from games.dotabyss import update as update_module

    catalog_path = tmp_path / "catalog.bin"
    catalog_path.write_bytes(_catalog_with_keys([VOICE_NEW]))
    original_parse = update_module.parse_catalog
    calls = 0

    def counting_parse(raw):
        nonlocal calls
        calls += 1
        return original_parse(raw)

    monkeypatch.setattr(update_module, "parse_catalog", counting_parse)

    _candidate(catalog_path, "installed")
    catalog_path.write_bytes(_catalog_with_keys([VOICE_NEW, VOICE_PC]))
    _candidate(catalog_path, "installed")

    assert calls == 2


def test_catalog_parse_cache_evicts_oldest_entry(tmp_path, monkeypatch):
    """解析缓存超过上限时按插入顺序淘汰最早条目。"""
    from games.dotabyss import update as update_module

    original_parse = update_module.parse_catalog
    calls = 0

    def counting_parse(raw):
        nonlocal calls
        calls += 1
        return original_parse(raw)

    monkeypatch.setattr(update_module, "parse_catalog", counting_parse)

    paths = []
    for index in range(5):
        path = tmp_path / f"catalog-{index}.bin"
        path.write_bytes(_catalog_with_keys([f"Assets/unique-{index}.asset"]))
        paths.append(path)
        _candidate(path, "installed")

    _candidate(paths[0], "installed")

    assert calls == 6


def test_latest_catalog_returns_installed_when_public_adds_nothing(tmp_path, monkeypatch):
    """公开目录只有平台差异时保留已安装清单。"""
    from games.dotabyss import update as update_module

    base_path = tmp_path / "base.bin"
    base_path.write_bytes(_catalog_with_keys([VOICE_PC]))
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL]))
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )

    candidate = latest_catalog(
        tmp_path / "cache", preferred_catalog=base_path, opener=object()
    )

    assert candidate.path == base_path
    assert candidate.source == "installed"


def test_latest_catalog_returns_public_for_spine_even_without_new_assets(
    tmp_path, monkeypatch
):
    """Spine 地址虽与基础目录相同，也必须选公开候选才能从 WebGL 取包。"""
    from games.dotabyss import update as update_module

    base_path = tmp_path / "base.bin"
    base_path.write_bytes(
        _catalog_with_keys([VOICE_PC, SPINE_PREFAB], group="general-novel")
    )
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(
        _catalog_with_keys([VOICE_WEBGL, SPINE_PREFAB], group="general-novel")
    )
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )

    candidate = latest_catalog(
        tmp_path / "cache", preferred_catalog=base_path, opener=object()
    )

    assert candidate.path == public_path
    assert candidate.source == "official"


def test_latest_catalog_returns_public_when_new_assets(tmp_path, monkeypatch):
    """公开目录新增素材时返回公开候选，并带上 WebGL 根地址。"""
    from games.dotabyss import update as update_module

    base_path = tmp_path / "base.bin"
    base_path.write_bytes(_catalog_with_keys([VOICE_PC]))
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL, VOICE_NEW]))
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )

    candidate = latest_catalog(
        tmp_path / "cache", preferred_catalog=base_path, opener=object()
    )

    assert candidate.path == public_path
    assert candidate.source == "official"
    assert candidate.bundle_base == PUBLIC_BASE


def test_latest_catalog_offline_falls_back_to_installed(tmp_path, monkeypatch):
    """非强制检查没有公开缓存时直接使用已安装版本。"""
    from games.dotabyss import update as update_module

    base_path = tmp_path / "base.bin"
    base_path.write_bytes(_catalog_with_keys([VOICE_PC]))

    def fail(*args, **kwargs):
        raise FileNotFoundError("no cache")

    monkeypatch.setattr(update_module, "fetch_public_catalog", fail)

    candidate = latest_catalog(
        tmp_path / "cache", preferred_catalog=base_path, opener=object(), refresh=False
    )

    assert candidate.path == base_path


def test_load_local_snapshot_merges_supplement_entries(tmp_path):
    """补充目录只加入新素材，已有素材与清单字段保持不变。"""
    base_raw = _catalog_with_keys([VOICE_PC])
    public_raw = _catalog_with_keys([VOICE_WEBGL, VOICE_NEW])
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=base_raw
    )
    supplement = tmp_path / "catalog_13814.bin"
    supplement.write_bytes(public_raw)

    manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base=CDN,
        supplement_catalog_path=supplement,
        supplement_cdn_base=PUBLIC_BASE,
        asset_version="13814",
    )

    keys = {entry["key"] for entry in manifest["entries"]}
    assert keys == {VOICE_PC, VOICE_NEW}
    assert manifest["source_asset_version"] == "13814"
    assert manifest["supplement_catalog_file"] == "catalog_13814.bin"
    assert manifest["supplement_cdn"] == PUBLIC_BASE
    supplement_entry = next(entry for entry in manifest["entries"] if entry["key"] == VOICE_NEW)
    assert supplement_entry["bundle_refs"][0]["url"].startswith(PUBLIC_BASE)
    assert module.catalog_hash == hashlib.sha256(
        base_raw + b"\0" + public_raw
    ).hexdigest()
    assert VOICE_NEW in module.catalog.key_locations


def test_load_local_snapshot_registers_remote_supplement_bundle_by_leaf_name(tmp_path):
    """补充目录的 RemoteLoadPath 包既要按完整路径登记，也要按末段包名登记。"""
    base_raw = _catalog_with_keys([VOICE_PC])
    public_raw, full_internal_id, leaf_name = _remote_supplement_catalog(VOICE_NEW)
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=base_raw
    )
    supplement = tmp_path / "catalog_14334.bin"
    supplement.write_bytes(public_raw)

    manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=download_dir,
        source_mode="official_cdn",
        cdn_base=CDN,
        supplement_catalog_path=supplement,
        supplement_cdn_base=PUBLIC_BASE,
        asset_version="14334",
    )

    entry = next(entry for entry in manifest["entries"] if entry["key"] == VOICE_NEW)
    assert entry["bundle_refs"][0]["name"] == leaf_name
    assert full_internal_id in module.catalog.bundle_records
    assert leaf_name in module.catalog.bundle_records


def test_refresh_download_manifest_check_mode_does_not_write(tmp_path, monkeypatch):
    """--check 只比较公开目录，不改写下载清单。"""
    from games.dotabyss import update as update_module

    base_raw = _catalog_with_keys([VOICE_PC])
    catalog_dir = tmp_path / "catalog"
    catalog_dir.mkdir()
    (catalog_dir / "base.bin").write_bytes(base_raw)
    index_path = tmp_path / "dotabyss.download.json"
    index_path.write_text(
        json.dumps({"source_asset_version": "1", "catalog_file": "base.bin"}),
        encoding="utf-8",
    )
    before = index_path.read_bytes()
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(
        _catalog_with_keys([VOICE_WEBGL, VOICE_NEW, VOICE_STORY_WEBGL])
    )
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )
    assert update_module.installed_catalog_path(
        index_path, catalog_dir=catalog_dir, cache_dir=tmp_path / "cache"
    ) == catalog_dir / "base.bin"

    conclusion, doc, candidate = refresh_download_manifest(
        CDN,
        tmp_path / "cache",
        index_path,
        catalog_dir=catalog_dir,
        opener=object(),
        write=False,
    )

    assert conclusion.startswith("1 → 13814")
    assert doc["catalog_file"] == "public.bin"
    assert doc["source_cdn"] == PUBLIC_BASE
    assert doc["supplement_catalog_file"] == ""
    assert doc["supplement_cdn"] == ""
    assert candidate.source == "official"
    story_voice = next(
        entry for entry in doc["entries"] if entry["key"] == VOICE_STORY_WEBGL
    )
    assert story_voice["bundle_refs"][0]["url"].startswith(PUBLIC_BASE)
    assert all(
        "/PC/" not in ref["url"]
        for entry in doc["entries"]
        for ref in entry["bundle_refs"]
    )
    assert index_path.read_bytes() == before


def test_refresh_download_manifest_cancel_raises_before_network(tmp_path):
    """取消谓词为真时在发起网络前中断，任务层能收到 CancelRequested。"""
    from core.game_update_contract import CancelRequested

    index_path = tmp_path / "dotabyss.download.json"
    with pytest.raises(CancelRequested):
        refresh_download_manifest(
            CDN,
            tmp_path / "cache",
            index_path,
            should_cancel=lambda: True,
        )


def test_refresh_download_manifest_wraps_plugin_opener_for_cancel(tmp_path, monkeypatch):
    """插件自带 TLS opener 也要套上可取消读取。"""
    from core.game_update_contract import CancelableOpener
    from games.dotabyss import update as update_module

    catalog_dir = tmp_path / "catalog"
    catalog_dir.mkdir()
    (catalog_dir / "base.bin").write_bytes(_catalog_with_keys([VOICE_PC]))
    index_path = tmp_path / "dotabyss.download.json"
    index_path.write_text(
        json.dumps({"source_asset_version": "1", "catalog_file": "base.bin"}),
        encoding="utf-8",
    )
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL]))
    captured = {}

    def fake_fetch(*args, opener=None, **kwargs):
        captured["opener"] = opener
        return public_path, _version()

    monkeypatch.setattr(update_module, "fetch_public_catalog", fake_fetch)
    monkeypatch.setattr(update_module, "_official_opener", lambda: object())

    update_module.refresh_download_manifest(
        CDN,
        tmp_path / "cache",
        index_path,
        catalog_dir=catalog_dir,
        should_cancel=lambda: False,
        write=False,
    )

    assert isinstance(captured["opener"], CancelableOpener)


def test_refresh_download_manifest_keeps_manifest_without_new_assets(tmp_path, monkeypatch):
    """公开目录无新增素材时返回已是最新，且不重写清单。"""
    from games.dotabyss import update as update_module
    from games.dotabyss.module import MANIFEST_RULES_VERSION

    base_raw = _catalog_with_keys([VOICE_PC])
    catalog_dir = tmp_path / "catalog"
    catalog_dir.mkdir()
    (catalog_dir / "base.bin").write_bytes(base_raw)
    index_path = tmp_path / "dotabyss.download.json"
    payload = json.dumps({
        "source_asset_version": "1",
        "catalog_file": "base.bin",
        "rules_version": MANIFEST_RULES_VERSION,
        "entries": [],
    })
    index_path.write_text(payload, encoding="utf-8")
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL]))
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )

    conclusion, _doc, candidate = refresh_download_manifest(
        CDN, tmp_path / "cache", index_path, catalog_dir=catalog_dir, opener=object()
    )

    assert conclusion.startswith("已是最新")
    assert candidate.source == "installed"
    assert index_path.read_text(encoding="utf-8") == payload


def test_refresh_download_manifest_rebuilds_same_version_projection(tmp_path, monkeypatch):
    """版本号相同但规则或条目投影变化时，下载清单必须重写。"""
    from games.dotabyss import update as update_module
    from games.dotabyss.module import MANIFEST_RULES_VERSION

    base_raw = _catalog_with_keys([VOICE_PC])
    catalog_dir = tmp_path / "catalog"
    catalog_dir.mkdir()
    (catalog_dir / "base.bin").write_bytes(base_raw)
    index_path = tmp_path / "dotabyss.download.json"
    index_path.write_text(
        json.dumps({
            "source_asset_version": "13814",
            "catalog_file": "base.bin",
            "rules_version": 1,
            "entries": [{"key": VOICE_PC}],
        }),
        encoding="utf-8",
    )
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(
        _catalog_with_keys([VOICE_WEBGL, VOICE_NEW, VOICE_STORY_WEBGL])
    )
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )

    conclusion, doc, _candidate = refresh_download_manifest(
        CDN, tmp_path / "cache", index_path, catalog_dir=catalog_dir, opener=object()
    )

    assert conclusion.startswith("清单已重建")
    written = json.loads(index_path.read_text(encoding="utf-8"))
    assert written["rules_version"] == MANIFEST_RULES_VERSION
    assert written["catalog_file"] == "public.bin"
    assert written["source_cdn"] == PUBLIC_BASE
    assert written["supplement_catalog_file"] == ""
    assert written["supplement_cdn"] == ""
    assert {entry["key"] for entry in written["entries"]} == {
        VOICE_WEBGL, VOICE_NEW, VOICE_STORY_WEBGL,
    }
    story_voice = next(
        entry for entry in written["entries"] if entry["key"] == VOICE_STORY_WEBGL
    )
    assert story_voice["bundle_refs"][0]["url"].startswith(PUBLIC_BASE)
    assert doc["entries"] == written["entries"]

    again, _doc, _candidate = refresh_download_manifest(
        CDN, tmp_path / "cache", index_path, catalog_dir=catalog_dir, opener=object()
    )
    assert again.startswith("已是最新")


def test_fetch_public_catalog_reports_http_error(tmp_path):
    """公开地址返回 403 时消息里保留状态码。"""
    version = _version()
    with pytest.raises(RuntimeError, match="HTTP 403"):
        fetch_public_catalog(tmp_path, version=version, opener=_Opener({}))


def test_load_local_snapshot_allows_missing_master_data(tmp_path):
    """官方清单任务不要求本机主数据；默认调用仍然报错。"""
    raw = _catalog_with_keys([VOICE_NEW])
    catalog_dir, download_dir, bundle_dir = write_snapshot_files(
        tmp_path, catalog_raw=raw
    )
    empty_download = tmp_path / "NoDownloadCache"
    empty_download.mkdir()

    manifest, module = load_local_snapshot(
        catalog_dir=catalog_dir,
        bundle_cache_dir=bundle_dir,
        download_cache_dir=empty_download,
        source_mode="official_cdn",
        cdn_base=PUBLIC_BASE,
        asset_version="13814",
        require_master_data=False,
    )

    assert module.master_data is None
    assert {entry["key"] for entry in manifest["entries"]} == {VOICE_NEW}

    with pytest.raises(FileNotFoundError, match="master data"):
        load_local_snapshot(
            catalog_dir=catalog_dir,
            bundle_cache_dir=bundle_dir,
            download_cache_dir=empty_download,
            source_mode="official_cdn",
            cdn_base=PUBLIC_BASE,
            asset_version="13814",
        )


def test_refresh_download_manifest_uses_public_catalog_alone(tmp_path, monkeypatch):
    """没有本机安装目录时只用官方公开 catalog 建清单。"""
    from games.dotabyss import module as module_module
    from games.dotabyss import update as update_module

    monkeypatch.setattr(
        module_module, "_default_user_data_root", lambda: tmp_path / "userdata"
    )
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL, VOICE_NEW]))
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )
    catalog_dir = tmp_path / "no-catalog"
    catalog_dir.mkdir()
    index_path = tmp_path / "dotabyss.download.json"

    conclusion, doc, candidate = refresh_download_manifest(
        CDN, tmp_path / "cache", index_path, catalog_dir=catalog_dir, opener=object()
    )

    assert candidate.source == "official"
    assert conclusion.startswith("无 → 13814")
    written = json.loads(index_path.read_text(encoding="utf-8"))
    assert written["catalog_file"] == "public.bin"
    assert written["source_cdn"] == PUBLIC_BASE
    assert written["source_mode"] == "official_cdn"
    assert written["supplement_catalog_file"] == ""
    assert {entry["key"] for entry in written["entries"]} == {VOICE_WEBGL, VOICE_NEW}
    assert doc["entries"] == written["entries"]


def test_refresh_download_manifest_fresh_install_ignores_stale_local_catalog(
    tmp_path, monkeypatch
):
    """首次安装时即使本机有 DOTABYSS 目录，也只按公开 catalog 建清单。"""
    from games.dotabyss import update as update_module

    base_raw = _catalog_with_keys([VOICE_PC])
    catalog_dir = tmp_path / "catalog"
    catalog_dir.mkdir()
    (catalog_dir / "base.bin").write_bytes(base_raw)
    public_path = tmp_path / "public.bin"
    public_path.write_bytes(_catalog_with_keys([VOICE_WEBGL, VOICE_NEW]))
    monkeypatch.setattr(
        update_module,
        "fetch_public_catalog",
        lambda *args, **kwargs: (public_path, _version()),
    )
    index_path = tmp_path / "dotabyss.download.json"

    conclusion, doc, candidate = refresh_download_manifest(
        CDN,
        tmp_path / "cache",
        index_path,
        catalog_dir=catalog_dir,
        opener=object(),
        fresh_install=True,
    )

    assert candidate.source == "official"
    assert conclusion.startswith("无 → 13814")
    written = json.loads(index_path.read_text(encoding="utf-8"))
    assert written["catalog_file"] == "public.bin"
    assert written["source_cdn"] == PUBLIC_BASE
    assert written["supplement_catalog_file"] == ""
    assert {entry["key"] for entry in written["entries"]} == {VOICE_WEBGL, VOICE_NEW}
    assert doc["entries"] == written["entries"]


def test_build_derived_reuses_previous_generation_without_master_data(
    tmp_path, monkeypatch
):
    """没有主数据时派生目录沿用上一代，只换身份字段。"""
    from types import SimpleNamespace

    from core.library import layout as layout_module
    from games.dotabyss.module import DotabyssModule

    library = tmp_path / "library"
    game_root = library / "dotabyss"
    derived = game_root / "derived"
    (derived / "stories").mkdir(parents=True)
    old_identity = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "13813", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    (derived / "catalog.json").write_text(
        json.dumps(
            {
                **old_identity,
                "characters": [{"id": "1", "name": "アリス", "portrait_key": "missing/x"}],
                "stories": [
                    {
                        "key": "mas_1",
                        "title": "旧标题",
                        "program_path": "stories/mas_1.json",
                    }
                ],
                "roster": [],
                "ui": None,
                "live2d": {},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (derived / "stories" / "mas_1.json").write_text(
        json.dumps({**old_identity, "events": []}, ensure_ascii=False),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        layout_module, "active_game_root", lambda *args, **kwargs: game_root
    )

    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([VOICE_NEW])),
        source_mode="official_cdn",
    )
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source={"asset_version": "13814", "catalog_hash": "b" * 64},
    )

    payloads = module.build_derived(index, game_root)

    catalog = json.loads(payloads["catalog.json"])
    assert catalog["generation"] == "g0002"
    assert catalog["source"] == {
        "asset_version": "13814",
        "catalog_hash": "b" * 64,
    }
    assert catalog["source_mode"] == "official_cdn"
    assert catalog["metadataSource"] == "previous_generation"
    assert catalog["stories"][0]["title"] == "旧标题"
    story = json.loads(payloads["stories/mas_1.json"])
    assert story["generation"] == "g0002"
    assert story["source"] == {"asset_version": "13814", "catalog_hash": "b" * 64}


def test_build_derived_for_delete_reuses_previous_and_keeps_metadata_source(
    tmp_path, monkeypatch
):
    """来源身份一致时删除复用上一代文档，并保留上一代的来源标记。"""
    from types import SimpleNamespace

    from core.library import layout as layout_module
    from games.dotabyss.module import DotabyssModule

    game_root = tmp_path / "library" / "dotabyss"
    derived = game_root / "derived"
    (derived / "stories").mkdir(parents=True)
    identity = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "13813", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    (derived / "catalog.json").write_text(
        json.dumps(
            {
                **identity,
                "metadataSource": "master_data",
                "stories": [
                    {
                        "key": "mas_1",
                        "title": "旧标题",
                        "program_path": "stories/mas_1.json",
                    }
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (derived / "stories" / "mas_1.json").write_text(
        json.dumps({**identity, "events": []}, ensure_ascii=False), encoding="utf-8"
    )
    monkeypatch.setattr(
        layout_module, "active_game_root", lambda *args, **kwargs: game_root
    )

    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([VOICE_NEW])), source_mode="official_cdn"
    )
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source={"asset_version": "13813", "catalog_hash": "a" * 64},
    )

    payloads = module.build_derived_for_delete(index, game_root)

    catalog = json.loads(payloads["catalog.json"])
    assert catalog["generation"] == "g0002"
    assert catalog["metadataSource"] == "master_data"
    assert catalog["stories"][0]["title"] == "旧标题"
    story = json.loads(payloads["stories/mas_1.json"])
    assert story["generation"] == "g0002"


def test_build_derived_for_delete_falls_back_when_source_changed(tmp_path):
    """上一代来源身份与当前索引不同则回退整代重建。"""
    from types import SimpleNamespace

    from games.dotabyss.module import DotabyssModule

    game_root = tmp_path / "library" / "dotabyss"
    derived = game_root / "derived"
    derived.mkdir(parents=True)
    (derived / "catalog.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "game": "dotabyss",
                "generation": "g0001",
                "source": {"asset_version": "1", "catalog_hash": "a" * 64},
                "source_mode": "official_cdn",
            }
        ),
        encoding="utf-8",
    )
    module = DotabyssModule(None, source_mode="official_cdn")
    module.build_derived = lambda *args, **kwargs: {"catalog.json": b"rebuilt"}
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source={"asset_version": "2", "catalog_hash": "b" * 64},
    )

    assert module.build_derived_for_delete(index, game_root) == {
        "catalog.json": b"rebuilt"
    }


def test_build_derived_partial_without_master_keeps_previous_programs(
    tmp_path, monkeypatch
):
    """没有主数据的局部下载也要保留上一代可播放程序，而不是清空目录。"""
    from types import SimpleNamespace

    from core.library import layout as layout_module
    from games.dotabyss.module import DotabyssModule

    library = tmp_path / "library"
    game_root = library / "dotabyss"
    derived = game_root / "derived"
    (derived / "stories").mkdir(parents=True)
    old_identity = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "13813", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    story = {
        "key": "hmn_10040100001",
        "title": "旧剧情",
        "series": "hmn",
        "character_id": "1100001",
        "part": 1,
        "parts": 1,
        "playable": True,
        "program_path": "stories/hmn_10040100001.json",
    }
    (derived / "catalog.json").write_text(
        json.dumps(
            {
                **old_identity,
                "stories": [story],
                "characters": [{"id": "1100001", "name": "シャオレイ"}],
                "roster": [],
                "ui": None,
                "live2d": {},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (derived / "stories" / "hmn_10040100001.json").write_text(
        json.dumps({**old_identity, "events": [["m", "旧对白"]]}, ensure_ascii=False),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        layout_module, "active_game_root", lambda *args, **kwargs: game_root
    )

    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([VOICE_NEW])),
        source_mode="official_cdn",
    )
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source={"asset_version": "13814", "catalog_hash": "b" * 64},
        entries=[],
    )

    payloads = module.build_derived(index, game_root, partial=True)

    catalog = json.loads(payloads["catalog.json"])
    assert [item["key"] for item in catalog["stories"]] == ["hmn_10040100001"]
    assert catalog["stories"][0]["playable"] is True
    assert json.loads(payloads["stories/hmn_10040100001.json"])["events"] == [
        ["m", "旧对白"]
    ]


def test_build_derived_without_master_data_updates_roster_from_official_catalog(
    tmp_path, monkeypatch
):
    """无主数据时官方图标与立绘补进 roster，旧角色元数据与其它派生保持。"""
    from types import SimpleNamespace

    from core.library import layout as layout_module
    from games.dotabyss.module import DotabyssModule

    library = tmp_path / "library"
    game_root = library / "dotabyss"
    derived = game_root / "derived"
    (derived / "stories").mkdir(parents=True)
    old_identity = {
        "schema": 1,
        "game": "dotabyss",
        "generation": "g0001",
        "source": {"asset_version": "13813", "catalog_hash": "a" * 64},
        "source_mode": "official_cdn",
    }
    old_roster = [{
        "id": "character-12",
        "name": "シャオレイ",
        "art_id": "100401000",
        "skins": [{
            "skin_id": "base",
            "art_id": "100401000",
            "label": "基本",
            "order": 0,
            "variants": {
                "G": {
                    "art_id": "100401000G",
                    "key": "old/100401000G.asset",
                    "image": "assets/old-g.png",
                    "scene": None,
                    "icon": "assets/old-g-icon.png",
                },
            },
        }],
        "live2d": [],
        "voice": None,
    }]
    previous_catalog = {
        **old_identity,
        "metadataSource": "master_data",
        "characters": [{"id": "character-12", "name": "シャオレイ"}],
        "stories": [
            {"key": "mas_1", "title": "旧标题", "program_path": "stories/mas_1.json"},
            {
                "key": "hmn_10999900001",
                "title": "角色剧情",
                "program_path": "stories/hmn_10999900001.json",
            },
        ],
        "roster": old_roster,
        "ui": "window.json",
        "live2d": {"old-model": "live2d/old.json"},
    }
    (derived / "catalog.json").write_text(
        json.dumps(previous_catalog, ensure_ascii=False), encoding="utf-8"
    )
    (derived / "stories" / "mas_1.json").write_text(
        json.dumps({**old_identity, "events": [{"op": "message", "text": "保留"}]}, ensure_ascii=False),
        encoding="utf-8",
    )
    (derived / "stories" / "hmn_10999900001.json").write_text(
        json.dumps({
            **old_identity,
            "story_key": "hmn_10999900001",
            "commands": [{
                "op": "charaload",
                "args": ["chara_1", "109999000G", "ナディア"],
            }],
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    (derived / "voices").mkdir()
    (derived / "voices" / "100401000.json").write_text(
        json.dumps({
            **old_identity,
            "format": "dotabyss.character-voice",
            "version": 1,
            "character_id": "character-12",
            "name": "旧角色名",
            "art_id": "100401000",
            "cues": [{"code": "touch_voice_01", "path": "assets/voice/touch.m4a"}],
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        layout_module, "active_game_root", lambda *args, **kwargs: game_root
    )

    icon_x = (
        "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/X/"
        "Common_CharaIcon_M_100401000X.png"
    )
    stand_x = "Assets/Project/Project.Ingame.UnitResourceAsset/Resources/100401000X.asset"
    icon_new = (
        "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
        "Common_CharaIcon_M_109999000G.png"
    )
    stand_new = "Assets/Project/Project.Ingame.UnitResourceAsset/Resources/109999000G.asset"
    voice_new = (
        "Assets/Project/LazyAssets/General/Sound/Cri/WebGL/"
        "workunit_outgame_voice/charavoice/outv_109999000.acb"
    )

    def entry(key, kind, path, role="texture"):
        output = game_root / path
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"image")
        return {
            "key": key,
            "kind": kind,
            "complete": True,
            "closure_issues": [],
            "files": [{"role": role, "path": path, "bytes": 5}],
        }

    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0002",
        source={"asset_version": "13814", "catalog_hash": "b" * 64},
        entries=[
            entry(icon_x, "icon", "assets/icon-x.png"),
            entry(stand_x, "other", "assets/stand-x.png"),
            entry(icon_new, "icon", "assets/icon-new-g.png"),
            entry(stand_new, "other", "assets/stand-new-g.png"),
            entry(voice_new, "voice", "assets/voice/new.m4a", "audio"),
        ],
    )

    # 上一代已下载的图片在活树上；目录合并保留它们，不在活树上的路径会被清空。
    for retained in ("assets/old-g.png", "assets/old-g-icon.png"):
        target = game_root / retained
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"image")

    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([icon_x, stand_x, icon_new, stand_new, voice_new])),
        source_mode="official_cdn",
    )
    payloads = module.build_derived(index, game_root)

    catalog = json.loads(payloads["catalog.json"])
    assert catalog["metadataSource"] == "official_catalog"
    assert catalog["schema"] == 1
    assert catalog["game"] == "dotabyss"
    assert catalog["generation"] == "g0002"
    assert catalog["source"] == {"asset_version": "13814", "catalog_hash": "b" * 64}
    assert catalog["source_mode"] == "official_cdn"
    assert catalog["characters"] == previous_catalog["characters"]
    assert catalog["stories"] == previous_catalog["stories"]
    assert catalog["ui"] == previous_catalog["ui"]
    assert catalog["live2d"] == previous_catalog["live2d"]

    named_character = next(row for row in catalog["roster"] if row["id"] == "character-12")
    assert named_character["voice"] == {
        "path": "voices/100401000.json", "count": 1,
    }
    reused_voice = json.loads(payloads["voices/100401000.json"])
    assert reused_voice["name"] == "シャオレイ"
    assert reused_voice["generation"] == "g0002"
    assert named_character["name"] == "シャオレイ"
    base_skin = named_character["skins"][0]
    assert base_skin["variants"]["G"]["image"] == "assets/old-g.png"
    assert base_skin["variants"]["X"]["image"] == "assets/stand-x.png"
    assert base_skin["variants"]["X"]["icon"] == "assets/icon-x.png"

    catalog_only = next(row for row in catalog["roster"] if row["id"] == "109999000")
    assert catalog_only["name"] == "ナディア"
    assert catalog_only["voice"] == {
        "path": "voices/109999000.json", "count": 1,
    }
    generated_voice = json.loads(payloads["voices/109999000.json"])
    assert generated_voice["name"] == "ナディア"
    assert generated_voice["cues"][0]["code"] == "new"
    assert catalog_only["skins"][0]["variants"]["G"]["image"] == "assets/stand-new-g.png"
    assert catalog_only["skins"][0]["variants"]["G"]["icon"] == "assets/icon-new-g.png"

    story = json.loads(payloads["stories/mas_1.json"])
    assert story["generation"] == "g0002"
    assert story["source"] == {"asset_version": "13814", "catalog_hash": "b" * 64}
    assert story["events"] == [{"op": "message", "text": "保留"}]


def test_build_derived_without_master_data_builds_from_official_scripts(tmp_path):
    """干净机器没有主数据与上一代时，用官方脚本标题与角色名重建目录。"""
    from types import SimpleNamespace

    from games.dotabyss.module import DotabyssModule

    game_root = tmp_path / "library" / "dotabyss"
    script_text = "\n".join(
        [
            "title,これは公式タイトル",
            "charaload,chara_1,100101000G,アリス",
            "message,アリス,こんにちは",
        ]
    )

    def entry(key, kind, path, role="texture", data=b"data"):
        output = game_root / path
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(data)
        return {
            "key": key,
            "kind": kind,
            "complete": True,
            "closure_issues": [],
            "files": [{"role": role, "path": path, "bytes": len(data)}],
        }

    script_key = "hmr_10010100012"
    unit_key = (
        "Assets/Project/Project.Ingame.UnitResourceAsset/Resources/100101000G.asset"
    )
    stand_key = (
        "Assets/Project/LazyAssets/General/Novel/CharaStand/Novel/Prefabs/"
        "CharaStand100101000G.prefab"
    )
    icon_key = (
        "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
        "Common_CharaIcon_M_100101000G.png"
    )
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source={"asset_version": "13814", "catalog_hash": "b" * 64},
        entries=[
            entry(script_key, "story-script", "assets/story/hmr.txt", "text", script_text.encode("utf-8")),
            entry(unit_key, "other", "assets/unit-g.png"),
            entry(stand_key, "charastand", "assets/stand-g.png"),
            entry(icon_key, "icon", "assets/icon-g.png"),
        ],
    )
    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([unit_key, stand_key, icon_key])),
        source_mode="official_cdn",
    )

    payloads = module.build_derived(index, game_root)
    catalog = json.loads(payloads["catalog.json"])

    assert catalog["metadataSource"] == "official_script"
    assert catalog["stories"] == [
        {
            "key": script_key,
            "title": "これは公式タイトル",
            "series": "tavern",
            "character_id": "100101000",
            "part": 1,
            "parts": 1,
            "playable": True,
            "blockers": [],
            "missing": [],
            "warnings": [],
            "ignored_count": 0,
            "program_path": f"stories/{script_key}.json",
        }
    ]
    assert len(catalog["characters"]) == 1
    assert catalog["characters"][0]["id"] == "100101000"
    assert catalog["characters"][0]["name"] == "アリス"
    roster = next(row for row in catalog["roster"] if row["id"] == "100101000")
    assert roster["name"] == "アリス"
    program = json.loads(payloads[f"stories/{script_key}.json"])
    assert program["story_key"] == script_key
    assert program["actors"]["chara_1"]["name"] == "アリス"


def test_build_derived_without_master_data_or_scripts_writes_empty_catalog(tmp_path):
    """既没有主数据、脚本，也没有上一代时产出空目录，而不是报错。"""
    from games.dotabyss.module import DotabyssModule

    icon = (
        "Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/G/"
        "Common_CharaIcon_M_109999000G.png"
    )
    module = DotabyssModule(
        parse_catalog(_catalog_with_keys([icon])),
        source_mode="official_cdn",
    )

    from types import SimpleNamespace

    icon_path = tmp_path / "library" / "dotabyss" / "assets" / "icon.png"
    icon_path.parent.mkdir(parents=True, exist_ok=True)
    icon_path.write_bytes(b"image")
    index = SimpleNamespace(
        schema=1,
        game="dotabyss",
        generation="g0001",
        source={"asset_version": "13814", "catalog_hash": "b" * 64},
        entries=[{
            "key": icon,
            "kind": "icon",
            "complete": True,
            "closure_issues": [],
            "files": [{"role": "texture", "path": "assets/icon.png", "bytes": 5}],
        }],
    )

    payloads = module.build_derived(index, tmp_path / "library" / "dotabyss")
    catalog = json.loads(payloads["catalog.json"])

    assert catalog["metadataSource"] == "official_catalog"
    assert catalog["stories"] == []
    assert catalog["characters"] == []
    assert [row["id"] for row in catalog["roster"]] == ["109999000"]
