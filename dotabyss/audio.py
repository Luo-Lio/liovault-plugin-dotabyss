"""DOTABYSS 音频导出：把一个 CRI ACB 拆成每条音轨一个文件。

ACB 是 CRI ADX2 的 cue 表。四类音源当前都是 HCA 编码，浏览器不能直接播放；
导出流程先用 ``cricodecs`` 解码成 PCM WAV，再用 AAC 编码器写成 M4A。M4A 能被
浏览器直接播放，也能显著降低资源库体积。

BGM 的音频流放在独立 AWB 里，ACB 只带 cue 表；调用方要把 AWB 字节一起传进来。
其余音频条目使用 ACB 自带的内嵌 AWB。

解码依赖 ``cricodecs``，编码依赖 ``av``（PyAV）。缺少任一工具都是**可诊断的失败**：
本模块抛 :class:`AudioToolingError`，由调用方记成导出失败，不静默跳过该条目。
"""

from __future__ import annotations

import re

from collector.audio import M4A_BRAND, RIFF_MAGIC, AudioToolingError, encode_aac

#: CRI 容器里的原始 ACB 以求表格魔数 ``@UTF`` 开头。
ACB_MAGIC = b"@UTF"

#: 独立音频流 AWB 的文件头。
AWB_MAGIC = b"AFS2"

#: 音轨名会直接成为落盘文件名，只允许单段安全字符。
CUE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")

__all__ = [
    "ACB_MAGIC",
    "AWB_MAGIC",
    "AudioToolingError",
    "audio_extension",
    "decode_acb",
    "encode_aac",
    "export_audio",
]


def audio_extension(data: bytes) -> str | None:
    """按容器魔数判断导出文件的扩展名。

    Args:
        data: 一条音轨的字节。

    Returns:
        str | None: ``.wav``、``.m4a``；都不是时为 ``None``。

    复杂度:
        时间 O(1)，空间 O(1)。
    """
    if data.startswith(RIFF_MAGIC):
        return ".wav"
    if len(data) >= 12 and data[4:8] == M4A_BRAND:
        return ".m4a"
    return None


def export_audio(
    raw: bytes,
    entries: list[dict],
    *,
    loader=None,
    decoder=None,
    awb: bytes | None = None,
    encoder=None,
) -> tuple[list[tuple[str, str, str, bytes]], list[str]]:
    """把包内的 ACB 导出成每条音轨一个文件。

    Args:
        raw: bundle 原始字节。
        entries: 该包中 ``role == "audio"`` 的条目，每项至少含 ``key``。
        loader: 可注入的包加载器，签名 ``loader(raw) -> 对象可迭代``；默认用 UnityPy。
        decoder: 可注入的解码器，签名 ``decoder(acb_bytes) -> [(音轨名, 音频字节)]``；
            默认用 :func:`decode_acb`。提供 ``awb`` 时按
            ``decoder(acb_bytes, awb=awb)`` 调用。
        awb: 流式 ACB 的独立音频流；BGM 需要，内嵌 AWB 的条目可省略。
        encoder: 可注入的编码器，签名 ``encoder(wav_bytes) -> m4a_bytes``；默认用
            :func:`encode_aac`。只有 WAV 音轨调用它，已有 M4A 音轨原样保留。

    Returns:
        tuple: 文件列表（元素为 ``(key, role, 落盘名, 音频字节)``）与失败原因列表。

    Raises:
        ValueError: ``entries`` 里的条目缺少 ``key``。

    复杂度:
        时间 O(ACB 字节 + 解出的 PCM 字节)，空间 O(单包全部音轨)。
    """
    if not entries:
        return [], []
    for entry in entries:
        if not str(entry.get("key", "")):
            raise ValueError("audio 条目缺少 key")
    key = str(entries[0]["key"])
    if len(entries) > 1:
        # 一个包对多个音频条目时无法把 cue 分派给具体条目，不猜。
        return [], [f"{key}: 一个包里有 {len(entries)} 个音频条目，无法确定音轨归属"]
    try:
        payloads = _acb_payloads(raw, loader)
    except Exception as exc:  # noqa: BLE001 - 整包解析失败要对每个条目报原因
        return [], [f"{key}: 读取失败:{exc!r}"]
    if not payloads:
        return [], [f"{key}: 包内没有 CriWare ACB 数据"]
    if len(payloads) > 1:
        # 多份 ACB 落在同一个包里时无法确定哪份属于哪个条目，不猜。
        return [], [f"{key}: 包内 CriWare ACB 不唯一({len(payloads)} 份)"]

    try:
        run = decoder or decode_acb
        tracks = run(payloads[0], awb=awb) if awb is not None else run(payloads[0])
    except AudioToolingError as exc:
        return [], [f"{key}: {exc}"]
    except Exception as exc:  # noqa: BLE001 - 解码库的异常类型不可控
        return [], [f"{key}: 解码失败:{exc!r}"]

    files: list[tuple[str, str, str, bytes]] = []
    failures: list[str] = []
    seen: set[str] = set()
    run_encoder = encoder if encoder is not None else encode_aac
    for cue, data in tracks:
        name = str(cue)
        if not CUE_NAME_RE.fullmatch(name):
            failures.append(f"{key}: 音轨名不能作为文件名:{name!r}")
            continue
        if name.casefold() in seen:
            failures.append(f"{key}: 音轨名重复:{name}")
            continue
        seen.add(name.casefold())
        extension = audio_extension(data)
        if extension is None:
            failures.append(f"{key}: 解码结果不是 WAV 或 M4A:{name}")
            continue
        if extension == ".wav":
            try:
                data = run_encoder(data)
            except Exception as exc:  # noqa: BLE001 - 注入编码器异常类型不可控
                failures.append(f"{key}: 编码失败:{exc!r}")
                continue
            if not isinstance(data, bytes) or audio_extension(data) != ".m4a":
                failures.append(f"{key}: 解码结果不是 WAV 或 M4A:{name}")
                continue
            extension = ".m4a"
        files.append((key, "audio", name + extension, data))
    return files, failures


def decode_acb(blob: bytes, *, awb: bytes | None = None) -> list[tuple[str, bytes]]:
    """用 ``cricodecs`` 把 ACB 拆成 ``(音轨名, 音频字节)`` 列表。

    HCA 音轨解码成 WAV；流式 BGM 的音频数据在独立 AWB 中，必须由调用方传入
    ``awb``。

    Args:
        blob: 从 bundle 的 MonoBehaviour 里取出的 ACB 字节。
        awb: 独立 AWB 字节；内嵌 AWB 的条目不需要。

    Returns:
        list[tuple[str, bytes]]: 每条 cue 的名字与解码后的 WAV 字节。

    Raises:
        AudioToolingError: 未安装 ``cricodecs``、ACB 里没有音轨，或流式音频
            缺少外部 AWB。

    复杂度:
        时间 O(音轨数 × 单轨采样数)，空间 O(解出后全部 PCM)。
    """
    try:
        from cricodecs import acb, awb as cri_awb, hca
    except ImportError as exc:
        raise AudioToolingError("缺少 cricodecs 解码器（pip install cricodecs）") from exc

    bank = acb.Acb.load_bytes(blob)
    count = int(bank.waveform_count)
    if count <= 0:
        raise AudioToolingError("ACB 不含音轨")
    external = None
    if not bank.has_embedded_awb:
        if awb is None:
            raise AudioToolingError("ACB 的音频流在外部 AWB 中，未提供该文件")
        try:
            external = cri_awb.Awb.load_bytes(awb)
        except Exception as exc:  # noqa: BLE001 - 解码库异常类型不可控
            raise AudioToolingError(f"外部 AWB 无法解析:{exc!r}") from exc
    tracks: list[tuple[str, bytes]] = []
    for index in range(count):
        if external is not None:
            entry = bank.waveform_awb_entry(index, external)
            payload = external.file_bytes(entry.awb_index)
        else:
            payload = bank.waveform_bytes(index)
        tracks.append((str(bank.waveform_name(index)), _audio_payload(payload, hca)))
    return tracks


def _audio_payload(payload: bytes, hca) -> bytes:
    """把一条 CRI HCA 音轨解码成 PCM WAV。

    Args:
        payload: ACB/AWB 里的原始 HCA 音轨字节。
        hca: 已导入的 ``cricodecs.hca`` 模块。

    Returns:
        bytes: HCA 音轨解码后的 WAV 字节。

    Raises:
        AudioToolingError: HCA 解码失败。

    复杂度:
        时间 O(采样数)，空间 O(WAV 字节)。
    """
    if audio_extension(payload) == ".m4a":
        return payload
    try:
        return hca.decode(payload)
    except Exception as exc:  # noqa: BLE001 - 解码库异常类型不可控
        raise AudioToolingError(f"HCA 解码失败:{exc!r}") from exc


def _acb_payloads(raw: bytes, loader=None) -> list[bytes]:
    """取出包内所有 MonoBehaviour 里的 ``@UTF`` ACB 字节。

    ACB 不走 Unity 的 TextAsset，而是塞在 CriWare 组件的 ``references``
    序列化字段里；``data`` 字段是字节数组。

    Args:
        raw: bundle 原始字节。
        loader: 可注入的包加载器；默认用 UnityPy。

    Returns:
        list[bytes]: 找到的 ACB 字节，按对象顺序。

    复杂度:
        时间 O(包字节)，空间 O(ACB 字节)。
    """
    objects = list(loader(raw) if loader is not None else _objects(raw))
    found: list[bytes] = []
    for obj in objects:
        try:
            if obj.type.name != "MonoBehaviour":
                continue
            tree = obj.read_typetree()
        except Exception:  # noqa: BLE001 - 读不出的对象不参与候选
            continue
        for reference in (tree.get("references") or {}).get("RefIds") or []:
            data = (reference.get("data") or {}).get("data")
            if not data:
                continue
            blob = bytes(bytearray(data))
            if blob.startswith(ACB_MAGIC):
                found.append(blob)
                break
    return found


def _objects(raw: bytes):
    """用 UnityPy 加载 bundle 对象。

    Args:
        raw: bundle 原始字节。

    Returns:
        UnityPy 环境对象上可迭代的对象集合。
    """
    import UnityPy

    return UnityPy.load(raw).objects
