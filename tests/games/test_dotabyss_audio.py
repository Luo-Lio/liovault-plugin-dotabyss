"""DOTABYSS 音效导出的合成测试。"""

import io
import math
import struct
import wave
from types import SimpleNamespace

import pytest

from games.dotabyss.audio import AudioToolingError, encode_aac, export_audio

ACB_KEY = (
    "general-sound-cri_assets_assets_project_lazyassets_general_sound_cri_pc_"
    "workunit_novel_se_se4800018.acb_5e13310921e440ea2274daf44d9bf3d6.bundle"
)


class _Object:
    """伪造一个带 CriWare 序列化字段的 MonoBehaviour。"""

    def __init__(self, payload: bytes):
        self.type = SimpleNamespace(name="MonoBehaviour")
        self._tree = {
            "references": {"RefIds": [{"rid": 1000, "data": {"data": list(payload)}}]},
        }

    def read_typetree(self):
        """返回序列化字段树。"""
        return self._tree


class _Broken:
    """读 typetree 就抛错的对象。"""

    type = SimpleNamespace(name="MonoBehaviour")

    def read_typetree(self):
        """模拟损坏的序列化数据。"""
        raise ValueError("bad tree")


def _loader(*payloads):
    """构造固定返回给定对象的包加载器。"""
    return lambda raw: [obj for obj in payloads]


def _fake_wav(tag: bytes = b"data") -> bytes:
    """构造一个以 RIFF 开头的假音频。"""
    return b"RIFF" + tag


def _pcm_wav(*, channels: int = 1, sample_rate: int = 8_000, frames: int = 1) -> bytes:
    """构造 16-bit PCM WAV，供编码器边界测试使用。"""
    samples = []
    for index in range(frames):
        value = int(10_000 * math.sin(2 * math.pi * 440 * index / sample_rate))
        samples.extend([value] * channels)
    payload = struct.pack(f"<{len(samples)}h", *samples)
    output = io.BytesIO()
    with wave.open(output, "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(payload)
    return output.getvalue()


def _encoded_m4a() -> bytes:
    """构造可被容器探测识别的合成 M4A。"""
    return b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 8


def test_export_audio_splits_one_acb_into_one_file_per_track():
    """一个 ACB 里的每条音轨各落成一份 M4A，文件名就是 cue 名。"""
    loader = _loader(_Object(b"@UTF\x00\x00"))
    decoder = lambda blob: [("se4800018", _fake_wav(b"a")), ("se4800019", _fake_wav(b"b"))]

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=loader, decoder=decoder,
                                   encoder=lambda data: _encoded_m4a())

    assert failures == []
    assert [(key, role, name) for key, role, name, _ in files] == [
        (ACB_KEY, "audio", "se4800018.m4a"),
        (ACB_KEY, "audio", "se4800019.m4a"),
    ]
    assert [data for _, _, _, data in files] == [_encoded_m4a(), _encoded_m4a()]


def test_export_audio_passes_the_acb_bytes_to_the_decoder():
    """解码器收到的必须是去掉引用包装后的 ACB 字节。"""
    seen = []
    loader = _loader(_Object(b"@UTF\x01\x02\x03"))
    decoder = lambda blob: seen.append(blob) or [("se1", _fake_wav())]

    export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}], loader=loader,
                 decoder=decoder, encoder=lambda data: _encoded_m4a())

    assert seen == [b"@UTF\x01\x02\x03"]


def test_export_audio_reports_missing_acb_without_raising():
    """包里没有 CriWare 数据时记成失败，不抛异常。"""
    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(), decoder=lambda blob: [])

    assert files == []
    assert failures == [f"{ACB_KEY}: 包内没有 CriWare ACB 数据"]


def test_export_audio_refuses_ambiguous_bundles():
    """同一个包出现两份 ACB 时不猜归属，直接报失败。"""
    loader = _loader(_Object(b"@UTF\x00"), _Object(b"@UTF\x01"))

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=loader, decoder=lambda blob: [])

    assert files == []
    assert failures == [f"{ACB_KEY}: 包内 CriWare ACB 不唯一(2 份)"]


def test_export_audio_ignores_non_acb_payloads():
    """不是 @UTF 开头的字节数组不算 ACB，避免把别的声音容器当 cue 表。"""
    loader = _loader(_Object(b"AFS2\x00\x00"))

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=loader, decoder=lambda blob: [])

    assert files == []
    assert failures == [f"{ACB_KEY}: 包内没有 CriWare ACB 数据"]


def test_export_audio_reports_missing_decoder_with_reason():
    """缺少解码器时要把可执行的提示写进失败原因。"""

    def decoder(blob):
        raise AudioToolingError("缺少 cricodecs 解码器（pip install cricodecs）")

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(_Object(b"@UTF\x00")), decoder=decoder)

    assert files == []
    assert failures == [f"{ACB_KEY}: 缺少 cricodecs 解码器（pip install cricodecs）"]


def test_export_audio_accepts_m4a_tracks_and_keeps_their_container():
    """M4A 音轨原样落成 .m4a，且不调用编码器。"""
    m4a = _encoded_m4a()
    calls = []
    decoder = lambda blob: [("vc_1", m4a)]

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(_Object(b"@UTF\x00")), decoder=decoder,
                                   encoder=lambda data: calls.append(data))

    assert failures == []
    assert [(name, data) for _, _, name, data in files] == [("vc_1.m4a", m4a)]
    assert calls == []


def test_export_audio_passes_external_awb_to_the_decoder():
    """流式 BGM 要把独立 AWB 字节交给解码器。"""
    seen = []

    def decoder(blob, *, awb=None):
        seen.append((blob, awb))
        return [("bgm0024", b"\x00\x00\x00\x18ftypisom" + b"\x00" * 8)]

    files, failures = export_audio(
        b"raw", [{"key": ACB_KEY, "role": "audio"}],
        loader=_loader(_Object(b"@UTF\x00")), decoder=decoder, awb=b"AFS2awb",
    )

    assert failures == []
    assert [name for _, _, name, _ in files] == ["bgm0024.m4a"]
    assert seen == [(b"@UTF\x00", b"AFS2awb")]


def test_export_audio_rejects_tracks_that_are_not_playable_audio():
    """既不是 WAV 也不是 M4A 的容器被拒绝，而不是写成坏文件。"""
    decoder = lambda blob: [("se4800018", b"OggS\x00")]

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(_Object(b"@UTF\x00")), decoder=decoder)

    assert files == []
    assert failures == [f"{ACB_KEY}: 解码结果不是 WAV 或 M4A:se4800018"]


def test_export_audio_rejects_unsafe_and_duplicate_names():
    """含路径分隔符或重复的音轨名不能落盘，必须逐条报出来。"""
    decoder = lambda blob: [
        ("../escape", _fake_wav()),
        ("se1", _fake_wav()),
        ("se1", _fake_wav(b"dup")),
    ]

    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(_Object(b"@UTF\x00")), decoder=decoder,
                                   encoder=lambda data: _encoded_m4a())

    assert [name for _, _, name, _ in files] == ["se1.m4a"]
    assert failures == [
        f"{ACB_KEY}: 音轨名不能作为文件名:'../escape'",
        f"{ACB_KEY}: 音轨名重复:se1",
    ]


def test_export_audio_handles_empty_entries():
    """没有音频条目时不解析包，直接返回空结果。"""
    called = []

    def loader(raw):
        called.append(raw)
        return []

    assert export_audio(b"raw", [], loader=loader) == ([], [])
    assert called == []


def test_export_audio_reports_unreadable_objects_once_per_entry():
    """单条数据读不出来时报出原因，而不是整批静默消失。"""
    files, failures = export_audio(b"raw", [{"key": ACB_KEY, "role": "audio"}],
                                   loader=_loader(_Broken()), decoder=lambda blob: [])

    assert files == []
    assert failures == [f"{ACB_KEY}: 包内没有 CriWare ACB 数据"]


def test_export_audio_records_encoder_failure_and_continues():
    """一条音轨编码失败时记失败，后续音轨仍能导出。"""
    decoder = lambda blob: [("se1", _fake_wav(b"bad")), ("se2", _fake_wav(b"ok"))]

    def encoder(data):
        if data.endswith(b"bad"):
            raise ValueError("encoder broke")
        return _encoded_m4a()

    files, failures = export_audio(
        b"raw", [{"key": ACB_KEY, "role": "audio"}],
        loader=_loader(_Object(b"@UTF\x00")), decoder=decoder, encoder=encoder,
    )

    assert [name for _, _, name, _ in files] == ["se2.m4a"]
    assert failures == [f"{ACB_KEY}: 编码失败:ValueError('encoder broke')"]


def test_export_audio_rejects_invalid_encoder_output():
    """编码器返回非 M4A 容器时不写出坏文件。"""
    decoder = lambda blob: [("se1", _fake_wav())]

    files, failures = export_audio(
        b"raw", [{"key": ACB_KEY, "role": "audio"}],
        loader=_loader(_Object(b"@UTF\x00")), decoder=decoder,
        encoder=lambda data: b"not an ftyp container",
    )

    assert files == []
    assert failures == [f"{ACB_KEY}: 解码结果不是 WAV 或 M4A:se1"]


def test_encode_aac_encodes_half_second_sine_wave():
    """真实 AAC 编码保留时长，并显著小于源 WAV。"""
    av = pytest.importorskip("av")
    wav = _pcm_wav(sample_rate=44_100, frames=22_050)

    encoded = encode_aac(wav)

    assert encoded[4:8] == b"ftyp"
    assert len(encoded) < len(wav)
    with av.open(io.BytesIO(encoded), "r") as container:
        duration = container.duration / av.time_base
    assert 0.45 <= duration <= 0.55


@pytest.mark.parametrize("channels", [1, 2])
def test_encode_aac_supports_mono_and_stereo(channels):
    """编码器接受单声道和立体声 16-bit PCM。"""
    encoded = encode_aac(_pcm_wav(channels=channels, frames=8_000))

    assert encoded[4:8] == b"ftyp"


def test_encode_aac_supports_one_sample():
    """编码器接受恰好一个采样。"""
    encoded = encode_aac(_pcm_wav(sample_rate=8_000, frames=1))

    assert encoded[4:8] == b"ftyp"


def test_encode_aac_keeps_two_second_duration():
    """较长音轨的编码时长仍接近源 WAV 的两秒。"""
    av = pytest.importorskip("av")
    encoded = encode_aac(_pcm_wav(sample_rate=44_100, frames=88_200))

    with av.open(io.BytesIO(encoded), "r") as container:
        duration = container.duration / av.time_base
    assert 1.95 <= duration <= 2.05


def test_encode_aac_rejects_8_bit_wav_with_actual_value():
    """8-bit WAV 被拒绝，错误中包含实际采样宽度。"""
    with pytest.raises(AudioToolingError, match="sampwidth=1"):
        encode_aac(_make_wav_header(channels=1, sampwidth=1, frames=1))


def _make_wav_header(*, channels: int, sampwidth: int, frames: int) -> bytes:
    """构造指定声道数、采样宽度和采样帧数的 PCM WAV。"""
    output = io.BytesIO()
    with wave.open(output, "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(sampwidth)
        wav_file.setframerate(8_000)
        wav_file.writeframes(b"\x00" * channels * sampwidth * frames)
    return output.getvalue()


def test_encode_aac_rejects_three_channels_with_actual_value():
    """三声道 WAV 被拒绝，错误中包含实际声道数。"""
    with pytest.raises(AudioToolingError, match="channels=3"):
        encode_aac(_make_wav_header(channels=3, sampwidth=2, frames=1))


def test_encode_aac_rejects_zero_samples_with_actual_value():
    """零采样 WAV 被拒绝，错误中包含实际采样数。"""
    with pytest.raises(AudioToolingError, match="nframes=0"):
        encode_aac(_make_wav_header(channels=1, sampwidth=2, frames=0))
