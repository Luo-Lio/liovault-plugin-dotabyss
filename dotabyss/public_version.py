"""DOTABYSS 公开版本解析：从 WebGL 客户端派生密钥并读取官方资源版本。

游戏的 PC 客户端从登录后的签名地址更新内容，公开 CDN 的固定目录只服务基础
版本；但官方还给 WebGL 公开客户端提供了 ``/version`` 接口。该接口的响应是
AES-256-CBC 封包，密钥由公开客户端的 ``SecretKey`` / ``CryptoKey`` 与
``production`` 配置派生，不需要账号或 Cookie。

解析结果给出当前公开资源版本和对应的 catalog 地址，供更新检查与下载清单
刷新使用。实现只读公开客户端里的版本常量，不保存账号凭据或会话信息。

参考实现为 DMMgame-Character-Vault 的公开版本协议；这里复刻协议行为，代码按
本项目的结构与错误口径重写。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import struct
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

#: 公开资源域；catalog 与 bundle 都在它下面按版本分目录。
PUBLIC_ORIGIN = "https://api.abyss-prod-r18.dotabyss.dmmgames.com"
#: WebGL 公开客户端入口。
PUBLIC_CLIENT_URL = PUBLIC_ORIGIN + "/resources/webgl/r18/app/Build/WebGL.data.br"
#: 公开版本接口。
PUBLIC_VERSION_URL = PUBLIC_ORIGIN + "/version"
#: 客户端容器魔数。
UNITY_WEB_DATA_MAGIC = b"UnityWebData1.0\0"
#: 公开客户端与解压后的体积护栏。
MAX_CLIENT_BYTES = 192 * 1024 * 1024
MAX_CONTAINER_BYTES = 256 * 1024 * 1024
#: 版本接口响应上限。
MAX_VERSION_BYTES = 128 * 1024
#: 缓存文件版本。
CACHE_VERSION = 1
#: 版本号格式：官方只返回十进制数字串。
_ASSET_VERSION_RE = re.compile(r"[1-9][0-9]{0,11}")
#: 会话封包格式。
_SESSION_RE = re.compile(r's:(\d{1,4}):"([^"\r\n]+)";')


@dataclass(frozen=True)
class PublicVersion:
    """一次公开版本解析的结果。

    Attributes:
        asset_version: 官方资源版本号（十进制字符串）。
        bundle_base: 该版本的 bundle 根地址，以 ``/`` 结尾。
        catalog_url: 该版本的 ``catalog_1.bin`` 地址。
        hash_url: 该版本的 ``catalog_1.hash`` 地址。
    """

    asset_version: str
    bundle_base: str
    catalog_url: str
    hash_url: str


def public_bundle_base(asset_version: str) -> str:
    """按资源版本拼出公开发布的 bundle 根地址。

    Args:
        asset_version: 官方资源版本号。

    Returns:
        str: ``https://…/resources/webgl/r18/aas/<版本>/aa/``。

    Raises:
        ValueError: 版本号格式不符，避免把任意文本拼进地址。

    复杂度:
        时间/空间 O(1)。
    """
    if _ASSET_VERSION_RE.fullmatch(asset_version) is None:
        raise ValueError(f"DOTABYSS 资源版本格式无效: {asset_version!r}")
    return f"{PUBLIC_ORIGIN}/resources/webgl/r18/aas/{asset_version}/aa/"


def _request(url: str, opener: Any, label: str, *, limit: int, timeout: float) -> bytes:
    """读取一个公开地址，拒绝空响应、超限内容与错误状态。

    Args:
        url: 请求地址。
        opener: 提供 ``open(request, timeout=...)`` 的对象。
        label: 错误信息里的资源名。
        limit: 允许的最大响应字节数。
        timeout: 单次请求超时秒数。

    Returns:
        bytes: 响应体。

    Raises:
        RuntimeError: 网络失败、HTTP 错误、空响应或超过护栏。

    复杂度:
        时间 O(响应字节数)，空间 O(响应字节数)。
    """
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
        ),
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    try:
        with opener.open(
            urllib.request.Request(url, headers=headers), timeout=timeout
        ) as response:
            payload = response.read(limit + 1)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"公开{label}请求失败：HTTP {exc.code}（{url}）") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"公开{label}请求失败：{exc.reason}") from exc
    except TimeoutError as exc:
        raise RuntimeError(f"公开{label}请求超时：{url}") from exc
    if not payload:
        raise RuntimeError(f"公开{label}为空：{url}")
    if len(payload) > limit:
        raise RuntimeError(f"公开{label}超过 {limit} 字节护栏：{url}")
    return payload


def _unpad(payload: bytes) -> bytes:
    """去掉 PKCS#7 填充；填充不合法时原样返回。

    Node 的 ``createDecipheriv`` 默认自动去填充，Python 的 ``cryptography`` 不会，
    协议解析需要显式补齐这一行为。
    """
    if not payload:
        return payload
    size = payload[-1]
    if 1 <= size <= 16 and payload.endswith(bytes([size]) * size):
        return payload[:-size]
    return payload


def _aes_cbc_decrypt(key: bytes, iv: bytes, payload: bytes) -> bytes:
    """用 AES-256-CBC 解密一段数据，不去填充。

    Args:
        key: 32 字节密钥。
        iv: 16 字节初始向量。
        payload: 16 字节对齐的密文。

    Returns:
        bytes: 明文（可能带填充）。

    Raises:
        RuntimeError: 未安装 ``cryptography`` 或参数长度不符。

    复杂度:
        时间 O(密文字节数)，空间 O(密文字节数)。
    """
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    except ImportError as exc:  # pragma: no cover - 依赖缺失时的可读错误
        raise RuntimeError(
            "读取 DOTABYSS 公开版本需要 cryptography；请执行 pip install cryptography"
        ) from exc
    if len(key) != 32 or len(iv) != 16 or not payload or len(payload) % 16:
        raise RuntimeError("公开版本封包的密钥或密文长度无效")
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    decryptor = cipher.decryptor()
    return decryptor.update(payload) + decryptor.finalize()


def unpack_client_container(raw: bytes) -> dict[str, bytes]:
    """解析 ``UnityWebData1.0`` 容器，返回文件名到内容的映射。

    Args:
        raw: 解压后的容器字节。

    Returns:
        dict[str, bytes]: 容器内文件。

    Raises:
        RuntimeError: 魔数、目录表或文件范围无效。

    复杂度:
        时间 O(目录表 + 文件总字节)，空间 O(文件总字节)。
    """
    if len(raw) < 20 or not raw.startswith(UNITY_WEB_DATA_MAGIC):
        raise RuntimeError("DOTABYSS 公开客户端不是 UnityWebData 容器")
    header = struct.unpack_from("<I", raw, 16)[0]
    if header < 20 or header > len(raw):
        raise RuntimeError("DOTABYSS 公开客户端目录越界")
    files: dict[str, bytes] = {}
    at = 20
    while at < header:
        if at + 12 > header:
            raise RuntimeError("DOTABYSS 公开客户端目录越界")
        offset, length, size = struct.unpack_from("<III", raw, at)
        at += 12
        if not size or size > 4096 or at + size > header:
            raise RuntimeError("DOTABYSS 公开客户端文件名越界")
        name = raw[at:at + size].decode("utf-8", "replace")
        at += size
        if offset < header or offset + length > len(raw):
            raise RuntimeError("DOTABYSS 公开客户端文件越界")
        if name in files:
            raise RuntimeError(f"DOTABYSS 公开客户端包含重复文件: {name}")
        files[name] = raw[offset:offset + length]
    return files


def metadata_constants(metadata: bytes) -> dict[str, bytes]:
    """从 IL2CPP 元数据里读出 ``SecretKey`` 与 ``CryptoKey``。

    只支持 IL2CPP 39 的固定布局；版本或字段布局变化时直接报错，不猜偏移。

    Args:
        metadata: ``global-metadata.dat`` 字节。

    Returns:
        dict[str, bytes]: 两个常量。

    Raises:
        RuntimeError: 版本、段边界或字段布局不符合预期。

    复杂度:
        时间 O(元数据字节数)，空间 O(常量字节数)。
    """
    if len(metadata) < 380 or struct.unpack_from("<I", metadata, 0)[0] != 0xFAB11BAF:
        raise RuntimeError("DOTABYSS 公开客户端元数据魔数不符")
    version = struct.unpack_from("<I", metadata, 4)[0]
    if version != 39:
        raise RuntimeError(f"暂不支持 DOTABYSS 公开客户端元数据版本 {version}")

    def section(index: int) -> bytes:
        """按段索引读取一段元数据，越界时报错。"""
        at = 8 + index * 12
        offset, size, _count = struct.unpack_from("<III", metadata, at)
        if offset + size > len(metadata):
            raise RuntimeError("DOTABYSS 公开客户端元数据段越界")
        return metadata[offset:offset + size]

    strings = section(2)
    types = section(19)
    fields = section(11)
    defaults = section(7)
    data = section(8)

    def name(index: int) -> str:
        """读取字符串表里的一个以 NUL 结尾的名称。"""
        end = strings.find(b"\0", index)
        if index >= len(strings) or end < 0:
            raise RuntimeError("DOTABYSS 公开客户端元数据名称无效")
        return strings[index:end].decode("utf-8", "replace")

    selected: dict[int, str] = {}
    for at in range(0, len(types) - 81, 82):
        if name(struct.unpack_from("<I", types, at)[0]) != "Crypto":
            continue
        if name(struct.unpack_from("<I", types, at + 4)[0]) != "Absl.Cryptography":
            continue
        first = struct.unpack_from("<i", types, at + 26)[0]
        count = struct.unpack_from("<H", types, at + 62)[0]
        if first < 0 or first + count > len(fields) // 12:
            raise RuntimeError("DOTABYSS 公开客户端字段越界")
        for index in range(first, first + count):
            field = name(struct.unpack_from("<I", fields, index * 12)[0])
            if field in {"SecretKey", "CryptoKey"}:
                selected[index] = field

    result: dict[str, bytes] = {}
    for at in range(0, len(defaults) - 11, 12):
        field = selected.get(struct.unpack_from("<i", defaults, at)[0])
        if field is None:
            continue
        offset = struct.unpack_from("<i", defaults, at + 8)[0]
        if offset < 0 or offset >= len(data):
            raise RuntimeError("DOTABYSS 公开客户端版本常量越界")
        encoded = data[offset]
        if not encoded or encoded >= 128 or encoded % 2:
            raise RuntimeError("DOTABYSS 公开客户端版本常量格式已变化")
        end = offset + 1 + encoded // 2
        if end > len(data):
            raise RuntimeError("DOTABYSS 公开客户端版本常量越界")
        result[field] = data[offset + 1:end]
    if set(result) != {"SecretKey", "CryptoKey"}:
        raise RuntimeError("DOTABYSS 公开客户端缺少版本常量")
    return result


def production_config(player: bytes) -> bytes:
    """从公开客户端的 ``data.unity3d`` 里取出 ``production`` TextAsset。

    Args:
        player: ``data.unity3d`` 字节。

    Returns:
        bytes: TextAsset 内容。

    Raises:
        RuntimeError: 未安装 UnityPy、缺少该对象或内容超限。

    复杂度:
        时间 O(客户端对象数)，空间 O(客户端字节数)。
    """
    try:
        import UnityPy
    except ImportError as exc:
        raise RuntimeError(
            "读取 DOTABYSS 公开版本需要 UnityPy；请执行 pip install UnityPy"
        ) from exc
    environment = UnityPy.load(player)
    for obj in environment.objects:
        if obj.type.name != "TextAsset":
            continue
        parsed = obj.parse_as_dict()
        if parsed.get("m_Name") != "production":
            continue
        raw = parsed.get("m_Script")
        if isinstance(raw, str):
            raw = raw.encode("utf-8", "surrogateescape")
        if not raw or len(raw) > 1024 * 1024:
            raise RuntimeError("DOTABYSS 公开客户端 production 配置无效")
        return bytes(raw)
    raise RuntimeError("DOTABYSS 公开客户端缺少 production 配置")


def _config_app_key(production: bytes, constants: dict[str, bytes]) -> bytes:
    """从 ``production`` 配置派生 ``OlgBaseApi_AppKey``。

    配置是「长度前缀 + base64(iv + 密文)」的序列，按 32 字节 HMAC 密钥解密，
    字段两两成对。只取版本接口需要的那一个键。

    Args:
        production: TextAsset 内容。
        constants: ``SecretKey`` 与 ``CryptoKey``。

    Returns:
        bytes: 32 字节应用密钥。

    Raises:
        RuntimeError: 配置结构或字段不符合预期。

    复杂度:
        时间 O(配置字节数)，空间 O(配置字节数)。
    """
    key = hmac.new(constants["SecretKey"], constants["CryptoKey"], hashlib.sha256).digest()
    values: list[str] = []
    at = 0
    while at < len(production):
        size = 0
        shift = 0
        while True:
            if at >= len(production) or shift > 28:
                raise RuntimeError("DOTABYSS 公开客户端配置长度无效")
            byte = production[at]
            at += 1
            size += (byte & 0x7F) << shift
            shift += 7
            if not byte & 0x80:
                break
        if not size or size > 65536 or at + size > len(production):
            raise RuntimeError("DOTABYSS 公开客户端配置越界")
        try:
            encoded = base64.b64decode(production[at:at + size], validate=True)
        except ValueError as exc:
            raise RuntimeError("DOTABYSS 公开客户端配置编码无效") from exc
        at += size
        if len(encoded) <= 16 or len(encoded) % 16:
            raise RuntimeError("DOTABYSS 公开客户端配置密文长度无效")
        values.append(
            _unpad(_aes_cbc_decrypt(key, encoded[:16], encoded[16:])).decode("utf-8", "replace")
        )
    if len(values) % 2 != 1:
        raise RuntimeError("DOTABYSS 公开客户端配置字段不完整")
    for index in range(1, len(values) - 1, 2):
        if values[index] != "OlgBaseApi_AppKey":
            continue
        candidate = values[index + 1]
        if not candidate.startswith("base64:"):
            break
        try:
            app_key = base64.b64decode(candidate[7:], validate=True)
        except ValueError as exc:
            raise RuntimeError("DOTABYSS 公开版本密钥编码无效") from exc
        if len(app_key) != 32:
            raise RuntimeError("DOTABYSS 公开版本密钥长度无效")
        return app_key
    raise RuntimeError("DOTABYSS 公开客户端缺少 OlgBaseApi_AppKey")


def bootstrap_key(
    cache_dir: str | Path,
    *,
    opener: Any | None = None,
    refresh: bool = False,
    timeout: float = 300,
) -> bytes:
    """取得公开版本接口密钥；优先读缓存。

    Args:
        cache_dir: 缓存根；密钥与客户端落在 ``<cache>/public/``。
        opener: 可注入 opener；``None`` 时使用 TLS 1.3 直连。
        refresh: ``True`` 时忽略已缓存的密钥，重新解析客户端。
        timeout: 下载公开客户端的超时秒数。

    Returns:
        bytes: 32 字节密钥。

    Raises:
        RuntimeError: 客户端下载、容器解析或密钥派生失败。

    复杂度:
        缓存命中时 O(1)；未命中时 O(客户端下载与解析)。
    """
    root = Path(cache_dir) / "public"
    root.mkdir(parents=True, exist_ok=True)
    key_file = root / "bootstrap.json"
    if not refresh and key_file.is_file():
        try:
            cached = json.loads(key_file.read_text(encoding="utf-8"))
            if cached.get("version") == CACHE_VERSION:
                key = base64.b64decode(cached.get("key", ""), validate=True)
                if len(key) == 32:
                    return key
        except (OSError, ValueError, TypeError):
            pass

    active = opener if opener is not None else _default_opener()
    client_file = root / "WebGL.data.br"
    if not refresh and client_file.is_file() and client_file.stat().st_size <= MAX_CLIENT_BYTES:
        raw = client_file.read_bytes()
    else:
        raw = _request(
            PUBLIC_CLIENT_URL, active, "客户端", limit=MAX_CLIENT_BYTES, timeout=timeout
        )
        client_file.write_bytes(raw)
    if raw.startswith(UNITY_WEB_DATA_MAGIC):
        container = raw
    else:
        try:
            import brotli
        except ImportError as exc:
            raise RuntimeError(
                "解压 DOTABYSS 公开客户端需要 brotli；请执行 pip install brotli"
            ) from exc
        container = brotli.decompress(raw)
    if len(container) > MAX_CONTAINER_BYTES:
        raise RuntimeError("DOTABYSS 公开客户端解压后超过体积护栏")
    files = unpack_client_container(container)
    metadata = files.get("Il2CppData/Metadata/global-metadata.dat")
    player = files.get("data.unity3d")
    if not metadata or not player:
        raise RuntimeError("DOTABYSS 公开客户端缺少版本配置文件")
    constants = metadata_constants(metadata)
    key = _config_app_key(production_config(player), constants)
    payload = json.dumps(
        {
            "version": CACHE_VERSION,
            "key": base64.b64encode(key).decode("ascii"),
            "clientDigest": hashlib.sha256(raw).hexdigest(),
        },
        ensure_ascii=False,
    )
    key_file.write_text(payload + "\n", encoding="utf-8")
    return key


def decode_version(
    body: bytes, session_header: str | None, key: bytes
) -> PublicVersion:
    """解析 ``/version`` 响应，返回公开资源版本。

    Args:
        body: 响应体。
        session_header: ``x-olg-session`` 响应头。
        key: 32 字节公开版本密钥。

    Returns:
        PublicVersion: 版本与 catalog 地址。

    Raises:
        RuntimeError: 封包、会话或响应字段不符合预期。

    复杂度:
        时间 O(响应字节数)，空间 O(响应字节数)。
    """
    if not session_header:
        raise RuntimeError("DOTABYSS 公开版本响应缺少会话封包")
    if len(session_header) > 8192:
        raise RuntimeError("DOTABYSS 公开版本会话封包过长")
    try:
        envelope = json.loads(base64.b64decode(urllib.parse.unquote(session_header)))
    except (ValueError, TypeError) as exc:
        raise RuntimeError("DOTABYSS 公开版本会话封包无效") from exc
    if not isinstance(envelope, dict):
        raise RuntimeError("DOTABYSS 公开版本会话封包无效")
    iv_text = envelope.get("iv")
    value_text = envelope.get("value")
    mac_text = envelope.get("mac")
    if envelope.get("tag") or not all(
        isinstance(item, str) for item in (iv_text, value_text, mac_text)
    ):
        raise RuntimeError("DOTABYSS 公开版本会话封包字段无效")
    if re.fullmatch(r"[a-f0-9]{64}", mac_text) is None:
        raise RuntimeError("DOTABYSS 公开版本会话 MAC 格式无效")
    expected = hmac.new(key, (iv_text + value_text).encode(), hashlib.sha256).digest()
    if not hmac.compare_digest(expected, bytes.fromhex(mac_text)):
        raise RuntimeError("DOTABYSS 公开版本会话校验失败")
    try:
        serialized = _unpad(
            _aes_cbc_decrypt(
                key, base64.b64decode(iv_text, validate=True), base64.b64decode(value_text, validate=True)
            )
        ).decode("utf-8")
    except (ValueError, TypeError) as exc:
        raise RuntimeError("DOTABYSS 公开版本会话解密失败") from exc
    match = _SESSION_RE.fullmatch(serialized)
    if match is None or len(match.group(2).encode("utf-8")) != int(match.group(1)):
        raise RuntimeError("DOTABYSS 公开版本会话内容无效")
    session = match.group(2)
    body_key = hmac.new(key, session.encode("utf-8"), hashlib.sha256).digest()
    if len(body) < 32 or len(body) % 16:
        raise RuntimeError("DOTABYSS 公开版本响应体长度无效")
    try:
        declared = _unpad(
            _aes_cbc_decrypt(body_key, body[:16], body[16:])
        ).decode("utf-8")
        payload = json.loads(declared)
    except (ValueError, TypeError) as exc:
        raise RuntimeError("DOTABYSS 公开版本响应解密失败") from exc
    versions = payload.get("versions") if isinstance(payload, dict) else None
    values = versions.get("AssetVersionWebDmmR18") if isinstance(versions, dict) else None
    if payload.get("status") != "OK" or not isinstance(values, list) or len(values) != 1:
        raise RuntimeError("DOTABYSS 公开版本响应缺少 R18 资源版本")
    asset_version = values[0]
    if not isinstance(asset_version, str) or _ASSET_VERSION_RE.fullmatch(asset_version) is None:
        raise RuntimeError(f"DOTABYSS 公开资源版本无效: {asset_version!r}")
    base = public_bundle_base(asset_version)
    return PublicVersion(
        asset_version=asset_version,
        bundle_base=base,
        catalog_url=base + "catalog_1.bin",
        hash_url=base + "catalog_1.hash",
    )


def _default_opener() -> Any:
    """返回访问公开资源所需的 TLS 1.3 直连 opener。"""
    from collector.fetch import tls13_opener

    return tls13_opener()


def _version_request(opener: Any, timeout: float) -> tuple[bytes, str | None]:
    """请求 ``/version`` 并同时取回响应体与会话头。

    Args:
        opener: 提供 ``open(request, timeout=...)`` 的对象。
        timeout: 单次请求超时秒数。

    Returns:
        tuple[bytes, str | None]: 响应体与 ``x-olg-session``。

    Raises:
        RuntimeError: 网络失败、HTTP 错误、空响应或超过体积护栏。

    复杂度:
        时间 O(响应字节数)，空间 O(响应字节数)。
    """
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
        ),
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    try:
        with opener.open(
            urllib.request.Request(PUBLIC_VERSION_URL, headers=headers), timeout=timeout
        ) as response:
            body = response.read(MAX_VERSION_BYTES + 1)
            session = response.headers.get("x-olg-session")
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"DOTABYSS 公开版本请求失败：HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"DOTABYSS 公开版本请求失败：{exc.reason}") from exc
    except TimeoutError as exc:
        raise RuntimeError("DOTABYSS 公开版本请求超时") from exc
    if not body:
        raise RuntimeError("DOTABYSS 公开版本响应为空")
    if len(body) > MAX_VERSION_BYTES:
        raise RuntimeError("DOTABYSS 公开版本响应超过体积护栏")
    return body, session


def resolve_public_version(
    cache_dir: str | Path,
    *,
    opener: Any | None = None,
    refresh: bool = True,
    timeout: float = 60,
) -> PublicVersion:
    """读取官方公开资源版本。

    先尝试缓存的密钥；解包失败时重新解析一次公开客户端，以应对客户端轮换密钥。
    ``refresh=False`` 时只读缓存，供打开更新中心这类不该联网的场景使用。

    Args:
        cache_dir: 缓存根。
        opener: 可注入 opener。
        refresh: ``True`` 时请求 ``/version``；``False`` 只读缓存。
        timeout: 单次请求超时秒数。

    Returns:
        PublicVersion: 当前公开版本。

    Raises:
        RuntimeError: 协议失败，或 ``refresh=False`` 时没有缓存。
        FileNotFoundError: ``refresh=False`` 且缓存不存在。

    复杂度:
        时间 O(客户端解析或一次网络往返)，空间 O(响应字节数)。
    """
    root = Path(cache_dir) / "public"
    version_file = root / "version.json"
    if not refresh:
        try:
            cached = json.loads(version_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise FileNotFoundError("DOTABYSS 公开版本缓存不存在")
        asset_version = cached.get("assetVersion")
        if not isinstance(asset_version, str):
            raise FileNotFoundError("DOTABYSS 公开版本缓存无效")
        base = public_bundle_base(asset_version)
        return PublicVersion(
            asset_version=asset_version,
            bundle_base=base,
            catalog_url=base + "catalog_1.bin",
            hash_url=base + "catalog_1.hash",
        )

    active = opener if opener is not None else _default_opener()
    key = bootstrap_key(cache_dir, opener=active, timeout=max(timeout, 30))
    for attempt in range(2):
        body, session_header = _version_request(active, timeout)
        try:
            version = decode_version(body, session_header, key)
        except RuntimeError:
            if attempt:
                raise
            key = bootstrap_key(cache_dir, opener=active, refresh=True, timeout=max(timeout, 30))
            continue
        payload = json.dumps(
            {
                "version": CACHE_VERSION,
                "assetVersion": version.asset_version,
                "checkedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            },
            ensure_ascii=False,
        )
        root.mkdir(parents=True, exist_ok=True)
        version_file.write_text(payload + "\n", encoding="utf-8")
        return version
    raise RuntimeError("DOTABYSS 公开版本协议已变化")
