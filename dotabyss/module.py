"""DOTABYSS 离线 catalog、依赖计划、缓存读取和剧情派生实现。"""

from __future__ import annotations

import copy
import functools
import hashlib
import json
import math
import os
import re
import struct
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path, PurePosixPath
from typing import Any, Callable

from core.module import BundleRef, DownloadPlan, PlanEntry
from core.jsonutil import compact_json_bytes

from .catalog import (
    REMOTE_LOAD_PATH_PREFIX,
    BundleRecord,
    Catalog,
    Location,
    parse_catalog,
)
from .masterdata import (
    SERIES_BY_PREFIX,
    CharacterSkin,
    MasterData,
    STORY_KEY_RE,
    StoryMeta,
    continuation_parent,
    load_master_data,
)


GAME = "dotabyss"
SCHEMA = 1
SOURCE_MODE = "offline_snapshot"
SOURCE_MODE_OFFICIAL = "official_cdn"
SOURCE_MODES = frozenset({SOURCE_MODE, SOURCE_MODE_OFFICIAL})
#: 下载清单投影规则版本。分类、剧情脚本合成或条目字段变化时递增，
#: 让同版本官方目录下的旧清单也重建，而不是继续沿用旧投影。
#: 4: 官方更新不再用本机主数据过滤公开目录里的新剧情脚本。
MANIFEST_RULES_VERSION = 4
#: 官方资源 CDN。路径中的 ``13641`` 是当前安装版本的资源目录号：游戏更新后会变，
#: 旧目录仍可能返回旧包，不能只凭 HTTP 200 判断目录是否对应当前 catalog。用当前
#: catalog 的包名在相邻目录号上探测，或以 ``--cdn`` 覆盖。
OFFICIAL_CDN = "https://api.abyss-prod-r18.dotabyss.dmmgames.com/resources/windows/r18/aas/13641/aa/"
UNITYFS_MAGIC = b"UnityFS\x00"
UNITYFS_MAX_HEADER_STRING = 1024
IMAGE_ROLES = frozenset({"texture", "image", "preview", "thumbnail"})
#: 能落成素材文件的角色；其余（``other`` 等数据资产）不进入下载计划。
PLANNABLE_ROLES = frozenset({
    "texture", "text", "audio", "atlas", "skel", "scene", "model", "effect",
})
#: 原生剧情窗口所在的场景键（实测）。它的依赖包里有窗口贴图与 TMP 字体图集。
UI_SCENE_KEY = "Assets/Project/LazyAssets/Scenes/Novel.unity"
#: 剧情弹窗与气泡的独立预制体。它们不在场景的依赖闭包里，必须显式加进
#: 场景条目的 bundle_refs，否则日志、跳过、选项和气泡视图都导不出来。
UI_PREFAB_KEYS = tuple(
    "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/" + name + ".prefab"
    for name in (
        "Popup_NovelLog",
        "Popup_NovelOption",
        "Popup_NovelSkip",
        "CharaBalloon",
        "UserBalloon",
        "NarrationBalloon",
    )
)
#: 所有剧情特效预制体的公共前缀。脚本里的引用是它之后的一段路径：
#: ``dotprefabload`` 写 ``Effects/...`` 或 ``Novel/VariantEffect/...``，
#: ``prefabloadui``/``prefabshowall`` 省略 ``Effects/Novel`` 这一段。
EFFECT_ROOT = "Assets/Project/LazyAssets/General/"
#: 像素剧情用的变体特效：导出器与粒子格式和普通演出特效相同，只是目录不同。
VARIANT_EFFECT_PREFIX = EFFECT_ROOT + "Novel/VariantEffect/"
#: 需要收集的特效目录。``Effects/`` 下除 ``Novel`` 外还有 ``Goreinu`` 等
#: 像素战斗特效；条目小、数量有限，整目录收集比按引用猜路径稳。
EFFECT_COLLECT_PREFIXES = (EFFECT_ROOT + "Effects/", VARIANT_EFFECT_PREFIX)
#: 演出特效派生文档的目录、格式标记与版本；播放层据此拒绝不认识的文档。
EFFECT_DIR = "effects"
EFFECT_FORMAT = "dotabyss-effect"
EFFECT_VERSION = 1
#: WebGL 客户端的打包数据；设置面板（``Popup_Option``）只在这里面。PC 客户端
#: 的 ``resources.assets`` 能读到同名根节点，但节点下只剩布局、没有图片与文字，
#: 是空壳，不能当来源。
CLIENT_DATA_URL = (
    "https://api.abyss-prod-r18.dotabyss.dmmgames.com/resources/webgl/r18/app/Build/WebGL.data.br"
)
#: ``WebGL.data.br`` 解压后的容器魔数；容器里按目录表分文件，``data.unity3d``
#: 才是 Unity 资源。
UNITY_WEB_DATA_MAGIC = b"UnityWebData1.0\0"
#: 下载与解压的护栏：压缩包 44.6 MB、解压后 80.9 MB、``data.unity3d`` 47.7 MB。
CLIENT_DATA_MAX_BYTES = 128 * 1024 * 1024
CLIENT_DATA_UNPACKED_MAX_BYTES = 192 * 1024 * 1024
#: 场景条目导出的布局文档落盘名；派生阶段读它换算出代际路径。
WINDOW_DOCUMENT = "window.json"
#: 派生阶段保留的界面视图；顺序即播放层建视图的顺序。
WINDOW_VIEWS = (
    "menu",
    "message",
    "Popup_NovelLog",
    "Popup_NovelOption",
    "Popup_NovelSkip",
    "CharaBalloon",
    "UserBalloon",
    "NarrationBalloon",
    "options",
)
#: Live2D 模型派生文档；播放层按它找到 moc3、贴图与演出数据。
LIVE2D_DIR = "live2d"
KNOWN_SECTIONS = frozenset({
    "charastand", "cutin", "bg-novel", "story-s", "story-script", "icon", "variantsdemotion",
    "sound-se", "sound-bgm", "sound-voice", "sound-bgv", "ui", "live2d", "spine", "effect-novel",
    "character-voice",
})
BUNDLE_GROUP_MARKER = "_assets_assets_project_lazyassets_"
BUNDLE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+\.bundle$")
ART_FILE_RE = re.compile(r"charastand[0-9]+[a-z]?\.prefab$", re.IGNORECASE)
#: UI 模板里的占位立绘目录：``CharaAssetDummySet`` 下的副本预制体没有 Body
#: 图层，不是角色立绘；计划阶段就跳过，避免下载后才在导出阶段整单失败。
PLACEHOLDER_ART_MARKER = "/charaassetdummyset/"
#: Live2D 模型预制体：目录与文件名同为 ``l2d_<数字>``，文件名是最后一段。
LIVE2D_FILE_RE = re.compile(r"^l2d_[0-9]+\.prefab$", re.IGNORECASE)
LIVE2D_FOLDER_RE = re.compile(r"/l2d_[0-9]+/l2d_[0-9]+\.prefab$", re.IGNORECASE)
# Unit 与 Chara 编号一致，允许数字后带一个 G/X 等字母。
SPINE_PREFAB_RE = re.compile(
    r"^Assets/Project/LazyAssets/General/Novel/Spine/Chara/"
    r"Unit([0-9]+[a-z]?)/Prefabs/Chara\1\.prefab$",
    re.IGNORECASE,
)
EMO_FILE_RE = re.compile(r"variantsdemotion_sdemo_[a-z0-9_]+\.prefab$", re.IGNORECASE)
STORY_KEY_RE = re.compile(r"^(?:mas|men|hmn|hmr|evs)_[0-9]+$")
#: 酒馆剧情的三段脚本：``hmr_<编号>`` 加末位 ``1``/``2``/``3``（开场、R18 本体、收尾）。
#: 原版按「完整章节」播放，派生阶段也合成一章（实测 224 组，每组都是三段）。
STORY_SEGMENT_RE = re.compile(r"^(hmr_[0-9]+)([123])$")
GAME_SLOT_RE = re.compile(r"^chara_([0-9]+)$", re.IGNORECASE)
STORY_FACE_RE = re.compile(r"^(?:Face|Eye)[A-Za-z0-9]+$")
#: 真实音效 cue 名；``SE_DUMMY`` 之类的占位符不当作缺件上报。
SE_CUE_RE = re.compile(r"^se[0-9]+$", re.IGNORECASE)
#: 剧情音效所在的 CRI 分组；``workunit_outgame_se`` 是界面音效，不进剧情。
#: 资源键用 ``/`` 分隔（``…/workunit_novel_se/se4800018.acb``），bundle 键用 ``_``，
#: 所以标记不带分隔符，两种形态都命中。
STORY_SE_MARKER = "workunit_novel_se"
#: 像素剧情战斗复用的游戏内音效。它与界面音效不同：``asyncseplayIngame``
#: 明确带这一组，收进来才能按 cue 名解析；界面音效仍不进剧情。
INGAME_SE_MARKER = "workunit_ingame_se"
#: 剧情 BGM、语音与 R18 背景语音所在的 CRI 分组。BGM 的音频流在独立 AWB 里，
#: 其余两种的 ACB 自带内嵌 AWB。
STORY_BGM_MARKER = "workunit_novel_bgm"
#: 剧情偶尔引用游戏内 BGM（``bgmplay`` 写 ``bgm0011``，紧跟着的
#: ``bgmplayworkunit`` 指明 ``workunit_ingame_bgm``）。这组 ACB 只有十来条，
#: 收进来才能按 cue 名解析，不必在编译期硬编码某首曲子的归属。
INGAME_BGM_MARKER = "workunit_ingame_bgm"
STORY_VOICE_MARKERS = ("workunit_novel_voice", "workunit_novel_r18_voice")
STORY_BGV_MARKER = "workunit_novel_r18_backgroundvoice"
#: 角色语音（图鉴与角色详情里的 outgame voice）所在的 CRI 分组。一个 ACB 就是
#: 该角色的全部语音 cue，与剧情语音分开：它不进剧情音频索引，目录里按角色派生。
CHARACTER_VOICE_MARKER = "workunit_outgame_voice/charavoice/outv_"
CHARACTER_VOICE_FILE_RE = re.compile(r"outv_([0-9]{9})\.acb$", re.IGNORECASE)
CHARACTER_VOICE_SECTION = "character-voice"
#: 角色语音派生文档目录与格式标记。
CHARACTER_VOICE_DIR = "voices"
CHARACTER_VOICE_FORMAT = "dotabyss-character-voice"
CHARACTER_VOICE_VERSION = 1
#: 角色语音的分组顺序与显示名；派生阶段定序，界面不再重排。
CHARACTER_VOICE_GROUPS = (
    ("daily", "日常"),
    ("touch", "互动"),
    ("growth", "养成"),
    ("battle", "战斗"),
    ("season", "季节"),
    ("tavern", "酒馆"),
)
CHARACTER_VOICE_GROUP_IDS = {
    group: position for position, (group, _label) in enumerate(CHARACTER_VOICE_GROUPS)
}
#: 组别判定按前缀匹配，顺序有意义：``touch_voice`` 归互动，不被其它规则抢走；
#: 酒馆的 ``brothel_`` 与养成、战斗互不重叠。
CHARACTER_VOICE_GROUP_RULES = (
    ("tavern", ("brothel_",)),
    ("touch", ("touch_",)),
    ("battle", ("battle_", "disaster_battle")),
    ("growth", (
        "affection_", "level_", "limit_", "mastery_", "skill_",
        "character_enhancement", "work_levelup",
    )),
    ("season", (
        "birthday_", "christmas_", "newyear_", "valentine_", "summer_", "halloween_",
    )),
)
#: 不带编号的 cue 直接查表；带编号的 cue 用前缀表拼「名称 + 序号」。
CHARACTER_VOICE_LABELS = {
    "obtain": "获得",
    "battle_defeat": "战斗失败",
    "battle_victory": "战斗胜利",
    "brothel_placement": "酒馆配置",
    "cast_registration": "登记",
    "character_enhancement": "角色强化",
    "disaster_battle_start": "灾害战斗开始",
    "floor_cleared": "楼层通关",
    "formation_selection": "编队选择",
    "gift_voice": "赠礼",
    "limit_break": "界限突破",
    "new_quest_unlocked": "新任务解锁",
    "quest_departure": "任务出发",
    "skin_change": "换装",
}
CHARACTER_VOICE_PREFIX_LABELS = {
    "affection_up": "好感度提升",
    "brothel_reward": "酒馆报酬",
    "cast_detail": "角色介绍",
    "display_voice": "展示语音",
    "idle_reward": "放置奖励",
    "touch_voice": "触摸",
    "touch_voice_extra": "触摸（追加）",
    "work_levelup": "工作等级提升",
}
#: 独立音频流 AWB 的远端资源名；末段 32 位十六进制是内容哈希。
#: WebGL 目录把 AWB 登记成 ``<name>.awb_<hash>.bundle``，下载地址仍指向
#: 原始 AWB 流（响应以 ``AFS2`` 开头），所以可选后缀也要认。
AWB_RESOURCE_RE = re.compile(r"\.awb_[0-9a-f]{32}(?:\.bundle)?$", re.IGNORECASE)
#: 剧本用 ``bgmplay`` 表达「停掉这条轨」的假 cue；它不是可播放的曲目，
#: 编译时转成 ``bgmstop``，否则会被当成缺曲写进 ``missing``。
BGM_STOP_CUES = frozenset({"BGM_OFF"})
#: 占位音效 cue：``asyncseplay`` 用它表示「这一拍没有真实音效」。它既不是
#: 缺件，也不是未实现命令，编译期静默保留。
SE_PLACEHOLDER_CUES = frozenset({"SE_DUMMY"})
#: 剧情音频条目的 kind；``_audio_index`` 与缺件判定共用。
AUDIO_ENTRY_KINDS = frozenset({"se", "bgm", "voice", "bgv"})
#: 剧本 cue 名与官方 ACB 里的 cue 名不一致时的编译期别名，键是剧本写的
#: cue，值是官方 ACB 里的 cue。``hmn_10330100002`` 的 ``bgmplay`` 写
#: ``bgm40001``，而官方 catalog 只有 ``workunit_novel_bgm/bgm40001_dummy.acb``，
#: 文件里的 cue 是 ``bgm40001_dummy``（核对本机安装目录的 ACB 名）。
#: 只登记已核实的一对；官方 catalog 里根本没有的 cue（如 ``bgm0011``）仍按
#: 缺件处理，不做前缀或模糊匹配。
AUDIO_CUE_ALIASES = {"bgm40001": "bgm40001_dummy"}
#: AWB 文件头；与 bundle 的 UnityFS 不同，不能套用包结构校验。
AWB_MAGIC = b"AFS2"
BG_PREFIX = "UI/BG/Novel/"
MAX_STORY_EVENTS = 20_000
MAX_STORY_JUMPS = 400
#: 参考实现声明支持的剧情命令。命令流保留全部命令，未列出的只记入 ``ignored``，
#: 不做静默丢弃；播放器真正没实现的命令由播放层在运行时统计，不写进程序。
SUPPORTED_COMMANDS = frozenset({    "fade", "l2dshow", "l2dhide", "l2dmotion", "charaload", "adultui", "uivisible",
    "window", "bgmplay", "bgmstop", "bgvplay", "bgvstop", "seplay", "sestop",
    "message", "l2dmessage", "wait", "waitorclick", "asyncwait", "asyncstopwait",
    "cleanall", "bg", "scale", "move", "camerazoom", "cameramove", "blur",
    "colorfade", "crossfadeready", "crossfade", "transitionFade",
    "transitionCrossFadeReady", "transitionCrossFade", "screeneffect",
    "segment", "live2dinit", "initend", "labeljump", "cleanskip", "charamove",
    "charascale", "charashow", "charashowalpha", "charahide", "charaface",
    "charapose", "charaitem", "charafocuson", "charafocusonall", "charareaction",
    "charaemo", "emodelete", "charamask", "characolor", "dotcharacolor", "silhouette",
    "changematerial", "jump", "shake", "shakeall", "shakeallstop", "priority",
    "subimage", "subimagefade", "subimagedelete", "seplayingame", "popupbgfade",
    "bgcolor", "title", "messagetextwindow", "messagetextcenter",
    "messagetextunder", "linework", "prefabloadui", "prefabshowui",
    "prefabshowall", "prefabhideall", "prefabdeleteui", "prefabdeleteall", "item",
    "asyncskipwait", "objectload", "objectshow", "objecthide", "objectemo",
    "dotbgload", "dotmessage", "dotmove", "seplayIngame",
    # 像素剧情的镜头、对象与背景层表现命令。异步变体在编译期去掉 async
    # 前缀，落到这里的基础名。
    "dotcamerazoom", "dotcameramove", "dotcameralensmove", "dotcamerainit",
    "dotcameratargetobject", "dotcameratargetoff",
    "objectmotion", "objectdirect", "objectdelete", "objectrotate", "objectshadow",
    "objectskilltrigger", "dotobjectrotate", "dotobjectskilltrigger", "dotscale", "dotarcmove", "dotshake", "dotshakeall",
    "dotjump", "dotbgcolor",
    "dotbgshow", "dotbgblur", "dotbgdelete",
    "dotprefabload", "dotprefabshow", "dotprefabdelete", "dotprefabscale",
    "dotprefabmove", "dotprefabrotate", "dotprefabmovethrow", "dotprefabarcmove",
    "sevolumeadjust", "sefade", "bgmplayworkunit",
    "setval", "charafocusout", "l2dlipsyncmode", "sectionbreak", "balloonload",
})
#: 命令流里的 ``op`` 已统一小写；声明表里有驼峰名，比较前一并归一。
SUPPORTED_COMMANDS_LOWER = frozenset(name.lower() for name in SUPPORTED_COMMANDS)
#: 带对白序号、会停下来等用户推进的命令。
DIALOGUE_COMMANDS = frozenset({
    "message", "l2dmessage", "dotmessage", "messagetextcenter", "messagetextunder",
})
#: 保留 ``async`` 前缀的等待类命令；其余 ``asyncX`` 归一成 ``X`` 并记录延迟。
ASYNC_CONTROL_COMMANDS = frozenset({"asyncwait", "asyncstopwait", "asyncskipwait"})
#: 分层立绘场景文档的格式标记与版本；播放层据此拒绝不认识的文档。
PORTRAIT_SCENE_FORMAT = "dotabyss-portrait"
PORTRAIT_SCENE_VERSION = 1
#: 场景文档在派生目录里的前缀。
PORTRAIT_SCENE_DIR = "portraits"


class DotabyssModule:
    """面向 collector 的 DOTABYSS GameModule 离线实现。"""

    stream_bundles = True
    require_complete_source_identity = True
    require_full_initial_scope = True
    #: 公开目录只补充新增素材：源身份变化时保留旧代际条目，做增量合并而不是
    #: 整库重建。已有素材继续指向原来的 Windows 包，新增素材指向公开 WebGL 包。
    full_rebuild_on_source_change = False
    require_derived_identity = True
    #: 通用采集与 CLI 的默认 CDN；官方清单刷新也以它为后盾。
    CDN = OFFICIAL_CDN

    def __init__(
        self,
        catalog: Catalog | None = None,
        *,
        bundle_cache_dir: Path | None = None,
        export_cache_dir: Path | None = None,
        master_data: MasterData | None = None,
        source_asset_version: str = "",
        catalog_hash: str = "",
        source_mode: str = SOURCE_MODE,
        cdn_base: str = "",
    ) -> None:
        """保存快照身份、取源方式与本机缓存位置。"""
        if source_mode not in SOURCE_MODES:
            raise ValueError(f"未知 DOTABYSS source_mode: {source_mode!r}")
        self.catalog = catalog
        self.bundle_cache_dir = Path(bundle_cache_dir) if bundle_cache_dir is not None else None
        self._bundle_index = (
            _BundleCacheIndex(self.bundle_cache_dir)
            if self.bundle_cache_dir is not None
            else None
        )
        # 采集器的下载缓存。导出窗口场景时要读它的依赖包（图集、TMP 字体），
        # 本机 Caches 未命中时也从这里取。
        self.export_cache_dir = Path(export_cache_dir) if export_cache_dir is not None else None
        self.master_data = master_data
        self.source_asset_version = source_asset_version
        self.catalog_hash = catalog_hash
        self.source_mode = source_mode
        self.cdn_base = cdn_base.rstrip("/") + "/" if cdn_base else ""

    @staticmethod
    def collect_opener() -> Any:
        """官方 CDN 只接受 TLS 1.3；采集器用专用直连 opener。"""
        from collector.fetch import tls13_opener

        return tls13_opener()

    @staticmethod
    def refresh_download_manifest(
        cdn: str,
        cache_dir: str | Path,
        index_path: str | Path,
        *,
        on_progress: Any | None = None,
        fresh_install: bool = False,
        should_cancel: Callable[[], bool] | None = None,
    ) -> tuple[str, dict[str, Any], Any]:
        """按官方公开 catalog 刷新下载清单。"""
        from .update import refresh_download_manifest

        return refresh_download_manifest(
            cdn,
            cache_dir,
            index_path,
            on_progress=on_progress,
            fresh_install=fresh_install,
            should_cancel=should_cancel,
        )

    @staticmethod
    def expand_story_selection(
        derived_root: Path,
        entries: list[dict[str, Any]],
        story_keys: list[str],
    ) -> tuple[list[str], list[str], list[str]]:
        """把剧情键展开成下载条目，并列出缺脚本的剧情。"""
        from .batch import expand_story_keys

        # 首次在线下载时活树里还没有剧本程序，用随包 seed 的同一集程序展开
        # 立绘、动画与特效引用；本地程序存在时仍以本地为准。
        seed_derived = Path(__file__).resolve().parent / "seed" / "derived"
        expanded, missing = expand_story_keys(
            derived_root,
            entries,
            story_keys,
            fallback_derived_root=(
                seed_derived if (seed_derived / "stories").is_dir() else None
            ),
        )
        scripts = {
            str(entry.get("key"))
            for entry in entries
            if isinstance(entry, dict)
            and entry.get("key")
            and entry.get("section") == "story-script"
            and entry.get("role") == "text"
        }
        unavailable = [
            key
            for key in story_keys
            if key not in scripts
            and not DotabyssModule._story_program_has_text(derived_root, key)
        ]
        return expanded, missing, unavailable

    @staticmethod
    def validate_delete_selection(
        character_ids: list[str], story_keys: list[str]
    ) -> None:
        """验证选择形状；实体是否存在留给活动目录查询。"""
        _validate_delete_selection(character_ids, story_keys)

    @staticmethod
    def plan_delete(
        character_ids: list[str],
        story_keys: list[str],
        index: Any,
        catalog: Mapping[str, Any] | None,
        overlay: Mapping[str, Any] | None,
        *,
        generation_root: Path | None = None,
    ) -> dict[str, list[str]]:
        """按传入目录、索引与代际程序计算删除集合。"""
        return _plan_delete(
            character_ids,
            story_keys,
            index,
            catalog,
            overlay,
            generation_root=generation_root,
        )

    @staticmethod
    def filter_delete_artifacts(
        payloads: Mapping[str, bytes], plan: Mapping[str, list[str]]
    ) -> dict[str, bytes]:
        """从重建后的派生文件中移除已删除实体及其不可达文档。

        目录行保留：删除只清资源，角色仍显示名字、头像与下载入口，可以重新下载。
        """
        return _filter_delete_artifacts(payloads, plan)

    @staticmethod
    def filter_delete_overlay(
        document: Mapping[str, Any], plan: Mapping[str, list[str]]
    ) -> dict[str, Any] | None:
        """过滤按需目录补丁；无剩余条目与目录数据时移除 overlay。"""
        return _filter_delete_overlay(document, plan)

    @staticmethod
    def _story_program_has_text(derived_root: Path, story_key: str) -> bool:
        """本机剧情程序是否已经有可播放内容。"""
        if not story_key or "/" in story_key or "\\" in story_key:
            return False
        path = Path(derived_root) / "stories" / f"{story_key}.json"
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, ValueError, TypeError):
            return False
        if not isinstance(document, dict):
            return False
        for field in ("commands", "events"):
            value = document.get(field)
            if isinstance(value, list) and value:
                return True
        return False

    @staticmethod
    def import_profile() -> Any:
        """返回 DOTABYSS 的资源包导入契约。"""
        from core.library.import_profile import ImportProfile

        from .import_package import CATEGORIES, GAME, STORY_GROUPS

        return ImportProfile(
            game=GAME,
            categories=CATEGORIES,
            story_groups=STORY_GROUPS,
            supports_ui=True,
            package_files=(("catalog", "derived/catalog.json"),),
            view_shards=True,
        )

    @staticmethod
    def import_load(reader: Any, index: Any, catalog: Any) -> Any:
        """读取并校验包内 DOTABYSS 目录。"""
        from .import_package import load

        return load(reader, index, catalog)

    @staticmethod
    def import_scan(reader: Any, index: Any, docs: Any) -> dict[str, Any]:
        """扫描包内角色、剧情分组与界面素材。"""
        from .import_package import scan

        return scan(reader, index, docs)

    @staticmethod
    def import_select(
        reader: Any,
        index: Any,
        docs: Any,
        selection: Any,
        story_groups: Any,
        ui: bool,
    ) -> Any:
        """按选择展开 DOTABYSS 索引条目。"""
        from .import_package import select

        return select(reader, index, docs, selection, story_groups, ui)

    @staticmethod
    def import_derive(
        final_index: Any,
        docs: Any,
        local_index: Any,
        local_docs: Any,
        selection: Any,
        staged_paths: Any,
        library_root: Path,
        generation: str,
        source: Any,
    ) -> dict[str, bytes]:
        """按最终索引重建 DOTABYSS catalog。"""
        from .import_package import derived

        return derived(
            final_index,
            docs,
            local_index,
            local_docs,
            selection,
            staged_paths,
            library_root,
            generation,
            source,
        )

    @staticmethod
    def cli() -> Any:
        """返回 DOTABYSS 的采集 CLI 维护命令。"""
        from .cli import HANDLERS

        return HANDLERS

    @staticmethod
    def parse_catalog(raw: bytes) -> Catalog:
        """解析 Addressables v2 catalog 字节。"""
        return parse_catalog(raw)

    def build_collect_module(
        self,
        *,
        index_path: Path,
        cache_dir: Path,
        cdn: str,
        document: Mapping[str, Any] | None = None,
    ) -> "DotabyssModule":
        """为服务端采集构造绑定本机 catalog 的模块实例。

        服务的任务 runner 只有下载清单,而 DOTABYSS 的取包与导出都要求模块持有
        与清单同源的 catalog 记录。这里按清单的 ``catalog_file`` 定位同一份
        Addressables 快照(本机目录或清单缓存),再核对 ``catalog_hash`` 与资源
        版本;不一致时报出可读原因,而不是等第一条包才失败。

        Args:
            index_path: 下载清单路径(读 ``source_mode`` / ``catalog_file`` /
                ``catalog_hash`` / ``source_asset_version``)。
            cache_dir: 采集器下载缓存目录(导出窗口场景时的依赖包来源)。
            cdn: CDN 根地址;离线快照模式不使用。
            document: 已解析的下载清单;给出时不再读盘。

        Returns:
            DotabyssModule: 绑定到当前 catalog 的模块实例。

        Raises:
            ValueError: 清单不是 DOTABYSS、缺身份字段,或本机 catalog 与清单不一致。

        复杂度:
            与 :func:`load_local_snapshot` 相同(解析一遍本机 catalog)。
        """
        doc = document if document is not None else json.loads(
            Path(index_path).read_text(encoding="utf-8")
        )
        if str(doc.get("game") or "") != "dotabyss":
            raise ValueError("DOTABYSS 采集清单的 game 字段不正确")
        expected_hash = str(doc.get("catalog_hash") or "")
        expected_version = str(doc.get("source_asset_version") or "")
        if not expected_hash or not expected_version:
            raise ValueError("DOTABYSS 采集清单缺少源身份(catalog_hash / source_asset_version)")
        source_mode = str(doc.get("source_mode") or SOURCE_MODE_OFFICIAL)
        active_cdn = cdn if source_mode == SOURCE_MODE_OFFICIAL else ""
        catalog_path = None
        catalog_file = str(doc.get("catalog_file") or "")
        supplement_file = str(doc.get("supplement_catalog_file") or "")
        extra_dirs: tuple[Path, ...] = ()
        if catalog_file or supplement_file:
            from core.paths import default_catalog_cache_root

            # 公开 catalog 落在 <cache>/catalog/ 下；采集器拿到的是 bundle
            # 目录，必须把默认清单缓存根和它的 catalog 子目录一起列为候选。
            catalog_cache = default_catalog_cache_root("dotabyss")
            extra_dirs = (catalog_cache, catalog_cache / "catalog")
        if catalog_file:
            catalog_path = resolve_catalog_file(
                catalog_file, cache_dir=cache_dir, extra_dirs=extra_dirs,
            )
        supplement_path = None
        if supplement_file:
            supplement_path = resolve_catalog_file(
                supplement_file, cache_dir=cache_dir, extra_dirs=extra_dirs,
            )
        _, module = load_local_snapshot(
            catalog_path=catalog_path,
            source_mode=source_mode,
            cdn_base=active_cdn,
            export_cache_dir=cache_dir,
            supplement_catalog_path=supplement_path,
            supplement_cdn_base=str(doc.get("supplement_cdn") or ""),
            asset_version=expected_version,
            # 采集只需要 catalog 与 bundle；主数据缺失时派生阶段退回上一代目录，
            # 不因为本机没装游戏而让官方清单任务失败。
            require_master_data=False,
        )
        if module.catalog_hash != expected_hash:
            raise ValueError(
                "本机 catalog 与下载清单不一致:请按当前游戏版本重建清单后再安装"
            )
        if module.source_asset_version != expected_version:
            raise ValueError(
                f"本机资源版本 {module.source_asset_version!r} 与清单 {expected_version!r} 不一致"
            )
        return module

    def discover(self, ctx: Any) -> dict[str, str]:
        """返回已加载快照身份；未加载 catalog 时拒绝发现。"""
        del ctx
        if self.catalog is None or not self.source_asset_version or not self.catalog_hash:
            raise RuntimeError("DOTABYSS 未加载 catalog；请先提供本机 Addressables 快照")
        catalog_url = (
            self.cdn_base
            if self.source_mode == SOURCE_MODE_OFFICIAL and self.cdn_base
            else f"offline-snapshot://{self.source_asset_version}/{self.catalog_hash}"
        )
        return {
            "asset_version": self.source_asset_version,
            "catalog_url": catalog_url,
        }

    def classify(self, key: str) -> dict[str, Any] | None:
        """按已确认的 bundle 分组或资源路径分类，不猜测未知资源。"""
        if not isinstance(key, str) or not key:
            return None
        group, hint = _key_group_and_hint(key)
        lowered_group = group.lower()
        lowered_hint = hint.lower()
        lowered_key = key.lower()
        filename = lowered_hint.rsplit("/", 1)[-1]
        kind: str | None = None
        section = ""

        if STORY_KEY_RE.fullmatch(key):
            kind, section = "story", "story-script"
        elif key == UI_SCENE_KEY:
            kind, section = "ui", "ui"
        elif LIVE2D_FOLDER_RE.search(lowered_key) and LIVE2D_FILE_RE.fullmatch(filename):
            kind, section = "live2d", "live2d"
        elif SPINE_PREFAB_RE.fullmatch(key):
            kind, section = "spine", "spine"
        elif (
            any(lowered_key.startswith(prefix.lower()) for prefix in EFFECT_COLLECT_PREFIXES)
            and lowered_key.endswith(".prefab")
        ):
            # 剧情演出特效：命令按相对路径引用，预制体里是一棵粒子层树。
            # ``Effects/`` 覆盖 Novel 与像素战斗特效，``VariantEffect`` 是像素
            # 剧情的变体版本，导出格式完全相同。
            kind, section = "effect", "effect-novel"
        elif (
            "charastand" in lowered_group
            and ART_FILE_RE.fullmatch(filename)
        ) or (
            "charastand" in lowered_key
            and ART_FILE_RE.search(lowered_key.rsplit("/", 1)[-1])
            and "/other/" not in lowered_key
        ):
            kind, section = "charastand", "charastand"
        elif (
            EMO_FILE_RE.fullmatch(filename)
            and "prefabs_sdemo" not in lowered_hint
        ) or (
            EMO_FILE_RE.search(lowered_key.rsplit("/", 1)[-1])
            and "prefabs_sdemo" not in lowered_key
        ):
            kind, section = "emo", "variantsdemotion"
        elif (
            "characutin" in lowered_group or "cutin" in lowered_group
        ) and ("characutin" in lowered_hint or "cutin" in lowered_hint):
            kind, section = "cutin", "cutin"
        elif "bg-novel" in lowered_group or "/bg/novel/" in lowered_key:
            kind, section = "bg", "bg-novel"
        elif "/general/novel/subimage/" in lowered_key and lowered_key.endswith(".png"):
            # 副图与背景走同一套图片导出；剧情只写 ``Novel/SubImage/<名>``，
            # 归一成 bg 后 ``subimage`` 的模糊匹配能按文件名找到它。
            kind, section = "bg", "bg-novel"
        elif "story-s" in lowered_group or "story_s_" in lowered_hint:
            kind, section = "story", "story-s"
        elif "icon" in lowered_group or "/icon/" in lowered_key:
            kind, section = "icon", "icon"
        elif INGAME_SE_MARKER in lowered_hint and lowered_hint.endswith(".acb"):
            # 像素剧情复用的战斗音效：cue 名同样进音频索引。
            kind, section = "se", "sound-se"
        elif STORY_SE_MARKER in lowered_hint and lowered_hint.endswith(".acb"):
            # 剧情音效的 ACB 自带音频流；只收 novel_se 这一组，界面音效不进剧情。
            kind, section = "se", "sound-se"
        elif STORY_BGM_MARKER in lowered_hint and lowered_hint.endswith(".acb"):
            # BGM 的音频流在独立 AWB 里；AWB 自身不单独成条目，由依赖闭包带入。
            kind, section = "bgm", "sound-bgm"
        elif INGAME_BGM_MARKER in lowered_hint and lowered_hint.endswith(".acb"):
            # 剧情复用的游戏内 BGM：cue 名同样进音频索引，编译期按 cue 查路径。
            kind, section = "bgm", "sound-bgm"
        elif STORY_BGV_MARKER in lowered_hint and lowered_hint.endswith(".acb"):
            kind, section = "bgv", "sound-bgv"
        elif CHARACTER_VOICE_MARKER in lowered_hint and CHARACTER_VOICE_FILE_RE.search(lowered_hint):
            # 角色详情与图鉴的角色语音：一个 ACB 装全套 cue，按角色派生播放列表。
            kind, section = "voice", CHARACTER_VOICE_SECTION
        elif (
            any(marker in lowered_hint for marker in STORY_VOICE_MARKERS)
            and lowered_hint.endswith(".acb")
        ):
            kind, section = "voice", "sound-voice"

        if kind is None:
            return None
        ext_path = lowered_hint if lowered_hint else key
        # 场景条目计划成 ``scene`` 角色：导出分支按角色分流，索引里 files[0]
        # 的角色与计划保持一致，重采时才能按键与角色复用旧条目。
        # Live2D 模型同理，用 ``model`` 角色把 moc3 与演出文档一起挂在该键下。
        if key == UI_SCENE_KEY:
            role = "scene"
        elif kind == "spine":
            role = "skel"
        elif kind in {"live2d", "effect"}:
            # 两类预制体都导出成「文档 + 贴图」而不是同名纹理，用专属角色分流。
            role = "model" if kind == "live2d" else "effect"
        else:
            role = _role_for_key(ext_path, kind)
        return {
            "kind": kind,
            "section": section,
            "group": group or _asset_group(key),
            "role": role,
            "tags": [],
        }

    def known_sections(self) -> set[str]:
        """返回该模块明确处理的资源段名。"""
        return set(KNOWN_SECTIONS)

    def plan_dependencies(
        self,
        catalog: Catalog | None = None,
        *,
        include_unlisted_stories: bool = False,
    ) -> DownloadPlan:
        """为已分类资源建立 bundle 依赖闭包并保留未决问题。

        catalog 同时收录资源键与 bundle 路径键（``*.bundle``）。bundle 路径是打包
        定位符，不是可导出素材；把它当条目会让导出阶段拿包名去找同名纹理。这里
        跳过这类键，bundle 仍由资源条目的依赖闭包带入。

        Args:
            catalog: 要展开的 catalog；``None`` 用模块当前快照。
            include_unlisted_stories: 是否收录主数据未登记、但 catalog 里存在的
                剧情脚本。官方更新路径传 ``True``：公开目录可能领先于本机
                主数据，旧主数据不能用来过滤新章节；离线快照仍按主数据声明的
                范围采集，避免把本机不认识的残留脚本收进清单。
        """
        current = catalog or self.catalog
        if current is None:
            raise ValueError("DOTABYSS catalog 尚未加载")
        entries: list[PlanEntry] = []
        for key in sorted(current.key_locations):
            lowered_key = key.replace("\\", "/").lower()
            if lowered_key.endswith(".bundle") or PLACEHOLDER_ART_MARKER in lowered_key:
                continue
            classification = self.classify(key)
            if classification is None or classification["role"] not in PLANNABLE_ROLES:
                continue
            location_ids = current.key_locations[key]
            issues: set[str] = set()
            if key in current.key_conflicts:
                issues.add(f"conflicting-key:{key}")
            if not location_ids:
                issues.add(f"missing-location:{key}")
            root_dependencies: list[int] = []
            for location_id in location_ids:
                location = current.locations.get(location_id)
                if location is None:
                    issues.add(f"missing-location:{location_id}")
                    continue
                if location.dependencies:
                    root_dependencies.extend(location.dependencies)
                elif location.internal_id in current.bundle_records:
                    root_dependencies.append(location_id)
            if key == UI_SCENE_KEY:
                # 弹窗与气泡是独立预制体，不在场景闭包里；不显式加入就会导出
                # 只有对话框的半套界面。闭包按包名去重，重复加入没有副作用。
                for prefab_key in UI_PREFAB_KEYS:
                    prefab_ids = current.key_locations.get(prefab_key) or []
                    if not prefab_ids:
                        issues.add(f"missing-dependency:{prefab_key}")
                        continue
                    for prefab_id in prefab_ids:
                        prefab = current.locations.get(prefab_id)
                        if prefab is None:
                            issues.add(f"missing-location:{prefab_id}")
                        elif prefab.internal_id in current.bundle_records:
                            root_dependencies.append(prefab_id)
                        elif prefab.dependencies:
                            root_dependencies.extend(prefab.dependencies)
                        else:
                            issues.add(f"missing-dependency:{prefab_key}")
            refs, closure_issues = _bundle_closure(current, root_dependencies, self.cdn_base)
            issues.update(closure_issues)
            entries.append(PlanEntry(
                key=key,
                kind=classification["kind"],
                section=classification["section"],
                group=classification["group"],
                role=classification["role"],
                tags=list(classification["tags"]),
                bundle_refs=refs,
                depends_on=[],
                closure_issues=sorted(issues),
            ))

        # Story TextAssets are keyed inside bundle names rather than exposed as
        # Addressables location keys. Synthesize ordinary text entries from
        # those explicit bundle hints so the collector can export them through
        # its existing UnityPy TextAsset path.
        script_locations: dict[str, dict[str, tuple[Location, Any]]] = {}
        for location in current.locations.values():
            record = current.bundle_records.get(location.internal_id or "")
            if record is None:
                continue
            story_key = _story_key_from_bundle_hint(record.asset_hint)
            if story_key is None:
                continue
            # 主数据只登记每组第一话；续篇脚本（末位 2/3…）按归到主表 key 的
            # 规则一并纳入，避免每组剧情只播第一话。官方目录领先于本机主数据
            # 时不能继续按主数据过滤，否则新章节会整段漏出清单。
            if (
                not include_unlisted_stories
                and self.master_data is not None
                and self.master_data.story_for_key(story_key) is None
            ):
                continue
            script_locations.setdefault(story_key, {}).setdefault(
                location.internal_id or record.name, (location, record)
            )

        planned_keys = {entry.key for entry in entries}
        for story_key, candidates in sorted(script_locations.items()):
            if story_key in planned_keys:
                continue
            candidate_values = list(candidates.values())
            if len(candidate_values) != 1:
                record = candidate_values[0][1]
                bundle_refs: list[BundleRef] = []
                closure_issues = [f"ambiguous:story-bundle:{story_key}"]
            else:
                location, record = candidate_values[0]
                bundle_refs, closure_issues = _bundle_closure(current, [location.id], self.cdn_base)
            entries.append(PlanEntry(
                key=story_key,
                kind="story",
                section="story-script",
                group=record.group,
                role="text",
                tags=["bundle-derived"],
                bundle_refs=bundle_refs,
                depends_on=[],
                closure_issues=closure_issues,
            ))
            planned_keys.add(story_key)
        return DownloadPlan(entries=entries)

    def fetch_bundle(
        self,
        bundle_ref: BundleRef | Mapping[str, Any],
        *,
        cache_dir: Path | None = None,
        source: Any | None = None,
        opener: Any | None = None,
    ) -> bytes:
        """读取并校验 UnityFS bundle：本机缓存优先，未命中时按模式从官方下载。

        官方模式下，catalog 名尾的 32 位十六进制是 Unity 的 bundle 构建哈希，实测
        不等于缓存 ``__data`` 的 MD5（本机剧情包全部不同），因此不拿它当文件
        校验和，而是校验 UnityFS 头/声明长度；官方字节由 collector 的取包器下载，
        下载后同样做结构校验。离线模式只读本机 Caches，未命中或结构损坏即报错；
        官方模式下本机缓存损坏会改从 CDN 重取，不把坏字节交给解析。

        Args:
            bundle_ref: 采集计划里的包引用（含名称与可选 SHA-256）。
            cache_dir: 下载缓存的落点；官方模式必需。
            source: 本次代际的源身份。
            opener: 可注入的取源 opener；``None`` 时由取包器使用直连 opener。

        Returns:
            bytes: 已通过结构校验的包字节。

        Raises:
            ValueError: 包名不安全。
            RuntimeError: 源身份不一致、包不属于当前 catalog，或官方下载失败。
            FileNotFoundError: 离线模式且本机缓存缺失。
        """
        name = str(_value(bundle_ref, "name", ""))
        bank_leaf = _awb_leaf(name)
        if not name or (bank_leaf is None and not _safe_bundle_name(name)):
            raise ValueError(f"DOTABYSS bundle 名不安全: {name!r}")
        if source is not None and self.source_asset_version:
            version = str(_value(source, "asset_version", ""))
            digest = str(_value(source, "catalog_hash", ""))
            if version != self.source_asset_version or digest != self.catalog_hash:
                raise RuntimeError("DOTABYSS bundle 请求的源身份与已加载快照不一致")
        if bank_leaf is not None:
            return self._fetch_audio_bank(
                bundle_ref, bank_leaf, cache_dir=cache_dir, opener=opener
            )
        if self.catalog is None or name not in self.catalog.bundle_records:
            raise RuntimeError(f"bundle 不属于当前 DOTABYSS catalog: {name}")
        record = self.catalog.bundle_records[name]

        if self._bundle_index is not None:
            path = self._bundle_index.find(record)
            if path is not None:
                raw = path.read_bytes()
                try:
                    _validate_unityfs(raw, name)
                except RuntimeError:
                    # 本机缓存损坏时，官方模式改用下载重取；离线模式保持失败语义。
                    if self.source_mode != SOURCE_MODE_OFFICIAL or not self.cdn_base:
                        raise
                else:
                    return raw

        if self.source_mode == SOURCE_MODE_OFFICIAL and self.cdn_base:
            if cache_dir is None:
                raise ValueError("DOTABYSS 官方取源缺少下载缓存目录")
            from collector.fetch import fetch_bundle as fetch_remote

            expected = str(_value(bundle_ref, "sha256", "") or "")
            url = str(_value(bundle_ref, "url", "") or "")
            remote_base = self.cdn_base
            if url.startswith(("http://", "https://")) and url.endswith("/" + name):
                # 补充目录（公开 WebGL 版本）与基础目录不在同一个根下；清单里的
                # 绝对地址优先，避免整库换平台后仍去旧目录取包。
                remote_base = url[: -len(name)]
            raw = fetch_remote(
                remote_base,
                name,
                cache_dir,
                opener=opener,
                expected_sha256=expected or None,
                catalog_version=self.source_asset_version,
                # DOTABYSS 官方会在同名 bundle 下替换内容(实测 spine 骨架包):
                # 哈希不符但连续两次字节一致时接受,实测值由采集回写清单。
                accept_republished=True,
            )
            _validate_unityfs(raw, name)
            return raw

        missing = (
            self.bundle_cache_dir / record.cdn_id / record.md5_hex
            if self.bundle_cache_dir is not None
            else record.md5_hex
        )
        raise FileNotFoundError(f"DOTABYSS 本机 bundle 缓存缺失且未启用官方取源: {missing}")

    def _fetch_audio_bank(
        self,
        bundle_ref: BundleRef | Mapping[str, Any],
        leaf: str,
        *,
        cache_dir: Any = None,
        opener: Any = None,
    ) -> bytes:
        """读取或下载一个独立 AWB 音频流。

        BGM 的 ACB 只带 cue 表，音频数据在独立 AWB 中；它不是 Unity 包，不能走
        通用 bundle 取源（后者会按 UnityFS 校验）。缓存按末段文件名平铺，命中且
        以 ``AFS2`` 开头就直接复用；官方模式未命中时按引用里的 URL 下载。

        Args:
            bundle_ref: 计划里的引用；``url`` 优先于按名字拼接。
            leaf: AWB 末段文件名。
            cache_dir: 下载缓存目录；官方模式必需。
            opener: 可注入的取源对象。

        Returns:
            bytes: AWB 原始字节。

        Raises:
            FileNotFoundError: 离线模式且本机缓存缺失。
            RuntimeError: 缓存损坏、HTTP 失败或下载结果不是 AWB。
            ValueError: 官方模式缺少缓存目录。

        复杂度:
            时间 O(AWB 字节 + 最多三次重试)，空间 O(AWB 字节)。
        """
        path = Path(cache_dir) / leaf if cache_dir is not None else None
        if path is not None and path.is_file():
            raw = path.read_bytes()
            if raw.startswith(AWB_MAGIC):
                return raw
            if self.source_mode != SOURCE_MODE_OFFICIAL or not self.cdn_base:
                raise RuntimeError(f"DOTABYSS AWB 缓存损坏: {path}")
        if self.source_mode != SOURCE_MODE_OFFICIAL or not self.cdn_base:
            raise FileNotFoundError(f"DOTABYSS 本机 AWB 缓存缺失且未启用官方取源: {path}")
        if path is None:
            raise ValueError("DOTABYSS 官方取源缺少下载缓存目录")
        name = str(_value(bundle_ref, "name", "") or leaf)
        url = str(_value(bundle_ref, "url", "") or "")
        if not url.startswith(("http://", "https://")):
            url = self.cdn_base + name.replace("\\", "/").lstrip("/")

        from collector.fetch import DEFAULT_TIMEOUT, no_proxy_opener, tls13_opener

        active = opener or no_proxy_opener()
        upgraded = False
        failure = ""
        for attempt in range(1, 4):
            try:
                with active.open(urllib.request.Request(url), timeout=DEFAULT_TIMEOUT) as response:
                    raw = response.read()
            except urllib.error.HTTPError as exc:
                # 与 bundle 取源一致：官方 CDN 对 TLS 1.2 统一 403，换 1.3 再试。
                if exc.code == 403 and opener is None and not upgraded:
                    upgraded = True
                    active = tls13_opener()
                    failure = f"HTTP {exc.code}"
                    continue
                if exc.code < 500 and exc.code not in {408, 429}:
                    raise RuntimeError(f"DOTABYSS AWB 下载失败 HTTP {exc.code}: {url}") from exc
                failure = f"HTTP {exc.code}"
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                failure = f"{type(exc).__name__}: {exc}"
            else:
                if not raw.startswith(AWB_MAGIC):
                    raise RuntimeError(f"DOTABYSS AWB 不是 AFS2 容器: {url}")
                path.parent.mkdir(parents=True, exist_ok=True)
                temporary = path.with_name(path.name + ".part")
                temporary.write_bytes(raw)
                os.replace(temporary, path)
                return raw
            if attempt < 3:
                time.sleep(0.5 * attempt)
        raise RuntimeError(f"DOTABYSS AWB 下载失败(共尝试 3 次):{failure} {url}")

    def _catalog_stories(self, stories: list[StoryMeta]) -> list[StoryMeta]:
        """只保留本代 catalog 收录了剧情脚本的主数据条目。

        主数据随游戏安装版本更新，而代际绑定的是某一版 catalog。新版才有的章节
        在 catalog 里没有脚本 bundle，把它们列进目录只会得到一片「缺脚本」；过滤
        掉之后目录与代际实际内容一致。

        catalog 没有任何剧情脚本时（合成测试替身、或只采了非剧情资源的代际）
        无从判断范围，保持原样，让受阻条目的缺件原因继续可见。

        Args:
            stories: 主数据里的剧情元数据。

        Returns:
            list[StoryMeta]: 本代 catalog 能提供脚本的条目。

        复杂度:
            时间 O(catalog bundle 数 + 剧情数)，空间 O(剧情数)。
        """
        if self.catalog is None:
            return list(stories)
        known: set[str] = set()
        for record in self.catalog.bundle_records.values():
            key = _story_key_from_bundle_hint(record.asset_hint)
            if key is not None:
                known.add(key)
        if not known:
            return list(stories)
        return [story for story in stories if story.key in known]

    def build_derived(
        self,
        index: Any,
        generation_root: Path,
        *,
        partial: bool = False,
        chapters: Iterable[str] | None = None,
    ) -> dict[str, bytes]:
        """从主数据、代际素材与剧情文本生成带代际身份的离线目录。

        目录条目取「主数据剧情」与「代际里已导出的剧情脚本」的并集：主数据只
        登记每组第一话，续篇脚本单独存在于 catalog；两者都编译成独立章节，续篇
        沿用主表条目的标题、系列与角色，并记下 ``part``/``parts``。酒馆剧情例外：
        它的三段脚本（开场、R18 本体、收尾）在原版里是同一章的连续资源，这里合成
        一章（``segment`` 分隔），不再按三段式列表展示。

        主数据来自游戏当前安装版本，可能比这一代 catalog 新：新版才有的章节在
        本代 catalog 里没有脚本 bundle，不能当成「本代缺件」列出来，否则目录里会
        多出播不了的章节。只有 catalog 收录了该剧情脚本、但这份代际没导出文本的
        条目才生成受阻条目，保留可见的缺件原因。

        没有本机主数据时，优先沿用上一代派生目录（:meth:`_reuse_previous_derived`），
        并从官方目录补充角色图标与立绘；这是更新路径，能保留上一代的原生窗口与
        Live2D 文档。干净机器没有上一代可比对，改为直接按当前代际的官方剧情脚本
        重建：剧情标题取脚本 ``title`` 指令，角色名取 ``charaload``，角色壳与立绘
        取官方 catalog。脚本与官方资源都没有时产出空目录，不再要求先装游戏。

        局部下载（``partial=True``）以当前激活代际的派生目录为基础合并：
        上一代已经能播放的章节保留原程序，只把本次新下载且更完整的章节替换
        进来；上一代没有的章节才按新脚本编译。这样按角色或单段剧情下载素材
        不会把 seed 里预编译的其余章节覆盖成空壳。给出 ``chapters`` 时只编译
        本次涉及的章节，其余章节由合并步骤沿用上一代程序，避免每次单章下载都
        重编译整份目录。

        剧情程序的 ``missing`` 保留全部缺件；只有画面素材（背景、立绘、Live2D、
        特效）缺失才阻断 ``playable``。语音、BGM 与音效属于可后补的音频，缺失
        时播放层静音跳过，不把整章判成不可播放。

        Args:
            index: 新代际索引。
            generation_root: 写入事务的活树根（``<library_root>/<game>``）。
            partial: 是否在上一代派生目录上合并；首次采集与整代重建为 ``False``。
            chapters: 本次要重编译的剧情键；``None`` 或空集合表示编译全部。
                仅在 ``partial=True`` 时生效，整代重建必须覆盖全部章节。
        """
        root = Path(generation_root)
        index_entries = list(_value(index, "entries", []))
        # 官方 catalog 里存在、但当前代际还没下载的角色资产（UnitResourceAsset、
        # CharaStand、图标）也要进入 roster；文件路径仍只从索引取，未下载的
        # 立绘与 Live2D 只登记成可下载入口。
        catalog_entries = _catalog_key_entries(self.catalog)
        catalog_arts = _catalog_unit_arts(self.catalog) or None
        catalog_scripts = _catalog_script_keys(self.catalog)
        roster_entries = [*index_entries, *catalog_entries]
        previous: dict[str, bytes] | None = None
        if partial:
            try:
                previous = self._reuse_previous_derived(index, generation_root)
            except RuntimeError:
                previous = None
        master = self.master_data
        metadata_source = "master_data"
        if master is not None:
            # 只解析主数据没登记的脚本，避免每次派生都重读全库剧本。
            unlisted = {
                key
                for key in _script_story_keys(index_entries)
                if master.story_for_key(key) is None
            }
            if unlisted:
                script_entries = [
                    entry for entry in index_entries
                    if str(_value(entry, "key", "")) in unlisted
                ]
                script_stories = _official_script_stories(script_entries, root)
                if script_stories:
                    supplemented = _ScriptSupplementedMasterData(
                        master, _OfficialMasterData(script_stories, {})
                    )
                    if supplemented.supplemented:
                        master = supplemented
                        metadata_source = "official_script"
        identity = _generation_identity(index, self.source_mode)
        if master is None:
            if previous is None:
                try:
                    payloads = self._reuse_previous_derived(index, generation_root)
                except RuntimeError:
                    master = _OfficialMasterData(
                        _official_script_stories(index_entries, root),
                        _catalog_art_assets(roster_entries),
                    )
                    metadata_source = (
                        "official_script" if master.stories() else "official_catalog"
                    )
                else:
                    catalog_doc = json.loads(payloads["catalog.json"].decode("utf-8"))
                    if isinstance(catalog_doc, dict):
                        previous_roster = catalog_doc.get("roster")
                        # 新下载的立绘要重新生成分层场景;上一代派生目录里没有它们,
                        # 官方目录分支又会在下面直接返回,不补就会永远只有图标。
                        portrait_payloads, portrait_scenes = _portrait_scenes(
                            index_entries, root, identity
                        )
                        payloads.update(portrait_payloads)
                        official_roster = _official_catalog_roster(
                            roster_entries,
                            root,
                            previous_roster,
                            allowed_arts=catalog_arts,
                            portrait_scenes=portrait_scenes,
                        )
                        _attach_voice_groups(
                            official_roster,
                            _voice_groups_by_art(self.catalog, self.classify),
                        )
                        _attach_live2d_groups(
                            official_roster,
                            _catalog_live2d_groups(self.catalog),
                        )
                        roster = _dedupe_roster_by_official_family(
                            _apply_story_roster_names(official_roster, payloads)
                        )
                        _attach_reused_official_voice_documents(
                            roster, index_entries, root, identity, payloads
                        )
                        _apply_voice_document_names(payloads, roster)
                        catalog_doc["roster"] = roster
                        # 只有官方目录确实补进或更新了角色时才改来源标记；否则 roster
                        # 仍是上一代内容，provenance 应保持 previous_generation。
                        if official_roster != previous_roster:
                            catalog_doc["metadataSource"] = "official_catalog"
                        payloads["catalog.json"] = _json_bytes(catalog_doc)
                    return _prune_stale_roster_assets(payloads, root)
            else:
                # 局部下载且本机没有主数据：只按本次导出的脚本生成候选目录，
                # 其余章节由合并步骤从上一代派生目录保留。
                master = _OfficialMasterData(
                    _official_script_stories(index_entries, root),
                    _catalog_art_assets(roster_entries),
                )
                metadata_source = (
                    "official_script" if master.stories() else "official_catalog"
                )
        entries_by_key = {
            str(_value(entry, "key", "")): entry for entry in index_entries
        }
        material_catalog = _material_catalog(index_entries)
        stories: list[dict[str, Any]] = []
        characters: dict[str, dict[str, str]] = {}
        programs: dict[str, bytes] = {}
        # 音效 cue 名到代际内相对路径；剧情编译时按 cue 查表，查不到才记缺件。
        audio_index = _audio_index(index_entries)
        # 分层立绘场景先建好：剧情里的 actors 只带场景路径，播放层再按需读取。
        portrait_payloads, portrait_scenes = _portrait_scenes(index_entries, root, identity)
        # 原生剧情窗口（对话框底图、文字度量与字体图集）同样在派生阶段落定路径。
        window_payloads, window_path = _window_payload(index_entries, root, identity)
        # Live2D 模型：一个模型一份派生文档，播放层按 l2dshow 的参数查表。
        live2d_payloads, live2d_models = _live2d_models(index_entries, root, identity)
        # 演出特效：一个预制体一份派生文档，命令按特效路径查表。
        effect_payloads, effects = _effects_payload(index_entries, root, identity)
        # 角色鉴赏目录：主数据里的全部角色、衣装 G/X 立绘、Live2D 与角色语音。
        # 语音组同时取官方 catalog，本机没下载过的新角色也能从页面发起下载。
        voice_groups_by_art = _voice_groups_by_art(self.catalog, self.classify)
        roster, voice_payloads = _character_roster(
            index_entries, root, identity, master, portrait_scenes, live2d_models,
            voice_groups_by_art,
        )
        # 本机主数据可能落后于官方 catalog：索引里已有立绘或图标、主数据还没
        # 登记的新角色，也要补进鉴赏目录；否则更新后新角色不会出现在列表里。
        supplemented = _official_catalog_roster(
            roster_entries,
            root,
            roster,
            allowed_arts=catalog_arts,
        )
        _attach_voice_groups(supplemented, voice_groups_by_art)
        _attach_live2d_groups(supplemented, _catalog_live2d_groups(self.catalog))
        _attach_official_voice_documents(
            supplemented, index_entries, root, identity, voice_payloads
        )
        if metadata_source == "master_data" and supplemented != roster:
            metadata_source = "official_catalog"
        roster = _dedupe_roster_by_official_family(supplemented)

        master_stories = self._catalog_stories(master.stories())
        story_keys = {metadata.key for metadata in master_stories}
        story_keys.update(_script_story_keys(index_entries))
        # 官方目录已经列出的剧情脚本，即使本代还没下载，也要进剧情总览：
        # 章节标题等脚本下载后由 ``_ScriptSupplementedMasterData`` 补齐。
        story_keys.update(catalog_scripts)
        # 酒馆剧情的三段脚本先并成一章；其余续篇脚本各自成章（见 ``_story_units``）。
        units = _story_units(story_keys)
        # 续篇的「第几话」不能按 key 末位数字推断：主数据里 01/02 可能各自是独立
        # 章节（如 mas_...0901 与 mas_...0902），而 0903/0904 才是 0901 的续话。
        # 因此按「归到同一主表 key 的脚本」排序取序号，序号与总数全部来自实际条目。
        groups: dict[str, list[str]] = {}
        for unit_key, unit_sources in units:
            metadata = _story_metadata_for(
                master, unit_key, unit_sources, catalog_scripts
            )
            if metadata is not None:
                groups.setdefault(metadata.key, []).append(unit_key)

        story_parts: dict[str, tuple[int, int]] = {}
        for parent_key, unit_keys in groups.items():
            for position, key in enumerate(unit_keys, start=1):
                story_parts[key] = (position, len(unit_keys))

        # 局部下载只重编译本次涉及的章节;整代重建或未指定章节时编译全部。
        chapter_filter: set[str] | None = None
        if partial and chapters is not None:
            chapter_filter = {
                str(key) for key in chapters
                if isinstance(key, str) and key
            }
            if not chapter_filter:
                chapter_filter = None
            else:
                # 局部更新也要补进官方目录新登记、但上一代目录没有的章节；否则
                # 基础资料更新只编译本次选中的键，新增占位章会被合并步骤遗漏。
                previous_story_keys: set[str] = set()
                previous_catalog = None
                if previous is not None:
                    try:
                        previous_catalog = json.loads(
                            previous["catalog.json"].decode("utf-8")
                        )
                    except (
                        KeyError,
                        AttributeError,
                        UnicodeDecodeError,
                        json.JSONDecodeError,
                        TypeError,
                        ValueError,
                    ):
                        pass
                if isinstance(previous_catalog, dict):
                    previous_stories = previous_catalog.get("stories")
                    if isinstance(previous_stories, list):
                        previous_story_keys = {
                            str(item["key"])
                            for item in previous_stories
                            if isinstance(item, Mapping) and item.get("key")
                        }
                chapter_filter.update(
                    unit_key
                    for unit_key, sources in units
                    if unit_key not in previous_story_keys
                    and catalog_scripts.intersection((unit_key, *sources))
                )

        for unit_key, sources in units:
            if (
                chapter_filter is not None
                and unit_key not in chapter_filter
                and not chapter_filter.intersection(sources)
            ):
                continue
            parent = _story_metadata_for(master, unit_key, sources, catalog_scripts)
            if parent is None:
                # 离线快照里的残留脚本没有主数据归属，仍按旧口径排除。
                continue
            part, parts = story_parts[unit_key]
            metadata = parent if unit_key == parent.key else replace(parent, key=unit_key)
            character_id = metadata.character_id
            art_id = metadata.art_id
            if character_id is not None and master is not None:
                # 剧情脚本用立绘 id 当角色 id 时归一到主数据角色，避免同一角色
                # 在目录里出现两行。
                lookup = getattr(master, "character_for_art", None)
                canonical = lookup(str(character_id)) if callable(lookup) else None
                if canonical is not None:
                    character_id = canonical
                    art_for = getattr(master, "art_for_character", None)
                    if callable(art_for):
                        art_id = art_for(canonical) or art_id
            character_doc: dict[str, str] | None = None
            story_character_id = ""
            blockers: list[str] = []
            if character_id is not None:
                # 官方目录里已登记、但脚本还没下载的角色章也要挂到角色，
                # 否则它们会掉进“未归入任何视图”，角色页也没有剧情下载入口。
                story_character_id = str(character_id)
                display_name = (
                    metadata.character_name.strip()
                    or _roster_display_name(roster, art_id)
                    or f"角色 {character_id}"
                )
                portrait_key = _find_material_key(
                    index_entries, root, art_id, {"charastand"}, material_catalog
                )
                if portrait_key is None:
                    # 新角色通常先下图标；没有立绘时用图标当剧情列表头像。
                    portrait_key = _find_material_key(
                        index_entries, root, art_id, {"icon"}, material_catalog
                    )
                spine_only = False
                if portrait_key is None:
                    spine_key, _spine_files = _usable_spine_material(
                        index_entries, root, art_id, material_catalog,
                        entries_by_key,
                    )
                    spine_only = spine_key is not None
                if portrait_key is None:
                    portrait_key = f"missing/character/{character_id}/portrait"
                    if not spine_only:
                        blockers.append(
                            f"缺少角色立绘素材:{art_id or character_id}"
                        )
                characters[story_character_id] = {
                    "id": story_character_id,
                    "name": display_name,
                    "portrait_key": portrait_key,
                }

            program, story_blockers = _compile_story(
                metadata, index_entries, root, identity, master, audio_index,
                material_catalog, portrait_scenes, live2d_models, sources,
                effects=effects,
            )
            blockers.extend(story_blockers)
            missing = sorted(program["missing"])
            missing_visual = [item for item in missing if not _is_audio_missing(item)]
            if missing_visual:
                # 文字与画面素材不在库里的章节不能算可播放。语音、背景语音、
                # BGM 与音效缺失只影响声音，播放层静音跳过，不阻断整章。
                blockers.append(f"缺 {len(missing_visual)} 项素材，先下载本章资源")
            blockers = sorted(set(blockers))
            text_events = sum(1 for event in program["events"] if event[0] in {"m", "n"})
            program_path = f"stories/{metadata.key}.json"
            programs[program_path] = _json_bytes(program)
            row = {
                "key": metadata.key,
                "title": metadata.title,
                "series": metadata.series,
                "character_id": story_character_id,
                "part": part,
                "parts": parts,
                "playable": not blockers and text_events > 0,
                "blockers": blockers,
                "missing": missing,
                "warnings": program["warnings"],
                "ignored_count": sum(item["count"] for item in program["ignored"]),
                "program_path": program_path,
            }
            if any(item_key in catalog_scripts for item_key in (metadata.key, *sources)):
                # 官方目录已登记（即使脚本/素材还没下载）；局部合并据此保留
                # 新增的未下载占位，而不是当成主数据空壳丢掉。
                row["catalog"] = True
            stories.append(row)

        _apply_story_character_names(characters, _story_roster_name_candidates(programs))
        _attach_orphan_character_stories(stories, characters)
        roster = _apply_story_roster_names(roster, programs)
        _apply_voice_document_names(voice_payloads, roster)
        referenced_characters = {
            str(row["character_id"]) for row in stories if row.get("character_id")
        }
        aliases = _character_merge_aliases(characters, referenced_characters)
        characters = _merge_duplicate_characters(characters, referenced_characters)
        _remap_story_characters(stories, aliases)
        catalog_doc = {
            "schema": identity["schema"],
            "game": identity["game"],
            "generation": identity["generation"],
            "source": identity["source"],
            "source_mode": self.source_mode,
            "metadataSource": metadata_source,
            "characters": [characters[key] for key in sorted(characters)],
            "stories": stories,
            # 角色鉴赏目录：全部主数据角色、皮肤 G/X 立绘、动态模型与语音。
            # 旧字段 ``characters`` 只含剧情登场角色，保留给章节列表。
            "roster": roster,
            # 原生窗口文档路径；未导出时为 null，播放层据此退回 CSS 文本框。
            "ui": window_path,
            # Live2D 模型 id 到派生文档；没有模型时为空对象，播放层据此跳过动态 CG。
            "live2d": live2d_models,
        }
        payloads = {
            **portrait_payloads,
            **window_payloads,
            **live2d_payloads,
            **effect_payloads,
            **voice_payloads,
            "catalog.json": _json_bytes(catalog_doc),
            **programs,
        }
        if previous is not None:
            payloads = _merge_partial_derived(previous, payloads)
            # 官方目录行在本代没有 outv 条目时 voice 仍是空的，但上一代的
            # 语音文档与音频文件还在活树里。合并后按已有文档回填，仍不存在
            # 的由下面的 _prune_unbacked_voice 收敛。
            payloads = _backfill_roster_voice_from_payloads(payloads, root)
            # 上一代可能来自旧版 seed：目录写着语音条数，音频却没随包发布。
            # 合并后按本代实际落盘文件复核，避免把未下载继续显示成已下载。
            payloads = _prune_unbacked_voice(payloads, root)
        return _prune_stale_roster_assets(_dedupe_catalog_characters(payloads), root)

    def build_derived_for_delete(
        self, index: Any, generation_root: Path
    ) -> dict[str, bytes]:
        """删除后重建派生目录：存活条目未变，直接复用上一代文档。

        整代重编译要为未改动的九千多条条目重新解析素材，是删除里最慢的一段。
        删除只减少索引条目，存活条目的派生结果与上一代完全相同，后续的
        :meth:`filter_delete_artifacts` 负责移除被删实体。只有上一代与当前索引
        来源身份一致时才复用，否则回退整代重建。

        Args:
            index: 删除后的新代际索引。
            generation_root: 当前游戏活树根。

        Returns:
            dict[str, bytes]: 派生相对路径到字节。
        """
        identity = _generation_identity(index, self.source_mode)
        previous_catalog = _read_catalog_document(
            Path(generation_root) / "derived" / "catalog.json"
        )
        if (
            previous_catalog.get("source") != identity["source"]
            or previous_catalog.get("source_mode") != identity["source_mode"]
        ):
            return self.build_derived(index, generation_root, partial=False)
        return self._reuse_previous_derived(
            index, generation_root, metadata_source=None
        )

    def build_overlay_artifacts(
        self,
        index: Any,
        generation_root: Path,
        *,
        previous_index: Any | None = None,
        chapters: Iterable[str] | None = None,
        previous_catalog: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """生成按需下载的轻量产物与观看层目录补丁。

        与完整发布不同，这里只编译本次选中的章节；上一代已能播放的章节和
        已经写过的程序不重复落盘。目录补丁按当前基础目录做差集，再叠加上
        一轮补丁，观看层启动时直接合并即可：

        * ``stories``：本次或此前增量下载后变为可播放的章节行；
        * ``characters`` / ``roster``：语音、衣装或 Live2D 发生变化的角色行；
        * ``live2d`` / ``ui``：新增的模型与原生窗口文档。

        文件路径相对游戏根（``derived/stories/<key>.json``）；已有目标文件
        通常视为上一轮增量已经发布。立绘场景保持固定路径，内容变化时显式标记
        替换，避免旧场景继续引用过期图层。

        Args:
            index: 基础索引加已有增量条目后的候选索引。
            generation_root: 当前游戏活树根。
            previous_index: 当前激活代际索引；仅用于兼容调用签名。
            chapters: 本次选中的剧情键；空集合表示只更新角色目录。
            previous_catalog: 上一轮已写入观看层的目录补丁。

        Returns:
            dict: ``{"files": {路径: 产物}, "catalog": 目录补丁}``。
        """
        root = Path(generation_root)
        chapter_keys = {
            str(key) for key in (chapters or ())
            if isinstance(key, str) and key
        }
        # 空集合在 build_derived 里表示「编译全部」；角色语音等非剧情下载
        # 需要跳过剧情编译，用一个不会命中的键占位。
        build_chapters = sorted(chapter_keys) or ["__overlay_roster_only__"]
        built = self.build_derived(
            index, root, partial=True, chapters=build_chapters
        )
        try:
            merged_catalog = json.loads(built["catalog.json"].decode("utf-8"))
        except (KeyError, UnicodeDecodeError, json.JSONDecodeError, TypeError) as exc:
            raise RuntimeError("DOTABYSS 增量目录无法解析") from exc
        if not isinstance(merged_catalog, Mapping):
            raise RuntimeError("DOTABYSS 增量目录不是对象")
        base_catalog = _read_catalog_document(root / "derived" / "catalog.json")
        previous = previous_catalog if isinstance(previous_catalog, Mapping) else {}
        current_source = _generation_identity(index, self.source_mode)["source"]

        patch: dict[str, Any] = {}
        files: dict[str, dict[str, Any]] = {}
        for relative, payload in built.items():
            if not relative.startswith("portraits/") or not isinstance(payload, bytes):
                continue
            target = root / "derived" / relative
            if not target.exists():
                continue
            if target.read_bytes() != payload:
                files[f"derived/{relative}"] = {
                    "data": payload,
                    "role": "text",
                    "replace": True,
                }

        base_stories = _index_rows(base_catalog.get("stories"), "key")
        merged_stories = _index_rows(merged_catalog.get("stories"), "key")
        stories = _index_rows(previous.get("stories"), "key")
        for key in sorted(chapter_keys):
            row = merged_stories.get(key)
            if not isinstance(row, Mapping):
                continue
            if base_stories.get(key) == row:
                # 基础目录已经和本次合并结果一致时，撤掉上一轮补丁，避免旧行
                # 一直盖在已经更新的基础目录上。
                stories.pop(key, None)
                continue
            program_path = str(row.get("program_path") or f"stories/{key}.json")
            target = root / "derived" / program_path
            payload = built.get(program_path)
            if isinstance(payload, bytes) and payload:
                try:
                    current = target.read_bytes() if target.is_file() else None
                except OSError:
                    current = None
                if current != payload:
                    # 基础目录里的旧程序通常已经落盘；本次补进立绘或音频后
                    # 程序必须原地替换，否则补丁行说可播放、播放层仍读旧程序。
                    files[f"derived/{program_path}"] = {
                        "data": payload,
                        "role": "text",
                        "tags": ["story-program"],
                        "replace": target.is_file(),
                        "ext": {"chapter": key},
                    }
            # 受阻章节也要发布缺件行：局部补齐后 missing 会变短，页面不能继续
            # 显示基础目录里已经解决的缺件。
            stories[key] = dict(row)
        if stories:
            patch["stories"] = [stories[key] for key in sorted(stories)]

        roster_rows: dict[str, dict[str, Any]] = {}
        for field, id_field in (("characters", "id"), ("roster", "id")):
            base_rows = _index_rows(base_catalog.get(field), id_field)
            merged_rows = _index_rows(merged_catalog.get(field), id_field)
            rows = _index_rows(previous.get(field), id_field)
            for identifier, row in merged_rows.items():
                previous_row = rows.get(identifier)
                if isinstance(previous_row, Mapping):
                    # 全量重建可能丢掉上一轮补丁里的语音计数（目录重建时没有
                    # 主数据或未重新导出语音），上一轮补丁是唯一来源，合并时保留。
                    merged_row = {**previous_row, **row}
                    previous_voice = previous_row.get("voice")
                    if (
                        isinstance(previous_voice, Mapping)
                        and not isinstance(merged_row.get("voice"), Mapping)
                    ):
                        merged_row["voice"] = dict(previous_voice)
                else:
                    merged_row = dict(row)
                if merged_row == base_rows.get(identifier):
                    rows.pop(identifier, None)
                else:
                    rows[identifier] = merged_row
            if field == "roster":
                roster_rows = rows
            if rows:
                patch[field] = [rows[key] for key in sorted(rows)]

        # 语音文档路径固定为 ``voices/<角色>.json``；内容变了不能覆盖，改用
        # 带内容摘要的新路径，目录补丁里的 voice.path 跟着换。
        for identifier, row in list(roster_rows.items()):
            voice = row.get("voice")
            if not isinstance(voice, Mapping):
                continue
            relative = str(voice.get("path") or "")
            payload = built.get(relative)
            target = root / "derived" / relative
            if not isinstance(payload, bytes) or not target.is_file():
                continue
            try:
                current = target.read_bytes()
            except OSError:
                continue
            if current == payload:
                continue
            try:
                existing = json.loads(target.read_text(encoding="utf-8"))
            except (OSError, UnicodeError, json.JSONDecodeError):
                existing = None
            if _document_source_is_stale(existing, current_source):
                files[f"derived/{relative}"] = {
                    "data": payload,
                    "role": "text",
                    "replace": True,
                }
                continue
            digest = hashlib.sha256(payload).hexdigest()[:8]
            new_relative = f"{PurePosixPath(relative).with_suffix('')}.{digest}.json"
            roster_rows[identifier] = {
                **row,
                "voice": {**voice, "path": new_relative},
            }
            files[f"derived/{new_relative}"] = {
                "data": payload,
                "role": "text",
            }
        if roster_rows:
            patch["roster"] = [roster_rows[key] for key in sorted(roster_rows)]

        base_live2d = base_catalog.get("live2d")
        merged_live2d = merged_catalog.get("live2d")
        previous_live2d = previous.get("live2d")
        if isinstance(base_live2d, Mapping) and isinstance(merged_live2d, Mapping):
            live2d = dict(previous_live2d) if isinstance(previous_live2d, Mapping) else {}
            for identifier, path in merged_live2d.items():
                if base_live2d.get(identifier) == path:
                    live2d.pop(identifier, None)
                else:
                    live2d[str(identifier)] = path
            if live2d:
                patch["live2d"] = live2d

        base_ui = base_catalog.get("ui")
        merged_ui = merged_catalog.get("ui")
        if merged_ui and merged_ui != base_ui:
            patch["ui"] = merged_ui

        # 目录补丁引用的派生文档必须一起落盘。已有路径只在 JSON 文档明确来自
        # 其它资源身份时替换，避免旧代际特效等文档被永久沿用。
        for relative, payload in built.items():
            if relative == "catalog.json" or not isinstance(payload, bytes):
                continue
            path = f"derived/{relative}"
            if path in files:
                continue
            target = root / path
            if target.is_file():
                if not relative.lower().endswith(".json"):
                    continue
                try:
                    if target.read_bytes() == payload:
                        continue
                    existing = json.loads(target.read_text(encoding="utf-8"))
                except (OSError, UnicodeError, json.JSONDecodeError):
                    continue
                if not _document_source_is_stale(existing, current_source):
                    continue
                files[path] = {
                    "data": payload,
                    "role": "text",
                    "replace": True,
                }
                continue
            files[path] = {"data": payload, "role": "text"}
        return {"files": files, "catalog": patch}

    def _reuse_previous_derived(
        self,
        index: Any,
        generation_root: Path,
        *,
        metadata_source: str | None = "previous_generation",
    ) -> dict[str, bytes]:
        """沿用当前激活代际的派生目录。

        官方公开清单只描述 bundle 与资源地址；角色名、衣装与剧情标题只存在于
        客户端下载的 MessagePack 主数据里。更新任务允许没有本机安装，此时派生
        目录沿用上一代内容，只把 generation/source 身份换成新索引，并在
        ``catalog.json`` 里标记 ``metadataSource=previous_generation``。

        删除任务也用这份复用：存活条目的派生结果与上一代相同，只有被删实体
        需要后续过滤；此时传 ``metadata_source=None`` 保留上一代的来源标记，
        不把「没有主数据」的标记写进正常删除。

        Args:
            index: 新代际索引。
            generation_root: 写入事务的活树根（``<library_root>/<game>``）。
            metadata_source: 写进目录的来源标记；``None`` 表示保留原值。

        Returns:
            dict[str, bytes]: 派生相对路径到字节。

        Raises:
            RuntimeError: 没有可复用的上一代派生目录。

        复杂度:
            时间/空间 O(上一代派生文件总量)。
        """
        identity = _generation_identity(index, self.source_mode)
        library_root = Path(generation_root).parent
        try:
            from core.library.layout import active_game_root

            active_root = active_game_root(library_root, GAME)
        except (FileNotFoundError, ValueError) as exc:
            raise RuntimeError(
                "DOTABYSS 没有本机主数据，也没有可复用的上一代目录；"
                "请先启动游戏完成一次资源更新，或用 --download-cache 指定主数据"
            ) from exc
        derived_dir = active_root / "derived"
        if not derived_dir.is_dir():
            raise RuntimeError(f"DOTABYSS 没有可复用的上一代派生目录: {derived_dir}")
        payloads: dict[str, bytes] = {}
        for path in sorted(derived_dir.rglob("*")):
            if not path.is_file():
                continue
            relative = path.relative_to(derived_dir).as_posix()
            data = path.read_bytes()
            if relative.lower().endswith(".json"):
                try:
                    document = json.loads(data.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    document = None
                if isinstance(document, dict):
                    document.update(identity)
                    if relative == "catalog.json" and metadata_source is not None:
                        document["metadataSource"] = metadata_source
                    data = _json_bytes(document)
            payloads[relative] = data
        if "catalog.json" not in payloads:
            raise RuntimeError(
                f"DOTABYSS 上一代派生目录缺少 catalog.json: {derived_dir}"
            )
        return payloads

    def export_bundle(self, raw: bytes, entries: list[dict[str, Any]]) -> Any:
        """按 DOTABYSS 的资源形态导出：立绘预制体合成 PNG，图片走候选回退，音效拆成 WAV，其余交给通用导出器。

        立绘条目在 catalog 里是 ``CharaStand*.prefab``，包内没有同名 Texture2D，
        通用导出器会把它记成导出失败。这里把这类预制体交给
        :func:`games.dotabyss.portraits.export_portrait`：合成图占唯一的
        ``texture`` 角色，逐层 PNG 用 ``image`` 角色一并导出，表情因此可以在
        播放层切换；分层失败时退回 :func:`~games.dotabyss.portraits.render_portrait`
        的单张合成图，角色仍可上台。
        图片条目（背景、图标、剧情缩略图）交给
        :func:`games.dotabyss.export.export_images`，按同名与唯一候选回退；
        音效条目交给 :func:`games.dotabyss.audio.export_audio`，一个 ACB 拆成
        多条 WAV；文本仍走通用导出器。

        Args:
            raw: bundle 原始字节。
            entries: 该包的条目列表，每项至少含 ``key`` 与 ``role``。

        Returns:
            ExportResult: 合并后的成功文件、失败原因与不可导出键。

        复杂度:
            时间 O(该包解析 + 立绘层数)，空间 O(整身图像素 + 分层图像素)。
        """
        from collector.unity import ExportResult, ensure_unity_export_importable, export_entries

        ensure_unity_export_importable()
        from .audio import export_audio
        from .export import export_images
        from .nativeui import WindowError, export_window
        from .portraits import PortraitError, export_portrait, layer_file_name, render_portrait

        prefabs: list[dict[str, Any]] = []
        spines: list[dict[str, Any]] = []
        images: list[dict[str, Any]] = []
        audio: list[dict[str, Any]] = []
        scenes: list[dict[str, Any]] = []
        models: list[dict[str, Any]] = []
        effects: list[dict[str, Any]] = []
        generic: list[dict[str, Any]] = []
        for entry in entries:
            key = str(entry.get("key", ""))
            if SPINE_PREFAB_RE.fullmatch(key):
                spines.append(entry)
            elif entry.get("role") == "scene":
                scenes.append(entry)
            elif entry.get("role") == "model":
                models.append(entry)
            elif entry.get("role") == "effect":
                effects.append(entry)
            elif key.lower().endswith(".prefab") and entry.get("role") == "texture":
                prefabs.append(entry)
            elif entry.get("role") == "audio":
                audio.append(entry)
            elif entry.get("role") == "texture":
                images.append(entry)
            else:
                generic.append(entry)
        result = export_entries(raw, generic) if generic else ExportResult()
        for entry in scenes:
            self._export_window(raw, entry, result)
        for entry in models:
            self._export_live2d(raw, entry, result)
        for entry in spines:
            self._export_spine(raw, entry, result)
        for entry in effects:
            self._export_effect(raw, entry, result)
        image_files, image_failures = export_images(raw, images)
        result.files.extend(image_files)
        result.failures.extend(image_failures)
        audio_files, audio_failures = self._export_audio(raw, audio)
        result.files.extend(audio_files)
        result.failures.extend(audio_failures)
        for entry in prefabs:
            key = str(entry["key"])
            stem = PurePosixPath(key).name.rsplit(".", 1)[0]
            # 落盘名改成 .png：内容已是 PNG，扩展名决定观看层的 MIME 与展示。
            try:
                portrait = export_portrait(raw)
            except PortraitError as exc:
                # 分层失败仍退回合成图：表情切不了，但这个角色还能上台。
                try:
                    data = render_portrait(raw)
                except PortraitError as fallback:
                    result.failures.append(f"{key}: {exc}; 合成回退失败: {fallback}")
                    continue
                result.files.append((key, "texture", stem + ".png", data))
                continue
            result.files.append((key, "texture", stem + ".png", portrait.composite))
            # 分层图沿用同一资源键、角色 image；索引组装会把计划外角色并入该键条目。
            for layer, data in portrait.layers:
                result.files.append((key, "image", layer_file_name(layer), data))
        return result

    def _export_audio(self, raw: bytes, entries: list[dict[str, Any]]) -> Any:
        """导出音频条目；流式 BGM 先取它依赖的独立 AWB。

        Args:
            raw: 音频所在 bundle 的原始字节。
            entries: 该包的音频条目，含 ``key`` 与 ``bundle_refs``。

        Returns:
            tuple: 与 :func:`games.dotabyss.audio.export_audio` 相同的
            ``(files, failures)``。

        复杂度:
            时间 O(ACB 字节 + AWB 字节 + 解出的 PCM)，空间 O(单个音频包)。
        """
        from .audio import export_audio

        key = str(entries[0].get("key", "")) if entries else ""
        bank: bytes | None = None
        for entry in entries:
            for ref in list(entry.get("bundle_refs") or [])[1:]:
                name = str(ref.get("name", ""))
                leaf = _awb_leaf(name)
                if leaf is None:
                    continue
                try:
                    bank = self.fetch_bundle(
                        ref, cache_dir=self.export_cache_dir, source=None
                    )
                    break
                except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
                    return [], [f"{key}: 音频依赖 {leaf} 不可用:{exc}"]
            if bank is not None:
                break
        return export_audio(raw, entries, awb=bank)

    def _export_window(self, raw: bytes, entry: Mapping[str, Any], result: Any) -> None:
        """把剧情 UI 场景导成窗口文档与贴图，写进导出结果。

        场景里的贴图与 TMP 字体在依赖包里，UnityPy 需要拿到整个闭包才能解析
        跨包引用，所以这里按条目带的 ``bundle_refs`` 逐包取字节；本机 Caches
        与采集器的下载缓存都命中不了时明确失败，不导出缺图的窗口。

        Args:
            raw: 场景 bundle 字节。
            entry: 场景条目，含 ``key`` 与 ``bundle_refs``。
            result: 累积的导出结果，就地追加文件与失败原因。

        Returns:
            None.

        复杂度:
            时间 O(依赖包总字节 + 图集像素)，空间 O(闭包字节 + 图集位图)。
        """
        from .nativeui import WindowError, export_window

        key = str(entry.get("key", ""))
        dependencies: list[bytes] = []
        for ref in list(entry.get("bundle_refs") or [])[1:]:
            try:
                dependencies.append(
                    self.fetch_bundle(ref, cache_dir=self.export_cache_dir, source=None)
                )
            except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
                result.failures.append(f"{key}: 依赖包 {ref.get('name', '?')} 不可用:{exc}")
                return
        try:
            window = export_window(raw, dependencies, _client_resources(
                self.export_cache_dir,
                allow_network=self.source_mode == SOURCE_MODE_OFFICIAL,
            ))
        except WindowError as exc:
            result.failures.append(f"{key}: {exc}")
            return
        except Exception as exc:  # noqa: BLE001 - 解析期异常统一记进导出失败
            result.failures.append(f"{key}: 剧情界面导出异常:{exc!r}")
            return
        result.files.append((key, "scene", WINDOW_DOCUMENT, window.document))
        for name, data in window.images:
            result.files.append((key, "image", name, data))

    def _export_live2d(self, raw: bytes, entry: Mapping[str, Any], result: Any) -> None:
        """把 Live2D 预制体导成 moc3、贴图与演出文档，写进导出结果。

        ``moc3`` 在依赖的 ``*.asset`` 包里，贴图与动画片段在预制体包内；播放层
        还要按绘制对象还原混合模式，所以四类产物一次导出。依赖包读不到、模型缺
        ``MOC3`` 或缺贴图时明确失败，不产出画不出来的模型。

        Args:
            raw: 预制体所在的 bundle 字节。
            entry: 模型条目，含 ``key`` 与 ``bundle_refs``。
            result: 累积的导出结果，就地追加文件与失败原因。

        Returns:
            None.

        复杂度:
            时间 O(依赖包总字节 + 贴图像素 + 动画曲线数)，空间 O(闭包字节 + 贴图位图)。
        """
        from .live2d import Live2DError, export_live2d

        key = str(entry.get("key", ""))
        dependencies: list[bytes] = []
        for ref in list(entry.get("bundle_refs") or [])[1:]:
            try:
                dependencies.append(
                    self.fetch_bundle(ref, cache_dir=self.export_cache_dir, source=None)
                )
            except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
                result.failures.append(f"{key}: 依赖包 {ref.get('name', '?')} 不可用:{exc}")
                return
        try:
            model = export_live2d(raw, dependencies)
        except Live2DError as exc:
            result.failures.append(f"{key}: {exc}")
            return
        except Exception as exc:  # noqa: BLE001 - 解析期异常统一记进导出失败
            result.failures.append(f"{key}: Live2D 导出异常:{exc!r}")
            return
        result.files.append((key, "model", model.moc[0], model.moc[1]))
        for name, data in model.images:
            result.files.append((key, "image", name, data))
        result.files.append((key, "document", "performance.json", model.performance))
        result.files.append((key, "document", "materials.json", model.materials))

    def _export_spine(self, raw: bytes, entry: Mapping[str, Any], result: Any) -> None:
        """从 Spine 预制体和依赖闭包导出 skeleton、atlas 与页面贴图。"""
        from .spine import SpineError, export_spine

        key = str(entry.get("key", ""))
        dependencies: list[bytes] = []
        for ref in list(entry.get("bundle_refs") or [])[1:]:
            try:
                dependencies.append(
                    self.fetch_bundle(ref, cache_dir=self.export_cache_dir, source=None)
                )
            except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
                result.failures.append(
                    f"{key}: 依赖包 {ref.get('name', '?')} 不可用:{exc}"
                )
                return
        try:
            exported = export_spine(raw, dependencies)
        except SpineError as exc:
            result.failures.append(f"{key}: {exc}")
            return
        except Exception as exc:  # noqa: BLE001 - 解析期异常统一记进导出失败
            result.failures.append(f"{key}: Spine 导出异常:{exc!r}")
            return
        stem = PurePosixPath(key).name.rsplit(".", 1)[0]
        result.files.append((key, "skel", stem + ".skel", exported.skel))
        result.files.append((key, "atlas", stem + ".atlas", exported.atlas))
        for name, data in exported.images:
            result.files.append((key, "texture", name, data))

    def _export_effect(self, raw: bytes, entry: Mapping[str, Any], result: Any) -> None:
        """把演出特效预制体导成粒子文档与贴图，写进导出结果。

        预制体拿不到材质的贴图就画不出来，所以和窗口一样先取整个依赖闭包；
        有粒子在发射却一层都解析不出时明确失败，不产出半套特效。完全没有粒子
        组件的预制体（抓屏用的 ``DotNovelBgGrab``），以及粒子全部默认不发射的
        预制体，导出一份空文档，证明条目结构完整，不让整个代际因它标成不完整。

        Args:
            raw: 特效预制体所在的 bundle 字节。
            entry: 特效条目，含 ``key`` 与 ``bundle_refs``。
            result: 累积的导出结果，就地追加文件与失败原因。

        Returns:
            None.

        复杂度:
            时间 O(依赖包总字节 + 节点数 + 贴图像素)，空间 O(闭包字节 + 贴图位图)。
        """
        from .effects import EffectEmpty, EffectError, export_effect

        key = str(entry.get("key", ""))
        effect = _effect_id(key)
        if not effect:
            result.failures.append(f"{key}: 演出特效路径为空")
            return
        dependencies: list[bytes] = []
        for ref in list(entry.get("bundle_refs") or [])[1:]:
            try:
                dependencies.append(
                    self.fetch_bundle(ref, cache_dir=self.export_cache_dir, source=None)
                )
            except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
                result.failures.append(f"{key}: 依赖包 {ref.get('name', '?')} 不可用:{exc}")
                return
        try:
            exported = export_effect(raw, effect, dependencies)
        except EffectEmpty:
            # 有粒子组件却一层都没导出（缺材质/贴图）：不是坏件，但也没有可播内容。
            result.not_exportable.append(key)
            return
        except EffectError as exc:
            result.failures.append(f"{key}: {exc}")
            return
        except Exception as exc:  # noqa: BLE001 - 解析期异常统一记进导出失败
            result.failures.append(f"{key}: 演出特效导出异常:{exc!r}")
            return
        stem = PurePosixPath(key).name.rsplit(".", 1)[0]
        result.files.append((key, "effect", stem + ".json", exported.document))
        for name, data in exported.images:
            result.files.append((key, "image", name, data))

    def convert(self, bundle_ref: BundleRef, out: Path) -> list[Any]:
        """显式标记 UnityPy 转换尚未接入 DOTABYSS 离线模块。"""
        del bundle_ref, out
        raise NotImplementedError("DOTABYSS convert 尚未接入 collector 的 Unity 导出器")

    def build_story(self, script_asset: Any) -> Any:
        """显式标记 GameModule 通用剧情协议尚未接入。"""
        del script_asset
        raise NotImplementedError("DOTABYSS build_story 尚未接入；请使用 build_derived")

    def native_ui(self) -> Any:
        """DOTABYSS 不声明游戏内原生 UI 规格。"""
        raise NotImplementedError("DOTABYSS 原生 UI 尚未实现")


def _normalized_asset_key(key: str) -> str:
    """把平台标记归一化，用于跨 Windows/WebGL 目录比对同一份素材。

    只处理以 ``Assets/`` 开头的资源地址；bundle 名带内容摘要，平台之间本来就会
    不同，不参与比对。

    Args:
        key: catalog 键。

    Returns:
        str: 平台名折叠为 ``pc`` 并转为小写的键。

    复杂度:
        时间/空间 O(键长度)。
    """
    return re.sub("webgl", "pc", key, flags=re.IGNORECASE).casefold()


def _supplement_view(
    catalog: Catalog,
    base_keys: set[str],
    *,
    base_bundle_names: set[str] | None = None,
) -> Catalog:
    """从公开目录里取出已安装目录没有的素材，及其依赖闭包。

    剧情脚本不是 Addressables 资源地址，只能从 bundle 名里的重复文件名
    还原。公开目录的新脚本包如果不在任何新增资源的依赖闭包里，单靠资源
    地址筛选会整包丢失；``base_bundle_names`` 给出本机已有的包时，这里
    额外保留所有本机没有的剧情脚本包，交给计划阶段合成脚本条目。

    Args:
        catalog: 公开 WebGL catalog。
        base_keys: 已安装目录里资源地址的归一化键集合。
        base_bundle_names: 已安装目录里 bundle 的内部 id 与末段包名；
            ``None`` 时不额外补剧情脚本包。

    Returns:
        Catalog: 只含新增素材的 catalog 视图；编号从 1 重新分配。

    复杂度:
        时间 O(新增素材的依赖闭包 + 剧情包数)，空间 O(同一闭包)。
    """
    selected: dict[str, list[int]] = {}
    for key, ids in catalog.key_locations.items():
        if key.lower().endswith(".bundle") or not key.startswith("Assets/"):
            continue
        if _normalized_asset_key(key) in base_keys:
            continue
        selected[key] = ids
    locations: dict[int, Location] = {}
    key_locations: dict[str, list[int]] = {}
    records: dict[str, BundleRecord] = {}
    mapped: dict[int, int] = {}

    def visit(old_id: int) -> int | None:
        """复制一个 location 及其依赖，返回新编号。"""
        if old_id in mapped:
            return mapped[old_id]
        source = catalog.locations.get(old_id)
        if source is None:
            return None
        new_id = len(mapped) + 1
        mapped[old_id] = new_id
        dependencies: list[int] = []
        for dependency in source.dependencies:
            copied = visit(dependency)
            if copied is not None:
                dependencies.append(copied)
        locations[new_id] = Location(
            id=new_id,
            address=source.address,
            internal_id=source.internal_id,
            provider=source.provider,
            resource_type=source.resource_type,
            dependencies=tuple(dependencies),
            internal_id_pointer=source.internal_id_pointer,
        )
        internal_id = source.internal_id or ""
        record = records.get(internal_id)
        if record is None and internal_id in catalog.bundle_records:
            record = catalog.bundle_records[internal_id]
            # RemoteLoadPath 的 internal ID 是完整 profile 路径，而取包与
            # plan 里的引用都用末段包名。两个键都要登记，否则合并后的
            # catalog 认得路径却按包名查不到记录。
            records[internal_id] = record
            records.setdefault(record.name, record)
        return new_id

    for key, ids in selected.items():
        copied = [visit(item) for item in ids]
        key_locations[key] = [item for item in copied if item is not None]
    if base_bundle_names is not None:
        for old_id, source in catalog.locations.items():
            internal_id = source.internal_id or ""
            record = catalog.bundle_records.get(internal_id)
            if record is None or _story_key_from_bundle_hint(record.asset_hint) is None:
                continue
            if internal_id in base_bundle_names or record.name in base_bundle_names:
                continue
            visit(old_id)
    return Catalog(
        version=catalog.version,
        locations=locations,
        key_locations=key_locations,
        bundle_records=records,
    )


def _merge_catalogs(base: Catalog, extra: Catalog) -> Catalog:
    """把补充 catalog 的编号平移后合并进基础 catalog。

    Args:
        base: 已安装目录。
        extra: 补充目录（新增素材视图）。

    Returns:
        Catalog: 合并后的目录；bundle 记录重名时保留基础目录。

    复杂度:
        时间/空间 O(两份目录规模)。
    """
    offset = (max(base.locations) + 1) if base.locations else 0
    locations = dict(base.locations)
    for old_id, location in extra.locations.items():
        locations[old_id + offset] = Location(
            id=old_id + offset,
            address=location.address,
            internal_id=location.internal_id,
            provider=location.provider,
            resource_type=location.resource_type,
            dependencies=tuple(item + offset for item in location.dependencies),
            internal_id_pointer=location.internal_id_pointer,
        )
    key_locations = {key: list(ids) for key, ids in base.key_locations.items()}
    for key, ids in extra.key_locations.items():
        key_locations.setdefault(key, []).extend(item + offset for item in ids)
    records = dict(base.bundle_records)
    for name, record in extra.bundle_records.items():
        records.setdefault(name, record)
    return Catalog(
        version=base.version,
        locations=locations,
        key_locations=key_locations,
        bundle_records=records,
        key_conflicts=set(base.key_conflicts) | set(extra.key_conflicts),
    )


def load_local_snapshot(
    *,
    catalog_dir: Path | None = None,
    bundle_cache_dir: Path | None = None,
    download_cache_dir: Path | None = None,
    catalog_path: Path | None = None,
    source_mode: str = SOURCE_MODE,
    cdn_base: str = "",
    export_cache_dir: Path | None = None,
    supplement_catalog_path: Path | None = None,
    supplement_cdn_base: str = "",
    asset_version: str | None = None,
    require_master_data: bool = True,
) -> tuple[dict[str, Any], DotabyssModule]:
    """读取 catalog 与主数据，并声明 bundle 的取源方式。

    catalog 与主数据来自游戏自身安装目录；``source_mode`` 只决定 bundle 从
    本机 Caches 还是官方 CDN 读取。官方模式下 ``bundle_cache_dir`` 仍作为快速
    路径：命中就直接用，未命中再下载。

    公开 WebGL 目录可以作为补充源：只取已安装目录里没有的资源地址，并为这些
    条目保留 WebGL 版本的 bundle 地址。这样新角色、新语音可以从公开 CDN 取到，
    已有素材仍走原来的 Windows 目录，不必整库换平台重下。

    主数据是可选输入：官方公开清单不含角色名与剧情元数据，更新任务在没有本机
    安装时用 ``require_master_data=False`` 继续跑，派生阶段退回上一代目录。

    Args:
        catalog_dir: Addressables catalog 目录。
        bundle_cache_dir: 游戏本机 Caches 根目录（可选加速）。
        download_cache_dir: DownloadCache 目录（主数据）。
        catalog_path: 显式 catalog 文件。
        source_mode: ``offline_snapshot`` 或 ``official_cdn``。
        cdn_base: 基础目录的 CDN 根；官方模式为空时使用默认地址。
        export_cache_dir: 采集器的下载缓存目录；导出窗口场景时用来读取依赖包。
        supplement_catalog_path: 公开目录 catalog；给出时作为新增素材来源。
        supplement_cdn_base: 公开目录的 bundle 根地址。
        asset_version: 覆盖下载清单的资源版本；补充目录存在时使用公开版本号。
        require_master_data: 缺少本机主数据时是否报错；更新路径传 ``False``。

    Returns:
        tuple: 下载清单与模块实例。
    """
    if source_mode not in SOURCE_MODES:
        raise ValueError(f"未知 DOTABYSS source_mode: {source_mode!r}")
    active_cdn = cdn_base or (OFFICIAL_CDN if source_mode == SOURCE_MODE_OFFICIAL else "")
    user_data_root = _default_user_data_root()
    catalog_root = Path(catalog_dir) if catalog_dir is not None else user_data_root / "com.unity.addressables"
    download_root = Path(download_cache_dir) if download_cache_dir is not None else user_data_root / "DownloadCache"
    bundle_root = Path(bundle_cache_dir) if bundle_cache_dir is not None else _environment_bundle_cache()
    selected_catalog = _select_catalog(catalog_root, catalog_path)
    raw_catalog = selected_catalog.read_bytes()
    catalog = parse_catalog(raw_catalog)
    master_data = load_master_data(download_root, required=require_master_data)
    current_version = asset_version or _asset_version(selected_catalog)
    catalog_hash = hashlib.sha256(raw_catalog).hexdigest()
    supplement: Catalog | None = None
    supplement_file = ""
    supplement_base = ""
    if supplement_catalog_path is not None:
        supplement_path = Path(supplement_catalog_path)
        raw_supplement = supplement_path.read_bytes()
        public_catalog = parse_catalog(raw_supplement)
        base_keys = {
            _normalized_asset_key(key)
            for key in catalog.key_locations
            if key.startswith("Assets/")
            and not key.lower().endswith(".bundle")
            and not SPINE_PREFAB_RE.fullmatch(key)
        }
        base_bundle_names = set(catalog.bundle_records) | {
            record.name for record in catalog.bundle_records.values()
        }
        supplement = _supplement_view(
            public_catalog,
            base_keys,
            base_bundle_names=(
                base_bundle_names
                if source_mode == SOURCE_MODE_OFFICIAL
                else None
            ),
        )
        supplement_file = supplement_path.name
        supplement_base = supplement_cdn_base.rstrip("/") + "/" if supplement_cdn_base else ""
        catalog_hash = hashlib.sha256(
            raw_catalog + b"\0" + raw_supplement
        ).hexdigest()
    base_module = DotabyssModule(
        catalog,
        bundle_cache_dir=bundle_root,
        export_cache_dir=export_cache_dir,
        master_data=master_data,
        source_asset_version=current_version,
        catalog_hash=catalog_hash,
        source_mode=source_mode,
        cdn_base=active_cdn,
    )
    # 官方更新以当前公开目录为准：本机主数据可能还没跟上新章节，不能拿它
    # 过滤公开目录里的脚本。有本机基线时只对补充目录放开，避免把旧基线里
    # 已下线的残留脚本重新收进清单。
    official = source_mode == SOURCE_MODE_OFFICIAL
    plan = base_module.plan_dependencies(
        catalog,
        include_unlisted_stories=official and supplement is None,
    )
    entries = [
        entry for entry in plan.entries
        if supplement is None or not SPINE_PREFAB_RE.fullmatch(entry.key)
    ]
    if supplement is not None:
        supplement_module = DotabyssModule(
            supplement,
            bundle_cache_dir=bundle_root,
            export_cache_dir=export_cache_dir,
            master_data=master_data,
            source_asset_version=current_version,
            catalog_hash=catalog_hash,
            source_mode=source_mode,
            cdn_base=supplement_base,
        )
        supplement_plan = supplement_module.plan_dependencies(
            supplement,
            include_unlisted_stories=official,
        )
        known = {entry.key for entry in entries}
        entries.extend(
            entry for entry in supplement_plan.entries if entry.key not in known
        )
    merged_catalog = _merge_catalogs(catalog, supplement) if supplement is not None else catalog
    module = DotabyssModule(
        merged_catalog,
        bundle_cache_dir=bundle_root,
        export_cache_dir=export_cache_dir,
        master_data=master_data,
        source_asset_version=current_version,
        catalog_hash=catalog_hash,
        source_mode=source_mode,
        cdn_base=active_cdn,
    )
    planned_catalog_keys = {entry.key for entry in entries if entry.key in merged_catalog.key_locations}
    serialized_entries: list[dict[str, Any]] = []
    unresolved: set[str] = set()
    for entry in entries:
        unresolved.update(entry.closure_issues)
        serialized_entries.append({
            "key": entry.key,
            "kind": entry.kind,
            "section": entry.section,
            "group": entry.group,
            "role": entry.role,
            "tags": list(entry.tags),
            "bundle_refs": [
                {"name": ref.name, "url": ref.url, "bytes": ref.bytes, "sha256": ref.sha256}
                for ref in entry.bundle_refs
            ],
            "depends_on": list(entry.depends_on),
            "closure_issues": list(entry.closure_issues),
        })
    manifest = {
        "schema": SCHEMA,
        "game": GAME,
        "rules_version": MANIFEST_RULES_VERSION,
        "source_asset_version": current_version,
        "catalog_hash": catalog_hash,
        "source_mode": source_mode,
        "catalog_file": selected_catalog.name,
        "source_cdn": active_cdn,
        "supplement_catalog_file": supplement_file,
        "supplement_cdn": supplement_base,
        "entries": serialized_entries,
        "skipped_keys": len(set(merged_catalog.key_locations) - planned_catalog_keys),
        "unresolved_closures": sorted(unresolved),
    }
    return manifest, module


def _default_user_data_root() -> Path:
    """返回 DOTABYSS LocalLow 用户数据根目录。"""
    return Path.home() / "AppData" / "LocalLow" / "EXNOA LLC_" / "ドットアビスX"


def _environment_bundle_cache() -> Path:
    """读取显式缓存目录，或从 DOTABYSS_GAME_DIR 推导本机缓存路径。"""
    value = os.environ.get("DOTABYSS_BUNDLE_CACHE_DIR", "").strip()
    if value:
        return Path(value).expanduser()
    game_dir = Path(os.environ.get("DOTABYSS_GAME_DIR", r"E:\dmm\dotabyss_x_cl"))
    return game_dir / "ドットアビスX_Data" / "Caches"


def _client_resources(
    export_cache_dir: Path | None = None, *, allow_network: bool = False
) -> tuple[bytes, ...]:
    """读取 WebGL 客户端的 ``data.unity3d``，用于导出设置面板。

    设置面板（``Popup_Option``）只存在于客户端构建里，Addressables 包中没有。
    PC 客户端的 ``resources.assets`` 能读出同名根节点，但节点下没有图片与文字，
    所以来源固定为 WebGL 的 ``WebGL.data.br``：brotli 解压后是 ``UnityWebData1.0``
    容器，取其中 ``data.unity3d``，缓存到导出缓存目录。

    离线模式只读缓存；缓存没有、或没有安装 ``brotli`` 时返回空元组，剧情界面
    导出会少设置面板并在 ``missing`` 里记名，不影响对话框与菜单。

    Args:
        export_cache_dir: 导出缓存目录；``None`` 表示不落盘。
        allow_network: 允许下载（官方来源模式）。

    Returns:
        tuple[bytes, ...]: 0 或 1 个资源文件字节。

    复杂度:
        时间 O(下载 + 解压 + 容器字节)，空间 O(解压后容器)。
    """
    cache = Path(export_cache_dir) / "client" / "data.unity3d" if export_cache_dir else None
    if cache is not None and cache.is_file():
        try:
            if cache.stat().st_size <= CLIENT_DATA_MAX_BYTES:
                return (cache.read_bytes(),)
        except OSError:
            return ()
    if not allow_network:
        return ()
    try:
        import brotli
    except ImportError:
        return ()
    try:
        import urllib.request

        from collector.fetch import tls13_opener

        with tls13_opener().open(CLIENT_DATA_URL, timeout=120) as response:
            payload = response.read(CLIENT_DATA_MAX_BYTES + 1)
        if not payload or len(payload) > CLIENT_DATA_MAX_BYTES:
            return ()
        raw = payload if payload.startswith(UNITY_WEB_DATA_MAGIC) else brotli.decompress(payload)
        if len(raw) > CLIENT_DATA_UNPACKED_MAX_BYTES:
            return ()
        data = _unity_web_data(raw)
    except Exception:  # noqa: BLE001 - 取不到就退回「没有设置面板」，不阻断导出
        return ()
    if not data or len(data) > CLIENT_DATA_MAX_BYTES:
        return ()
    if cache is not None:
        try:
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_bytes(data)
        except OSError:
            pass
    return (data,)


def _unity_web_data(raw: bytes) -> bytes:
    """从 ``UnityWebData1.0`` 容器里取出 ``data.unity3d``。

    Args:
        raw: 解压后的容器字节。

    Returns:
        bytes: ``data.unity3d`` 的内容；没有该文件或目录越界时返回空字节。

    复杂度:
        时间 O(目录表 + 目标文件)，空间 O(目标文件)。
    """
    if len(raw) < 20 or not raw.startswith(UNITY_WEB_DATA_MAGIC):
        return b""
    header = struct.unpack_from("<I", raw, 16)[0]
    if header < 20 or header > len(raw):
        return b""
    at = 20
    while at < header:
        if at + 12 > header:
            return b""
        offset, length, size = struct.unpack_from("<III", raw, at)
        at += 12
        if not size or size > 4096 or at + size > header:
            return b""
        name = raw[at:at + size].decode("utf-8", "replace")
        at += size
        if name == "data.unity3d" and offset >= header and offset + length <= len(raw):
            return raw[offset:offset + length]
    return b""


def _select_catalog(catalog_dir: Path, explicit: Path | None) -> Path:
    """选择显式 catalog 或目录中修改时间最新的 .bin 文件。"""
    if explicit is not None:
        path = Path(explicit)
        if not path.is_file():
            raise FileNotFoundError(f"指定的 DOTABYSS catalog 不存在: {path}")
        return path
    candidates = sorted(
        Path(catalog_dir).glob("*.bin"),
        key=lambda item: (-item.stat().st_mtime_ns, item.name),
    )
    if not candidates:
        raise FileNotFoundError(f"DOTABYSS catalog 目录没有 .bin 文件: {catalog_dir}")
    return candidates[0]


def resolve_catalog_file(
    name: str,
    *,
    catalog_dir: Path | None = None,
    cache_dir: Path | None = None,
    extra_dirs: tuple[Path, ...] = (),
) -> Path:
    """按下载清单的 ``catalog_file`` 定位实际 catalog 文件。

    清单可能来自本机游戏目录，也可能来自 ``<cache>/catalog/`` 下的官方下载。
    查找顺序与本机优先的候选选择一致：先本机 Addressables 目录，再缓存里的
    ``catalog/`` 子目录与调用方追加的目录。找不到时一次列出所有检查过的路径，
    避免调用方猜测。

    Args:
        name: 清单里的 ``catalog_file``，只允许文件名。
        catalog_dir: 本机 Addressables 目录；``None`` 用默认目录。
        cache_dir: 清单缓存根；其下 ``catalog/`` 是官方清单的落点。
        extra_dirs: 额外的候选目录（如默认清单缓存根）。

    Returns:
        Path: 已存在的 catalog 文件。

    Raises:
        ValueError: 文件名带目录部分或为空。
        FileNotFoundError: 所有候选位置都没有该文件。

    复杂度:
        时间 O(候选目录数)，空间 O(1)。
    """
    if not name or Path(name).name != name:
        raise ValueError(f"DOTABYSS catalog 文件名无效: {name!r}")
    roots: list[Path] = [
        Path(catalog_dir) if catalog_dir is not None
        else _default_user_data_root() / "com.unity.addressables"
    ]
    if cache_dir is not None:
        roots.extend([Path(cache_dir) / "catalog", Path(cache_dir)])
    roots.extend(Path(item) for item in extra_dirs)
    tried: list[str] = []
    seen: set[Path] = set()
    for root in roots:
        candidate = root / name
        if candidate in seen:
            continue
        seen.add(candidate)
        tried.append(str(candidate))
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(
        f"DOTABYSS catalog {name!r} 不存在;已检查: " + "; ".join(tried)
    )


def local_catalog_available(catalog_dir: Path | None = None) -> bool:
    """判断本机 Addressables 目录里是否有可用 catalog。

    Args:
        catalog_dir: catalog 目录；``None`` 用默认用户数据目录。

    Returns:
        bool: 至少存在一个 ``.bin`` catalog 时为 True。

    复杂度:
        时间 O(目录项数)，空间 O(1)。
    """
    root = (
        Path(catalog_dir)
        if catalog_dir is not None
        else _default_user_data_root() / "com.unity.addressables"
    )
    try:
        _select_catalog(root, None)
    except FileNotFoundError:
        return False
    return True


def _asset_version(catalog_path: Path) -> str:
    """从 catalog 文件名提取版本号，无法提取时使用文件名 stem。"""
    stem = catalog_path.stem
    if stem.startswith("catalog_"):
        stem = stem[len("catalog_"):]
    return stem or str(catalog_path.stat().st_mtime_ns)


def _key_group_and_hint(key: str) -> tuple[str, str]:
    """从 Addressables bundle 名分离组名和资源提示路径。"""
    if BUNDLE_GROUP_MARKER not in key or not key.endswith(".bundle"):
        return "", key
    group, suffix = key.split(BUNDLE_GROUP_MARKER, 1)
    hint = suffix.rsplit("_", 1)[0] if "_" in suffix else suffix
    return group, hint


def _role_for_key(key: str, kind: str) -> str:
    """由确认的资源后缀选择 collector 可识别的文件角色。"""
    lowered = key.lower().split("_", 1)[0] if key.startswith("offline://") else key.lower()
    if STORY_KEY_RE.fullmatch(key):
        return "text"
    extension = PurePosixPath(lowered).suffix
    if extension in {".png", ".jpg", ".jpeg", ".webp", ".tga"}:
        return "texture"
    if extension in {".txt", ".json", ".csv", ".bytes"}:
        return "text"
    if extension in {".wav", ".ogg", ".mp3", ".m4a", ".acb"}:
        return "audio"
    if extension == ".skel":
        return "skel"
    if extension == ".atlas":
        return "atlas"
    if extension == ".prefab" and kind in {"charastand", "emo", "cutin"}:
        return "texture"
    return "other"


def _asset_group(key: str) -> str:
    """从资源键生成稳定的单条资源组名。"""
    name = PurePosixPath(key).name
    return name.rsplit(".", 1)[0] or key


def _story_key_from_bundle_hint(asset_hint: str) -> str | None:
    """从剧情 TextAsset 的重复文件名尾段还原已知格式的剧情键。"""
    filename = PurePosixPath(asset_hint).name
    if not filename.endswith(".txt"):
        return None
    components = filename[:-len(".txt")].split("_")
    if len(components) < 4:
        return None
    prefix, identifier, repeated_prefix, repeated_identifier = components[-4:]
    if prefix.casefold() != repeated_prefix.casefold() or identifier != repeated_identifier:
        return None
    story_key = f"{prefix}_{identifier}".lower()
    return story_key if STORY_KEY_RE.fullmatch(story_key) else None


def _safe_bundle_name(name: str) -> bool:
    """拒绝可穿越目录的 bundle 名。"""
    return (
        bool(BUNDLE_NAME_RE.fullmatch(name))
        and "/" not in name
        and "\\" not in name
        and name not in {".", ".."}
    )


def _bundle_closure(
    catalog: Catalog, roots: list[int], cdn_base: str = ""
) -> tuple[list[BundleRef], list[str]]:
    """按先根后依赖顺序求 bundle 闭包，并收集缺失、环和危险名。

    Args:
        catalog: 已解析 catalog。
        roots: 起始 location id。
        cdn_base: 官方 CDN 根；为空时使用仅供本机缓存识别的离线地址。

    Returns:
        tuple: ``(refs, issues)``，引用按先根后依赖顺序排列。
    """
    refs: list[BundleRef] = []
    visited: set[int] = set()
    active: set[int] = set()
    issues: set[str] = set()
    emitted_names: set[str] = set()

    def visit(location_id: int) -> None:
        """递归访问一个依赖位置，活动栈用于识别环。"""
        if location_id == 0xFFFFFFFF:
            issues.add("missing:catalog-dependency")
            return
        if location_id in active:
            current = catalog.locations.get(location_id)
            name = current.internal_id if current and current.internal_id else str(location_id)
            issues.add(f"cycle:{name}")
            return
        if location_id in visited:
            return
        visited.add(location_id)
        location = catalog.locations.get(location_id)
        if location is None:
            issues.add(f"unresolved:{location_id}")
            return
        record = catalog.bundle_records.get(location.internal_id or "")
        if record is None:
            resource = _awb_resource_name(location.internal_id or "")
            if resource is not None:
                # CRI 的 BGM 流不是 Unity 包，而是 Addressables 直接下发的 AWB；
                # 它挂在 ACB 的依赖里，随该条目一起下载，不单独成条目。
                if resource not in emitted_names:
                    refs.append(BundleRef(
                        name=resource,
                        url=(cdn_base + resource) if cdn_base else f"offline-awb://{resource}",
                        bytes=0,
                        sha256="",
                    ))
                    emitted_names.add(resource)
                return
            if _is_unity_builtin(location.internal_id or ""):
                # Unity 内置包（内置资源、MonoScript）随播放器分发，不在游戏 CDN 里，
                # 下载计划与导出都用不到它们，不能记成缺失依赖。
                return
            if location.dependencies:
                active.add(location_id)
                for dependency in location.dependencies:
                    visit(dependency)
                active.remove(location_id)
            else:
                issues.add(f"unresolved:{location.internal_id or location_id}")
            return
        if not _safe_bundle_name(record.name):
            issues.add(f"unsafe:{record.name}")
            return
        if record.name not in emitted_names:
            refs.append(BundleRef(
                name=record.name,
                url=(cdn_base + record.name) if cdn_base else f"offline-cache://{record.cdn_id}/{record.md5_hex}",
                bytes=0,
                sha256="",
            ))
            emitted_names.add(record.name)
        active.add(location_id)
        for dependency in location.dependencies:
            visit(dependency)
        active.remove(location_id)

    for root in roots:
        visit(root)
    if not roots:
        issues.add("missing:bundle-dependency")
    return refs, sorted(issues)


def _awb_resource_name(internal_id: str) -> str | None:
    """把 AWB 的 Addressables internal id 还原成远端相对路径。

    BGM 的 AWB 以 ``{RemoteLoadPath}/<group>_.../bgm0024.awb_<hash>`` 的形式登记，
    WebGL 目录会在末尾多带 ``.bundle``，但下载地址仍指向原始 AWB 流。下载地址
    就是 CDN 根拼上这段路径。不是 AWB、或路径不安全时返回 ``None``，交给调用方
    继续按普通依赖处理。

    Args:
        internal_id: catalog 里的 location internal id。

    Returns:
        str | None: 去掉 ``RemoteLoadPath`` 前缀的相对路径；不是 AWB 时为 ``None``。

    复杂度:
        时间 O(路径长度)，空间 O(路径长度)。
    """
    if not internal_id or not AWB_RESOURCE_RE.search(internal_id):
        return None
    name = internal_id
    for separator in (REMOTE_LOAD_PATH_PREFIX + "/", REMOTE_LOAD_PATH_PREFIX + "\\"):
        if name.startswith(separator):
            name = name[len(separator):]
            break
    else:
        return None
    name = name.replace("\\", "/").strip("/")
    if not name or ".." in name.split("/"):
        return None
    return name


def _awb_leaf(name: str) -> str | None:
    """返回 AWB 远端路径的末段文件名；不是 AWB 时为 ``None``。"""
    if not name or not AWB_RESOURCE_RE.search(name):
        return None
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1]
    return leaf or None


def _is_unity_builtin(internal_id: str) -> bool:
    """判断依赖名是否指向 Unity 内置包。

    Args:
        internal_id: catalog 里的 location internal id 或 bundle 名。

    Returns:
        bool: 内置资源（``unitybuiltinassets``）或 MonoScript 包返回 ``True``。
    """
    lowered = internal_id.casefold()
    return "_unitybuiltinassets_" in lowered or "_monoscripts_" in lowered


class _BundleCacheIndex:
    """``Caches`` 目录的进程内索引，避免每个 bundle 都全量扫描。

    游戏更新会轮换 catalog 记录的缓存目录名，旧 catalog 的 ``cdn_id`` 可能已经
    不存在，但同一个 bundle 仍按内容哈希保存在另一个一级目录下。原先每次未命中
    都遍历全部一级缓存目录，本机约 2.4 万个目录、单次约 4 秒，按包数相乘会把
    整次更新拖成数小时。这里按需建一次 ``md5 目录名 -> 一级目录名`` 的索引，
    之后查表 O(1)；根目录变化或负缓存过期时才重建。

    索引只在内存里，进程结束即丢弃，不往游戏目录写任何文件。

    Complexity:
        建索引时间 O(#一级缓存目录 + #二级缓存目录)；命中查询 O(1)。
    """

    #: 根目录 mtime 未变时，未命中的 md5 最多缓存这么久后允许重建。
    RESCAN_INTERVAL_SECONDS = 300.0

    def __init__(self, cache_root: Path) -> None:
        self._root = Path(cache_root)
        self._lock = threading.Lock()
        self._folders: dict[str, str] | None = None
        self._signature: tuple[int, int] | None = None
        self._built_at = 0.0
        self._missing: set[str] = set()

    def find(self, record: BundleRecord) -> Path | None:
        """返回 bundle 的 ``__data`` 路径；缓存里没有时返回 ``None``。"""
        direct = self._root / record.cdn_id / record.md5_hex / "__data"
        if direct.is_file():
            return direct
        with self._lock:
            folder = self._folders_for_lookup().get(record.md5_hex)
            if folder is None:
                self._missing.add(record.md5_hex)
                return None
            candidate = self._root / folder / record.md5_hex / "__data"
            if candidate.is_file():
                self._missing.discard(record.md5_hex)
                return candidate
            self._missing.add(record.md5_hex)
            return None

    def _folders_for_lookup(self) -> dict[str, str]:
        """按需返回索引；调用方必须持有锁。"""
        signature = self._root_signature()
        stale = (
            self._folders is None
            or signature != self._signature
            or (
                bool(self._missing)
                and time.monotonic() - self._built_at >= self.RESCAN_INTERVAL_SECONDS
            )
        )
        if stale:
            self._rebuild(signature)
        assert self._folders is not None
        return self._folders

    def _root_signature(self) -> tuple[int, int] | None:
        """根目录的廉价指纹；不可读时返回 ``None``。"""
        try:
            stat = self._root.stat()
        except OSError:
            return None
        return (stat.st_mtime_ns, stat.st_size)

    def _rebuild(self, signature: tuple[int, int] | None) -> None:
        """用 ``os.scandir`` 重建索引；调用方必须持有锁。"""
        folders: dict[str, str] = {}
        try:
            with os.scandir(self._root) as children:
                for child in children:
                    if not child.is_dir():
                        continue
                    try:
                        with os.scandir(child.path) as sub_children:
                            for grandchild in sub_children:
                                if grandchild.is_dir():
                                    folders.setdefault(grandchild.name, child.name)
                    except OSError:
                        continue
        except OSError:
            folders = {}
        self._folders = folders
        self._signature = signature
        self._built_at = time.monotonic()
        self._missing.clear()


def _validate_unityfs(raw: bytes, name: str) -> None:
    """校验 UnityFS header、版本字符串和声明文件长度。"""
    if not raw.startswith(UNITYFS_MAGIC) or len(raw) < len(UNITYFS_MAGIC) + 4:
        raise RuntimeError(f"DOTABYSS bundle 不是 UnityFS: {name}")
    format_version = struct.unpack_from(">I", raw, len(UNITYFS_MAGIC))[0]
    if format_version < 1:
        raise RuntimeError(f"DOTABYSS UnityFS 版本无效: {name}")
    cursor = len(UNITYFS_MAGIC) + 4
    for _ in range(2):
        end = raw.find(b"\x00", cursor, min(len(raw), cursor + UNITYFS_MAX_HEADER_STRING + 1))
        if end < 0:
            raise RuntimeError(f"DOTABYSS UnityFS header 字符串损坏: {name}")
        cursor = end + 1
    if cursor + 8 > len(raw):
        raise RuntimeError(f"DOTABYSS UnityFS header 截断: {name}")
    declared_size = struct.unpack_from(">Q", raw, cursor)[0]
    if declared_size != len(raw):
        raise RuntimeError(f"DOTABYSS UnityFS 声明长度不匹配: {name}")


def _generation_identity(index: Any, source_mode: str = SOURCE_MODE) -> dict[str, Any]:
    """验证派生目录所需的 generation 与 source 坐标。"""
    game = str(_value(index, "game", ""))
    generation = str(_value(index, "generation", ""))
    schema = _value(index, "schema", None)
    source_value = _value(index, "source", None)
    source = source_value.to_dict() if callable(getattr(source_value, "to_dict", None)) else source_value
    if game != GAME or not generation or schema != SCHEMA or not isinstance(source, Mapping):
        raise ValueError("DOTABYSS 派生数据缺少有效 generation 身份")
    asset_version = source.get("asset_version")
    catalog_hash = source.get("catalog_hash")
    if not isinstance(asset_version, str) or not asset_version:
        raise ValueError("DOTABYSS 派生数据缺少 source.asset_version")
    if not isinstance(catalog_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", catalog_hash):
        raise ValueError("DOTABYSS 派生数据 source.catalog_hash 无效")
    return {
        "schema": schema,
        "game": game,
        "generation": generation,
        "source": {"asset_version": asset_version, "catalog_hash": catalog_hash},
        "source_mode": source_mode,
    }


def _document_source_is_stale(
    document: Any, current_source: Mapping[str, Any]
) -> bool:
    """仅在文档含完整且不同的源身份时确认其来自旧代际。"""
    if not isinstance(document, Mapping):
        return False
    old_source = document.get("source")
    if not isinstance(old_source, Mapping):
        return False
    fields = ("asset_version", "catalog_hash")
    if not all(
        isinstance(old_source.get(field), str)
        and old_source.get(field)
        and isinstance(current_source.get(field), str)
        and current_source.get(field)
        for field in fields
    ):
        return False
    return any(old_source.get(field) != current_source.get(field) for field in fields)


def _value(value: Any, key: str, default: Any = None) -> Any:
    """从映射或 dataclass 读取字段。"""
    if isinstance(value, Mapping):
        return value.get(key, default)
    return getattr(value, key, default)


def _json_bytes(value: Any) -> bytes:
    """将派生对象编码为 UTF-8 JSON。"""
    return compact_json_bytes(value)


def _script_story_keys(entries: list[Any]) -> set[str]:
    """从代际索引里收集已导出的剧情脚本 key（按文件角色判定）。"""
    keys: set[str] = set()
    for entry in entries:
        key = str(_value(entry, "key", "") or "")
        if not STORY_KEY_RE.fullmatch(key):
            continue
        if any(_value(item, "role", "") == "text" for item in _entry_files(entry)):
            keys.add(key)
    return keys


_SCRIPT_OWNER_RE = re.compile(r"^(?:hmr|hmn|men)_([1-9][0-9]{8})[0-9]{2}$")
_SCRIPT_TITLE_PLACEHOLDER = "タイトル"


class _OfficialMasterData:
    """没有本机 DownloadCache 时的只读主数据视图。

    剧情元数据来自当前代际已导出的官方剧情脚本：``title`` 指令提供标题，
    ``charaload`` 提供角色显示名；角色壳来自官方 catalog 的 ``UnitResourceAsset``
    与 ``CharaIcon`` 地址。接口与
    :class:`~games.dotabyss.masterdata.MasterData` 一致，供派生流程直接复用。

    Args:
        stories: 从官方脚本提取的剧情元数据。
        art_assets: ``(九位立绘 id, G/X)`` 到资源键列表的映射。
    """

    def __init__(
        self, stories: Sequence[StoryMeta], art_assets: Mapping[tuple[str, str], Any]
    ) -> None:
        self._stories = list(stories)
        self._by_key = {story.key: story for story in self._stories}
        self._arts = sorted({art for art, _variant in art_assets})
        self._art_assets = art_assets

    def character_ids(self) -> list[int]:
        """返回官方 catalog 里有立绘或图标的角色 id（取九位 art id 的整数）。"""
        return [int(art) for art in self._arts]

    def character_name(self, character_id: int | None) -> str:
        """官方脚本不提供完整角色表，空名交给剧情 ``charaload`` 回填。"""
        return ""

    def art_for_character(self, character_id: int | None) -> str:
        """把角色 id 还原成九位 art id。"""
        if character_id is None:
            return ""
        return f"{int(character_id):09d}"

    def skins_for(self, character_id: int | None) -> tuple[CharacterSkin, ...]:
        """按官方 catalog 的 G/X 变体给角色造一套基础衣装。"""
        art = self.art_for_character(character_id)
        variants = {
            variant: art + variant
            for variant in ("G", "X")
            if (art, variant) in self._art_assets
        }
        if not variants:
            return ()
        return (
            CharacterSkin(
                skin_id=None,
                art_id=art,
                label=f"角色 {art}",
                description="",
                line="",
                order=1,
                variants=variants,
            ),
        )

    def stories(self) -> list[StoryMeta]:
        """返回从官方脚本提取的剧情元数据副本。"""
        return list(self._stories)

    def story_for_key(self, key: str) -> StoryMeta | None:
        """按精确 key 或续篇 key 返回剧情元数据。"""
        exact = self._by_key.get(key)
        if exact is not None:
            return exact
        return self._by_key.get(continuation_parent(key))


class _ScriptSupplementedMasterData:
    """主数据落后时，用已导出的官方脚本补齐剧情元数据。

    本机 DownloadCache 的主数据只在客户端更新后刷新，公开目录往往先出现
    新章节。角色与衣装接口仍由主数据提供；``stories`` 与 ``story_for_key``
    额外覆盖主数据没登记、但当前代际已经导出脚本的剧情，让派生阶段能给
    这些章节生成标题、系列与角色归属。
    """

    def __init__(
        self, primary: MasterData, fallback: _OfficialMasterData
    ) -> None:
        self._primary = primary
        self._fallback = fallback
        self._extra = [
            story
            for story in fallback.stories()
            if primary.story_for_key(story.key) is None
        ]

    @property
    def supplemented(self) -> bool:
        """是否真的补进了主数据没有的剧情。"""
        return bool(self._extra)

    def stories(self) -> list[StoryMeta]:
        """返回主数据剧情与脚本补录剧情的并集。"""
        return [*self._primary.stories(), *self._extra]

    def story_for_key(self, key: str) -> StoryMeta | None:
        """先查主数据，再回退到脚本提取的元数据。"""
        return self._primary.story_for_key(key) or self._fallback.story_for_key(key)

    def character_ids(self) -> list[int]:
        """角色列表仍以主数据为准，新增 art id 由官方目录补进 roster。"""
        return self._primary.character_ids()

    def character_name(self, character_id: int | None) -> str:
        """角色名沿用主数据。"""
        return self._primary.character_name(character_id)

    def art_for_character(self, character_id: int | None) -> str:
        """立绘 id 沿用主数据映射。"""
        return self._primary.art_for_character(character_id)

    def skins_for(self, character_id: int | None) -> tuple[CharacterSkin, ...]:
        """衣装沿用主数据。"""
        return self._primary.skins_for(character_id)


def _official_script_stories(entries: list[Any], root: Path) -> list[StoryMeta]:
    """从当前代际的官方剧情脚本生成目录元数据。

    标题取脚本里的 ``title`` 指令；占位标题（``タイトル`` 开头）与缺失标题
    回退到角色名或剧情 key。角色剧情（``hmr``/``hmn``/``men``）的 key 前九位
    是角色 art id，脚本里与之匹配的 ``charaload`` 行提供角色名与 G/X 立绘。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。

    Returns:
        list[StoryMeta]: 按章节 key 排序的元数据；没有脚本时为空。

    复杂度:
        时间 O(脚本行数)，空间 O(章节数)。
    """
    by_key = {
        str(_value(entry, "key", "")): entry
        for entry in entries
        if _value(entry, "key", "")
    }
    stories: list[StoryMeta] = []
    for unit_key, sources in _story_units(sorted(_script_story_keys(entries))):
        title = ""
        owner_art = ""
        owner_name = ""
        owner_art_key = ""
        matched = _SCRIPT_OWNER_RE.fullmatch(unit_key)
        if matched is not None:
            owner_art = matched.group(1)
        for source in sources:
            entry = by_key.get(source)
            if entry is None:
                continue
            text, _issue = _read_story_script(entry, root)
            if not text:
                continue
            if not title:
                title = _script_story_title(text)
            if owner_art and not owner_name:
                owner_art_key, owner_name = _script_owner_identity(text, owner_art)
        if not title:
            title = f"{owner_name}的剧情" if owner_name else f"剧情 {unit_key}"
        stories.append(
            StoryMeta(
                key=unit_key,
                title=title,
                series=SERIES_BY_PREFIX.get(unit_key.split("_", 1)[0], "main"),
                character_id=int(owner_art) if owner_art and owner_name else None,
                character_name=owner_name,
                art_id=owner_art_key or owner_art,
            )
        )
    return stories


def _script_story_title(text: str) -> str:
    """取脚本里第一条非占位的 ``title`` 指令。"""
    for raw_line in text.splitlines():
        parts = raw_line.strip().lstrip("\ufeff").split(",", 1)
        if len(parts) < 2 or parts[0].strip().lower() != "title":
            continue
        title = parts[1].strip()
        if title and not title.startswith(_SCRIPT_TITLE_PLACEHOLDER):
            return title
    return ""


def _script_owner_identity(text: str, owner_art: str) -> tuple[str, str]:
    """从 ``charaload`` 里找与剧情归属 art id 匹配的角色名与立绘 id。"""
    for raw_line in text.splitlines():
        parts = raw_line.strip().lstrip("\ufeff").split(",")
        if len(parts) < 4 or parts[0].strip().lower() != "charaload":
            continue
        art_id = parts[2].strip()
        name = parts[3].strip()
        if not name or "<" in name or ">" in name:
            continue
        if _art_digits(art_id) == owner_art:
            return art_id, name
    return "", ""


def _story_part(key: str, parent: str) -> int:
    """算出章节在组内的序号：主表 key 为 1，续篇取末位数字。"""
    if key == parent:
        return 1
    digit = key.rsplit("_", 1)[-1][-1:]
    return int(digit) if digit.isdigit() and digit != "0" else 1


def _story_units(keys: Sequence[str]) -> list[tuple[str, tuple[str, ...]]]:
    """把剧情键归成「一章一份程序」。

    酒馆剧情在原版里拆成三段脚本（``hmr_…1`` 开场、``…2`` R18 本体、``…3``
    收尾），三段连着播才是一章。这里把同一组的三段并成一个单元，键取中段，
    与原版保持一致（角色归属与外部链接都指向中段）。其余前缀的续篇脚本
    各自成章，保留「第几话」的序号。

    Args:
        keys: 主数据与代际脚本的剧情键并集。

    Returns:
        list: ``(章节键, 组成脚本键)``，按章节键排序。

    复杂度:
        时间 O(键数)，空间 O(键数)。
    """
    segments: dict[str, list[str]] = {}
    units: list[tuple[str, tuple[str, ...]]] = []
    for key in keys:
        matched = STORY_SEGMENT_RE.fullmatch(key)
        if matched is None:
            units.append((key, (key,)))
        else:
            segments.setdefault(matched.group(1), []).append(key)
    for members in segments.values():
        members.sort()
        if len(members) < 2:
            units.extend((key, (key,)) for key in members)
            continue
        middle = next((key for key in members if key.endswith("2")), members[0])
        units.append((middle, tuple(members)))
    return sorted(units)


def _delete_story_group(key: str) -> str | None:
    """返回酒馆单集的三段分组键；其它剧情不做归组。"""
    matched = STORY_SEGMENT_RE.fullmatch(key)
    return matched.group(1) if matched is not None else None


def _same_delete_story(left: str, right: str) -> bool:
    """判断两个脚本键是否属于同一个可删除剧情单元。"""
    if left == right:
        return True
    left_group = _delete_story_group(left)
    return left_group is not None and left_group == _delete_story_group(right)


def _validate_delete_selection(character_ids: Any, story_keys: Any) -> None:
    """验证删除输入的列表形状、元素类型与剧情键格式。"""
    if not isinstance(character_ids, list) or not isinstance(story_keys, list):
        raise ValueError("角色与剧情删除选择必须是字符串列表")
    if not character_ids and not story_keys:
        raise ValueError("至少需要选择一个角色或剧情键")
    for identifier in character_ids:
        if not isinstance(identifier, str) or not identifier:
            raise ValueError(f"角色 ID 必须是非空字符串: {identifier!r}")
    for key in story_keys:
        if not isinstance(key, str) or STORY_KEY_RE.fullmatch(key) is None:
            raise ValueError(f"剧情键格式无效: {key!r}")


def _merge_delete_rows(base: Any, patch: Any, key_field: str) -> list[dict[str, Any]]:
    """按目录主键合并 overlay 补丁，补丁行覆盖基础目录行。"""
    merged: dict[str, dict[str, Any]] = {}
    for rows in (base, patch):
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, Mapping):
                continue
            key = row.get(key_field)
            if key is not None and str(key):
                merged[str(key)] = dict(row)
    return list(merged.values())


def _nested_string_values(value: Any) -> list[str]:
    """遍历 JSON 结构中的字符串值，不遍历对象键。"""
    found: list[str] = []
    stack = [value]
    while stack:
        current = stack.pop()
        if isinstance(current, Mapping):
            stack.extend(current.values())
        elif isinstance(current, (list, tuple)):
            stack.extend(current)
        elif isinstance(current, str):
            found.append(current)
    return found


def _filter_delete_catalog(
    catalog: dict[str, Any],
    plan: Mapping[str, list[str]],
    *,
    drop_rows: bool = True,
) -> None:
    """按删除计划过滤动态模型引用；``drop_rows`` 时同时过滤角色、剧情目录行。

    主目录在删除后保留角色与剧情行，页面仍能显示名字、头像与下载入口；
    增量 overlay 只是官方目录的补丁，仍按删除计划整行移除。
    """
    characters = set(plan.get("character_ids", []))
    arts = set(plan.get("art_ids", []))
    stories = set(plan.get("story_keys", []))
    keys = set(plan.get("keys", []))
    catalog_rows = [
        row for row in catalog.get("roster", []) if isinstance(row, Mapping)
    ] if isinstance(catalog.get("roster"), list) else []
    family_bases = {
        str(row.get("id"))
        for row in catalog_rows
        if isinstance(row.get("id"), str)
        and re.fullmatch(r"[0-9]{9}", row["id"])
        and row["id"].endswith("000")
    }
    if not drop_rows and stories:
        rows = catalog.get("stories")
        if isinstance(rows, list):
            kept: list[Any] = []
            for row in rows:
                key = row.get("key") if isinstance(row, Mapping) else None
                if isinstance(key, str) and any(
                    _same_delete_story(key, selected) for selected in stories
                ):
                    updated = dict(row)
                    updated["playable"] = False
                    blockers = updated.get("blockers")
                    blockers = list(blockers) if isinstance(blockers, list) else []
                    if "已删除，可重新下载" not in blockers:
                        blockers.append("已删除，可重新下载")
                    updated["blockers"] = blockers
                    kept.append(updated)
                else:
                    kept.append(row)
            catalog["stories"] = kept
    for field in ("stories", "characters", "roster") if drop_rows else ():
        rows = catalog.get(field)
        if not isinstance(rows, list):
            continue
        kept = []
        for row in rows:
            if not isinstance(row, Mapping):
                kept.append(row)
                continue
            identifier = row.get("key") if field == "stories" else row.get("id")
            if field == "stories":
                owner = str(row.get("character_id") or "")
                owner_art = _art_digits(owner)
                script_art = _story_owner_art(str(identifier or ""))
                if (
                    isinstance(identifier, str)
                    and any(_same_delete_story(identifier, selected) for selected in stories)
                ) or owner in characters or any(
                    _same_art_family(owner_art, art, family_bases)
                    or _same_art_family(script_art, art, family_bases)
                    for art in arts
                ):
                    continue
            else:
                if identifier is not None and str(identifier) in characters:
                    continue
                if (
                    field == "characters"
                    and isinstance(row.get("portrait_key"), str)
                    and row["portrait_key"] in keys
                ):
                    continue
                row_arts = _delete_row_art_ids(row)
                row_art = _art_digits(str(identifier or ""))
                if any(
                    _same_art_family(row_value, art, family_bases)
                    for row_value in (row_arts or {row_art})
                    for art in arts
                ):
                    continue
            kept.append(row)
        catalog[field] = kept

    live2d = catalog.get("live2d")
    if isinstance(live2d, Mapping) and arts:
        models_by_art = _models_by_art(
            {str(key): str(value) for key, value in live2d.items()}
        )
        removed_models = {
            row["id"] for art in arts for row in models_by_art.get(art, [])
        }
        catalog["live2d"] = {
            model_id: path
            for model_id, path in live2d.items()
            if str(model_id) not in removed_models
        }


def _delete_catalog_has_content(catalog: Mapping[str, Any]) -> bool:
    """判断过滤后的 overlay 是否仍包含可见目录补丁。"""
    return any(
        isinstance(catalog.get(field), list) and bool(catalog[field])
        for field in ("stories", "characters", "roster")
    ) or bool(catalog.get("ui")) or bool(
        isinstance(catalog.get("live2d"), Mapping) and catalog["live2d"]
    )


_DELETE_ART_TOKEN_RE = re.compile(r"(?<![0-9])([0-9]{9})(?:[GX])?(?![0-9])", re.IGNORECASE)
_DELETE_EXPLICIT_ART_RE = re.compile(
    r"(?:unit|characutin|charastand|charaemo)[^0-9]{0,3}([0-9]{9})(?:[gx])?(?![0-9])"
    r"|(?<![0-9])([0-9]{9}[gx])(?![0-9])",
    re.IGNORECASE,
)


def _explicit_art_ids(value: str) -> set[str]:
    return {
        next(group for group in match.groups() if group)[:9]
        for match in _DELETE_EXPLICIT_ART_RE.finditer(value)
    }


def _same_art_family(
    left: str, right: str, family_bases: set[str] | frozenset[str] = frozenset()
) -> bool:
    """匹配相同 art id，或存在 ``...000`` 基角色的官方家族成员。"""
    return bool(
        re.fullmatch(r"[0-9]{9}", left)
        and re.fullmatch(r"[0-9]{9}", right)
        and (
            left == right
            or (left[:6] == right[:6] and left[:6] + "000" in family_bases)
        )
    )


def _delete_row_art_ids(row: Mapping[str, Any]) -> set[str]:
    """收集角色行明确携带的九位 art id 与衣装变体。"""
    arts = _roster_art_prefixes(row)
    identifier = row.get("id")
    if isinstance(identifier, str) and re.fullmatch(r"[0-9]{9}", identifier):
        arts.add(identifier)
    for field in ("portrait_key", "voiceGroups", "live2dGroups"):
        for value in _nested_string_values(row.get(field)):
            arts.update(match.group(1) for match in _DELETE_ART_TOKEN_RE.finditer(value))
    return arts


def _index_entry_dict(entry: Any) -> dict[str, Any]:
    """把索引对象转成剧情依赖展开器接受的轻量映射。"""
    result = {
        field: _value(entry, field)
        for field in ("key", "kind", "group", "tags", "depends_on")
        if _value(entry, field, None) is not None
    }
    files = _entry_files(entry)
    if files:
        result["files"] = [
            {
                field: _value(file_record, field)
                for field in ("path", "role", "bytes", "sha256")
                if _value(file_record, field, None) is not None
            }
            for file_record in files
        ]
    return result


def _story_owner_art(key: str) -> str:
    matched = _SCRIPT_OWNER_RE.fullmatch(key)
    return matched.group(1) if matched is not None else ""


def _story_program_keys(generation_root: Path | None) -> set[str]:
    """列出活树中存在的剧情程序单元。"""
    if generation_root is None:
        return set()
    story_dir = Path(generation_root) / "derived" / "stories"
    if not story_dir.is_dir():
        return set()
    return {
        path.stem for path in story_dir.glob("*.json")
        if path.is_file() and STORY_KEY_RE.fullmatch(path.stem)
    }


def _expand_delete_story_references(
    story_keys: set[str], entries: list[dict[str, Any]], generation_root: Path | None,
    *, voice_story_keys: set[str] | None = None,
) -> set[str]:
    """复用批量展开规则，取脚本引用、酒馆兄弟段、语音及依赖条目。"""
    if not story_keys:
        return set()
    from .batch import expand_story_keys

    derived_root = (
        Path(generation_root) / "derived"
        if generation_root is not None
        else Path(os.devnull)
    )
    expanded, _missing = expand_story_keys(derived_root, entries, sorted(story_keys))
    result = set(expanded)
    voice_groups = set(voice_story_keys) if voice_story_keys is not None else set(story_keys)
    bgv_groups = {key + "_bgv" for key in voice_groups}
    for entry in entries:
        kind = entry.get("kind")
        group = entry.get("group")
        key = entry.get("key")
        if not isinstance(key, str) or not key:
            continue
        if (kind == "voice" and group in voice_groups) or (
            kind == "bgv" and group in bgv_groups
        ):
            result.add(key)
    return result


def _entry_art_ids(entry: Mapping[str, Any]) -> set[str]:
    """从具有明确定义的角色资源 key 提取 art id。"""
    key = str(entry.get("key") or "").replace("\\", "/")
    kind = str(entry.get("kind") or "")
    if kind == "charastand":
        matched = re.fullmatch(
            r"CharaStand([0-9]{9})[GX]\.prefab",
            PurePosixPath(key).name,
            re.IGNORECASE,
        )
        return {matched.group(1)} if matched is not None and "/Sub/" not in key else set()
    if kind == "spine":
        matched = SPINE_PREFAB_RE.fullmatch(key)
        return {_art_digits(matched.group(1))} if matched is not None else set()
    if kind == "live2d":
        model = PurePosixPath(key).name.rsplit(".", 1)[0]
        matched = re.fullmatch(r"l2d_([0-9]{9})[0-9]+", model, re.IGNORECASE)
        return {matched.group(1)} if matched is not None else set()
    if kind == "voice":
        matched = CHARACTER_VOICE_FILE_RE.search(PurePosixPath(key).name)
        return {matched.group(1)} if matched is not None else set()
    if kind == "icon":
        return set(_DELETE_ART_TOKEN_RE.findall(PurePosixPath(key).name))
    if kind in {"emo", "cutin"}:
        return _explicit_art_ids(key)
    return set()


def _entry_portrait_ids(entry: Mapping[str, Any]) -> set[str]:
    """提取 CharaStand 的精确 G/X 立绘键，供剧情引用保护使用。"""
    if entry.get("kind") != "charastand":
        return set()
    key = str(entry.get("key") or "").replace("\\", "/")
    matched = re.search(r"CharaStand([0-9]{9}[GX])\.prefab$", key, re.IGNORECASE)
    return {matched.group(1).upper()} if matched is not None and "/Sub/" not in key else set()


def _role_resource_keys(
    entries: list[dict[str, Any]], art_ids: set[str],
    rows: list[Mapping[str, Any]], generation_root: Path | None,
) -> set[str]:
    """选出角色级资源；emo/cutin 只按 key 中完整 art id 归属。"""
    if not art_ids:
        return set()
    root = Path(generation_root) if generation_root is not None else Path()
    stands = _stand_entries(entries, root)
    icons = _icon_keys(entries)
    voices = _voice_entries(entries, root)
    model_keys: dict[str, str] = {}
    for entry in entries:
        if entry.get("kind") != "live2d":
            continue
        model = PurePosixPath(str(entry.get("key") or "")).name.rsplit(".", 1)[0]
        if model:
            model_keys[model] = str(entry.get("key") or "")
    models_by_art = _models_by_art({model: key for model, key in model_keys.items()})

    selected: set[str] = set()
    row_arts: set[str] = set()
    for row in rows:
        row_arts.update(_delete_row_art_ids(row))
    all_art_keys = {
        art + variant for art in (row_arts or art_ids) for variant in ("G", "X")
    }
    for (art, _variant), entry in stands.items():
        if art in art_ids:
            selected.add(str(_value(entry, "key", "")))
    for entry in entries:
        if entry.get("kind") == "charastand" and _entry_art_ids(entry).intersection(art_ids):
            selected.add(str(entry.get("key") or ""))
    for art_key in all_art_keys:
        icon = _icon_for(icons, art_key)
        if icon is not None and _art_digits(art_key) in art_ids:
            selected.add(icon)
    for entry in entries:
        if entry.get("kind") != "icon":
            continue
        icon_arts = _DELETE_ART_TOKEN_RE.findall(str(entry.get("key") or ""))
        if any(art in art_ids for art in icon_arts):
            selected.add(str(entry.get("key") or ""))
    catalog_art_assets = _catalog_art_assets(entries)
    for (art, _variant), roles in catalog_art_assets.items():
        if art in art_ids:
            selected.update(roles.get("icon", []))
    for art in art_ids:
        for item in models_by_art.get(art, []):
            model_key = model_keys.get(item["id"])
            if model_key:
                selected.add(model_key)
        voice = voices.get(art)
        if voice is not None:
            selected.add(str(_value(voice, "key", "")))
    for entry in entries:
        key = str(entry.get("key") or "")
        if _entry_art_ids(entry).intersection(art_ids):
            selected.add(key)
    return {key for key in selected if key}


def _story_resource_references(
    generation_root: Path | None,
    story_keys: set[str],
    entries: list[dict[str, Any]],
) -> set[str]:
    """只保留成功解析的故事程序引用；损坏/缺失程序不扩大删除范围。"""
    if generation_root is None or not story_keys:
        return set()
    from .batch import _effect_key_matches, _program_references

    result: set[str] = set()
    for key in story_keys:
        path = Path(generation_root) / "derived" / "stories" / f"{key}.json"
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if not isinstance(document, Mapping):
            continue
        resource_keys, asset_paths, models, effects, portraits, backgrounds = (
            _program_references(document)
        )
        refs = resource_keys | asset_paths | models
        refs.update(backgrounds)
        for entry in entries:
            key_value = str(entry.get("key") or "")
            kind = str(entry.get("kind") or "")
            group = str(entry.get("group") or "")
            if key_value in refs or group in refs:
                result.add(key_value)
            elif kind == "bg":
                stem = PurePosixPath(key_value.replace("\\", "/")).stem.casefold()
                if stem in backgrounds:
                    result.add(key_value)
            elif kind == "charastand" and _entry_portrait_ids(entry).intersection(portraits):
                result.add(key_value)
            elif kind == "effect" and any(
                _effect_key_matches(key_value, reference) for reference in effects
            ):
                result.add(key_value)
    return result


def _plan_delete(
    character_ids: list[str], story_keys: list[str], index: Any,
    catalog: Mapping[str, Any] | None, overlay: Mapping[str, Any] | None,
    *, generation_root: Path | None,
) -> dict[str, list[str]]:
    """从显式输入推导角色、剧情及仍存活资源的删除集合。"""
    _validate_delete_selection(character_ids, story_keys)
    base = catalog if isinstance(catalog, Mapping) else {}
    overlay_catalog = overlay.get("catalog") if isinstance(overlay, Mapping) else None
    overlay_catalog = overlay_catalog if isinstance(overlay_catalog, Mapping) else {}
    roster = _merge_delete_rows(base.get("roster"), overlay_catalog.get("roster"), "id")
    characters = _merge_delete_rows(
        base.get("characters"), overlay_catalog.get("characters"), "id"
    )
    stories = _merge_delete_rows(base.get("stories"), overlay_catalog.get("stories"), "key")
    rows = [*roster, *characters]
    family_bases = {
        str(row.get("id"))
        for row in roster
        if isinstance(row.get("id"), str)
        and re.fullmatch(r"[0-9]{9}", row["id"])
        and row["id"].endswith("000")
    }

    indexed = [
        _index_entry_dict(entry)
        for entry in (_value(index, "entries", []) or [])
        if _value(entry, "key", "")
    ]
    entries_by_key = {str(row["key"]): row for row in indexed if row.get("key")}
    overlay_entries = overlay.get("entries", []) if isinstance(overlay, Mapping) else []
    for entry in overlay_entries if isinstance(overlay_entries, list) else []:
        if not isinstance(entry, Mapping):
            continue
        key = entry.get("key")
        if isinstance(key, str) and key and key not in entries_by_key:
            entries_by_key[key] = dict(entry)
    entries = list(entries_by_key.values())
    known_keys = set(entries_by_key)

    selected_characters: set[str] = set()
    selected_arts: set[str] = set()
    selected_rows: list[Mapping[str, Any]] = []
    resolved_requests: set[str] = set()
    for requested in character_ids:
        requested_art = requested if re.fullmatch(r"[0-9]{9}", requested) else ""
        matches = []
        for row in rows:
            identifier = str(row.get("id")) if row.get("id") is not None else ""
            arts = _delete_row_art_ids(row)
            if identifier == requested or (
                requested_art and any(
                    _same_art_family(requested_art, art, family_bases) for art in arts
                )
            ):
                matches.append(row)
        story_owners = {
            str(row.get("character_id")) for row in stories
            if row.get("character_id") is not None and (
                str(row.get("character_id")) == requested
                or (
                    requested_art and (
                        _same_art_family(
                            requested_art,
                            _art_digits(str(row.get("character_id"))),
                            family_bases,
                        )
                        or _same_art_family(
                            requested_art,
                            _story_owner_art(str(row.get("key") or "")),
                            family_bases,
                        )
                    )
                )
            )
        }
        if not matches and not story_owners:
            continue
        resolved_requests.add(requested)
        selected_characters.add(requested)
        selected_characters.update(story_owners)
        for row in matches:
            selected_rows.append(row)
            if row.get("id") is not None:
                selected_characters.add(str(row["id"]))
            selected_arts.update(_delete_row_art_ids(row))
        if requested_art:
            selected_arts.add(requested_art)

    for row in rows:
        identifier = str(row.get("id")) if row.get("id") is not None else ""
        row_arts = _delete_row_art_ids(row)
        if identifier in selected_characters or (
            re.fullmatch(r"[0-9]{9}", identifier)
            and any(_same_art_family(identifier, art, family_bases) for art in selected_arts)
        ):
            selected_rows.append(row)
            selected_arts.update(_delete_row_art_ids(row))
    selected_rows = list({id(row): row for row in selected_rows}.values())
    family_seeds = tuple(selected_arts)
    selected_arts.update(
        art
        for entry in entries
        for art in _entry_art_ids(entry)
        if any(_same_art_family(art, selected, family_bases) for selected in family_seeds)
    )

    catalog_story_keys = {
        str(row.get("key")) for row in stories
        if isinstance(row.get("key"), str) and STORY_KEY_RE.fullmatch(row["key"])
    }
    known_stories = set(catalog_story_keys)
    known_stories.update(key for key in known_keys if STORY_KEY_RE.fullmatch(key))
    selected_stories: set[str] = set()
    selected_voice_stories: set[str] = set()
    for requested in story_keys:
        selected_stories.update(
            known for known in known_stories if _same_delete_story(requested, known)
        )
        selected_voice_stories.update(
            known for known in catalog_story_keys
            if _same_delete_story(requested, known)
        )
        if not any(_same_delete_story(requested, known) for known in catalog_story_keys):
            selected_voice_stories.update(
                known for known in known_keys if known == requested
            )
        selected_stories.update(
            known for known in _story_program_keys(generation_root)
            if _same_delete_story(requested, known)
        )
    for row in stories:
        owner = str(row.get("character_id") or "")
        owner_art = _art_digits(owner)
        script_art = _story_owner_art(str(row.get("key") or ""))
        if (
            owner in selected_characters
            or any(
                _same_art_family(owner_art, art, family_bases) for art in selected_arts
            )
            or any(
                _same_art_family(script_art, art, family_bases) for art in selected_arts
            )
        ):
            key = row.get("key")
            if isinstance(key, str) and STORY_KEY_RE.fullmatch(key):
                selected_stories.add(key)
                selected_voice_stories.add(key)
                story_art = _story_owner_art(key)
                if story_art:
                    selected_arts.add(story_art)
    selected_stories = {
        key
        for selected in tuple(selected_stories)
        for key in known_stories
        if _same_delete_story(selected, key)
    } | selected_stories
    selected_voice_stories = {
        key for key in selected_voice_stories
        if any(_same_delete_story(key, selected) for selected in selected_stories)
    }
    selected_units = {unit for unit, _members in _story_units(sorted(selected_stories))}
    selected_voice_keys = set(selected_voice_stories) | set(selected_stories)

    story_candidates = _expand_delete_story_references(
        selected_units, entries, generation_root,
        voice_story_keys=selected_voice_keys,
    )
    if not selected_characters:
        story_candidates.difference_update(
            str(entry.get("key") or "")
            for entry in entries
            if entry.get("kind") in {
                "charastand", "icon", "live2d", "spine", "emo", "cutin"
            }
            or (
                entry.get("kind") == "voice"
                and CHARACTER_VOICE_FILE_RE.search(PurePosixPath(str(entry.get("key") or "")).name)
            )
        )
    story_candidates.update(selected_stories)
    story_candidates.update(
        key for key in known_keys
        if key in selected_stories
        or any(_same_delete_story(key, selected) for selected in selected_stories)
    )
    role_candidates = _role_resource_keys(entries, selected_arts, selected_rows, generation_root)
    for row in selected_rows:
        role_candidates.update(
            value for value in _nested_string_values(row) if value in known_keys
        )
    candidates = (story_candidates | role_candidates).intersection(known_keys)

    protected: set[str] = set()
    for row in rows:
        identifier = str(row.get("id")) if row.get("id") is not None else ""
        arts = _delete_row_art_ids(row)
        if identifier in selected_characters or (
            re.fullmatch(r"[0-9]{9}", identifier)
            and any(_same_art_family(identifier, art, family_bases) for art in selected_arts)
        ) or (
            str(row.get("art_id") or "")
            and any(
                _same_art_family(
                    _art_digits(str(row.get("art_id"))), art, family_bases
                )
                for art in selected_arts
            )
        ):
            continue
        portrait_key = row.get("portrait_key")
        if isinstance(portrait_key, str) and portrait_key in known_keys:
            protected.add(portrait_key)
        protected.update(_role_resource_keys(entries, arts, [row], generation_root))

    # 头像图标很小，删掉角色资源后名册仍要显示头像，所以按选中的 art 保护 CharaIcon。
    protected.update(
        key for key, entry in entries_by_key.items()
        if entry.get("kind") == "icon"
        and any(
            _same_art_family(art, selected, family_bases)
            for art in _entry_art_ids(entry)
            for selected in selected_arts
        )
    )

    all_programs = _story_program_keys(generation_root)
    if not all_programs:
        all_programs = {
            str(row.get("key")) for row in stories
            if isinstance(row.get("key"), str)
        }
    surviving = {
        key for key in all_programs
        if not any(_same_delete_story(key, selected) for selected in selected_units)
    }
    surviving.update(
        key for key in known_stories
        if not any(_same_delete_story(key, selected) for selected in selected_units)
    )
    surviving_units = {unit for unit, _members in _story_units(sorted(surviving))}
    surviving_voice_stories = {
        key for key in catalog_story_keys
        if not any(_same_delete_story(key, selected) for selected in selected_units)
    }
    live_references = _expand_delete_story_references(
        surviving_units, entries, generation_root,
        voice_story_keys=surviving | surviving_voice_stories,
    )
    live_references.update(_story_resource_references(generation_root, surviving, entries))
    selected_keys = candidates - protected - live_references
    selected_keys.intersection_update(known_keys)

    return {
        "keys": sorted(selected_keys),
        "story_keys": sorted(selected_stories),
        "character_ids": sorted(selected_characters),
        "art_ids": sorted(selected_arts),
    }


def _filter_delete_artifacts(
    payloads: Mapping[str, bytes], plan: Mapping[str, list[str]]
) -> dict[str, bytes]:
    """删除角色/剧情派生文档并改写 catalog 身份字段以外的内容。"""
    result = dict(payloads)
    raw_catalog = result.get("catalog.json")
    if not isinstance(raw_catalog, bytes):
        raise ValueError("DOTABYSS 删除派生结果缺少 catalog.json")
    try:
        catalog = json.loads(raw_catalog.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("DOTABYSS 删除派生目录不是有效 JSON") from exc
    if not isinstance(catalog, dict):
        raise ValueError("DOTABYSS 删除派生目录必须是对象")

    stories = set(plan.get("story_keys", []))
    story_units = {unit for unit, _members in _story_units(sorted(stories))}
    remove_paths: set[str] = set()
    for path in result:
        normalized = path.replace("\\", "/").removeprefix("derived/")
        if normalized.startswith("stories/") and normalized.endswith(".json"):
            story_key = PurePosixPath(normalized).stem
            if any(_same_delete_story(story_key, selected) for selected in story_units):
                remove_paths.add(path)
    character_ids = set(plan.get("character_ids", [])) | set(plan.get("art_ids", []))
    for identifier in character_ids:
        remove_paths.add(f"voices/{identifier}.json")
    for key in set(plan.get("keys", [])):
        if re.search(r"CharaStand[0-9]{9}[GX]\.prefab$", key, re.IGNORECASE):
            remove_paths.add(
                f"portraits/{hashlib.sha256(key.encode('utf-8')).hexdigest()[:32]}.json"
            )
    live2d = catalog.get("live2d")
    if isinstance(live2d, Mapping):
        grouped = _models_by_art({str(key): str(value) for key, value in live2d.items()})
        for art in plan.get("art_ids", []):
            for item in grouped.get(art, []):
                remove_paths.add(str(item.get("path") or ""))
                remove_paths.add(f"live2d/{item['id']}.json")
    for path in remove_paths:
        if path:
            result.pop(path, None)
            result.pop(f"derived/{path}", None)
    _filter_delete_catalog(catalog, plan, drop_rows=False)
    result["catalog.json"] = _json_bytes(catalog)
    return result


def _filter_delete_overlay(
    document: Mapping[str, Any], plan: Mapping[str, list[str]]
) -> dict[str, Any] | None:
    """按计划 keys、剧情键与目录补丁筛选 overlay；无剩余内容时返回 None。"""
    filtered = dict(document)
    keys = set(plan.get("keys", []))
    stories = list(plan.get("story_keys", []))
    characters = set(plan.get("character_ids", []))
    arts = set(plan.get("art_ids", []))
    portrait_hashes = {
        hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]
        for key in keys
        if re.search(r"CharaStand[0-9]{9}[GX]\.prefab$", key, re.IGNORECASE)
    }
    patch = document.get("catalog")
    catalog_patch: dict[str, Any] | None = None
    removed_models: set[str] = set()
    removed_model_paths: set[str] = set()
    if isinstance(patch, Mapping):
        catalog_patch = dict(patch)
        before = catalog_patch.get("live2d")
        before_models = dict(before) if isinstance(before, Mapping) else {}
        _filter_delete_catalog(catalog_patch, plan)
        after = catalog_patch.get("live2d")
        after_models = after if isinstance(after, Mapping) else {}
        for model_id, path in before_models.items():
            if str(model_id) in after_models:
                continue
            removed_models.add(str(model_id))
            if isinstance(path, str):
                removed_model_paths.add(path.replace("\\", "/").removeprefix("derived/"))

    def deleted(row: Any) -> bool:
        if not isinstance(row, Mapping):
            return False
        key = row.get("key")
        if not isinstance(key, str):
            return False
        if key in keys:
            return True
        normalized = key.replace("\\", "/").removeprefix("derived/")
        if normalized.endswith(".json"):
            stem = PurePosixPath(normalized).stem
            if normalized.startswith("stories/") and any(
                _same_delete_story(stem, selected) for selected in stories
            ):
                return True
            if normalized.startswith("voices/") and (
                stem in characters or stem in arts
            ):
                return True
            if normalized.startswith("portraits/") and stem in portrait_hashes:
                return True
            if normalized.startswith("live2d/") and (
                stem in removed_models or normalized in removed_model_paths
            ):
                return True
        return False

    entries = document.get("entries", [])
    filtered["entries"] = [
        row for row in entries if not deleted(row)
    ] if isinstance(entries, list) else entries
    if catalog_patch is not None:
        if _delete_catalog_has_content(catalog_patch):
            filtered["catalog"] = catalog_patch
        else:
            filtered.pop("catalog", None)
    if not filtered.get("entries") and "catalog" not in filtered:
        return None
    return filtered


def _catalog_story_meta(unit_key: str) -> StoryMeta:
    """给官方目录已登记、主数据尚未收录的章节造占位元数据。

    真实标题与角色名要等脚本下载后由派生流程补齐；这里只保证章节进入
    剧情总览，并能按 key 发起下载。系列与角色编号取 key 自身的编码规则。
    """
    matched = _SCRIPT_OWNER_RE.fullmatch(unit_key)
    owner_art = matched.group(1) if matched is not None else ""
    return StoryMeta(
        key=unit_key,
        title=f"剧情 {unit_key}",
        series=SERIES_BY_PREFIX.get(unit_key.split("_", 1)[0], "main"),
        character_id=int(owner_art) if owner_art else None,
        character_name="",
        art_id=owner_art,
    )


def _unit_story_metadata(
    master: MasterData, unit_key: str, sources: Sequence[str]
) -> StoryMeta | None:
    """按单元键取剧情元数据，缺失时回退到同章任一段脚本键。

    酒馆剧情的单元键取中段（``…2``），而某些版本的主数据只登记首段
    （``…1``）。只按单元键查会把整章判成「没有主数据归属」而丢掉；这里
    回退到首段元数据，再把键改成单元键，标题、系列、角色与立绘仍沿用主表。

    Args:
        master: 主数据或官方脚本视图。
        unit_key: 章节单元键。
        sources: 组成这一章的脚本键，按播放顺序。

    Returns:
        StoryMeta | None: 命中时返回单元键对应的元数据。
    """
    metadata = master.story_for_key(unit_key)
    if metadata is not None:
        return metadata
    for source in sources:
        fallback = master.story_for_key(source)
        if fallback is not None:
            return replace(fallback, key=unit_key)
    return None


def _story_metadata_for(
    master: MasterData,
    unit_key: str,
    sources: Sequence[str],
    catalog_scripts: set[str],
) -> StoryMeta | None:
    """取章节元数据；主数据与新脚本都没有时，只为官方目录已知章节造占位。

    占位元数据让尚未下载的官方章节进入剧情总览；离线快照里的残留脚本
    不在 ``catalog_scripts`` 中，仍按旧口径排除。
    """
    metadata = _unit_story_metadata(master, unit_key, sources)
    if metadata is not None:
        return metadata
    if any(key in catalog_scripts for key in (unit_key, *sources)):
        return _catalog_story_meta(unit_key)
    return None


def _program_text_events(payload: bytes | None) -> int:
    """统计程序里的对白与旁白事件数；缺失或损坏按 0 计。"""
    if not isinstance(payload, (bytes, bytearray)) or not payload:
        return 0
    try:
        document = json.loads(bytes(payload).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError):
        return 0
    events = document.get("events") if isinstance(document, dict) else None
    if not isinstance(events, list):
        return 0
    return sum(
        1
        for event in events
        if isinstance(event, (list, tuple)) and event and event[0] in {"m", "n"}
    )


def _story_signature(story: Any) -> tuple[str, str, str, int, int] | None:
    """返回用于识别「同一章换了键」的签名；没有标题时不参与去重。"""
    if not isinstance(story, Mapping):
        return None
    title = str(story.get("title") or "").strip()
    if not title:
        return None
    try:
        part = int(story.get("part") or 1)
        parts = int(story.get("parts") or 1)
    except (TypeError, ValueError):
        part = parts = 1
    return (
        title,
        str(story.get("series") or ""),
        str(story.get("character_id") or ""),
        part,
        parts,
    )


def _read_catalog_document(path: Path) -> dict[str, Any]:
    """读取基础目录；文件缺失或内容损坏时按空目录处理。"""
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError):
        return {}
    return document if isinstance(document, dict) else {}


def _index_rows(rows: Any, field: str) -> dict[str, dict[str, Any]]:
    """把目录行按指定字段索引；非映射行与空字段直接跳过。"""
    index: dict[str, dict[str, Any]] = {}
    if not isinstance(rows, list):
        return index
    for row in rows:
        if not isinstance(row, Mapping):
            continue
        value = row.get(field)
        if isinstance(value, str) and value:
            index[value] = dict(row)
        elif isinstance(value, int) and not isinstance(value, bool):
            index[str(value)] = dict(row)
    return index


def _merge_by_id(previous: Any, current: Any) -> list[dict[str, Any]]:
    """按 ``id`` 合并角色目录条目，上一代（seed 快照）优先。

    局部下载只补新条目；同一角色 id 已在 seed 目录里时保留 seed 的名字与
    立绘键，避免本机较旧的主数据把快照里的角色资料改回去。
    """
    items: dict[str, dict[str, Any]] = {}
    for group in (current, previous):
        if not isinstance(group, list):
            continue
        for item in group:
            if isinstance(item, Mapping) and item.get("id") is not None:
                items[str(item["id"])] = dict(item)

    def order(item: Mapping[str, Any]) -> tuple[int, Any]:
        try:
            return (0, int(str(item.get("id"))))
        except (TypeError, ValueError):
            return (1, str(item.get("id") or ""))

    return sorted(items.values(), key=order)


def _merge_model_list(previous: Any, current: Any) -> list[dict[str, Any]]:
    """合并 Live2D 模型列表；同一模型保留本代路径，旧模型不丢。"""
    models: dict[str, dict[str, Any]] = {}
    for group in (previous, current):
        if not isinstance(group, list):
            continue
        for item in group:
            if not isinstance(item, Mapping):
                continue
            key = str(item.get("id") or item.get("path") or "")
            if key:
                models[key] = dict(item)
    return [models[key] for key in sorted(models)]


def _voice_group_list(value: Any) -> list[str]:
    """读取 ``voiceGroups``；非数组或含非字符串项时忽略坏值。"""
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, str) and item]


def _merge_roster(previous: Any, current: Any) -> list[dict[str, Any]]:
    """按 id 或唯一 art_id 合并角色鉴赏目录，保留上一代资料并补本代状态。

    局部下载的上一代是 seed 快照，名字、衣装标签与立绘键比没有主数据的本代
    更完整，因此以它为基础。语音条数、语音文档与 Live2D 模型是下载后才会变化
    的字段，必须取本代；seed 构建时清空了 ``voice``，若仍按上一代优先，刚下载
    的语音会一直显示「未下载」。没有官方主数据时，本代行 id 可能是九位 art id，
    而 seed 行 id 是角色 id；这时通过基础或衣装变体 art id 回并到唯一旧角色。

    Args:
        previous: 上一代目录（seed 快照或上次构建结果）。
        current: 本代重新生成的目录。

    Returns:
        list[dict[str, Any]]: 合并后的角色目录，按数字 id 排序。
    """
    old_rows: dict[str, dict[str, Any]] = {}
    old_aliases: dict[str, set[str]] = {}

    def row_art_ids(item: Mapping[str, Any]) -> set[str]:
        """收集角色、皮肤与 G/X 变体上的精确 art_id。"""
        result: set[str] = set()
        values: list[Any] = [item.get("art_id")]
        skins = item.get("skins")
        if isinstance(skins, list):
            for skin in skins:
                if not isinstance(skin, Mapping):
                    continue
                values.append(skin.get("art_id"))
                variants = skin.get("variants")
                if isinstance(variants, Mapping):
                    values.extend(
                        variant.get("art_id")
                        for variant in variants.values()
                        if isinstance(variant, Mapping)
                    )
        for value in values:
            if isinstance(value, str) and value.strip():
                result.add(value.strip())
        return result

    for item in previous if isinstance(previous, list) else []:
        if isinstance(item, Mapping) and item.get("id") is not None:
            old_id = str(item["id"])
            old_rows[old_id] = dict(item)
            old_aliases.setdefault(old_id, set()).add(old_id)
            for art_id in row_art_ids(item):
                old_aliases.setdefault(art_id, set()).add(old_id)

    new_rows: dict[str, dict[str, Any]] = {}
    for item in current if isinstance(current, list) else []:
        if not isinstance(item, Mapping) or item.get("id") is None:
            continue
        new_id = str(item["id"])
        target_id = new_id if new_id in old_rows else ""
        if not target_id:
            candidates = {
                old_id
                for art_id in row_art_ids(item)
                for old_id in old_aliases.get(art_id, ())
            }
            if len(candidates) == 1:
                target_id = next(iter(candidates))
        if target_id:
            old_rows[target_id] = _merge_roster_status(old_rows[target_id], item)
        else:
            new_rows[new_id] = dict(item)

    def order(value: str) -> tuple[int, Any]:
        try:
            return (0, int(value))
        except (TypeError, ValueError):
            return (1, value)

    rows = {**new_rows, **old_rows}
    return [rows[key] for key in sorted(rows, key=order)]


def _merge_roster_variant(previous: Any, current: Any) -> dict[str, Any]:
    """合并同一 G/X 变体：本代有值才覆盖，缺省时保留上一代已下载路径。"""
    row = dict(previous) if isinstance(previous, Mapping) else {}
    if not isinstance(current, Mapping):
        return row
    for field in ("art_id", "key"):
        value = current.get(field)
        if isinstance(value, str) and value:
            row[field] = value
    for field in ("image", "scene", "icon"):
        value = current.get(field)
        if isinstance(value, str) and value:
            row[field] = value
    row.setdefault("scene", None)
    return row


def _merge_roster_skins(previous: Any, current: Any) -> list[dict[str, Any]]:
    """按 skin_id（缺失时按 art_id）合并衣装，保留上一代已下载的立绘文件。

    官方目录新增衣装通常只有资源键、没有本机图片；合并时不能把上一代已下载
    的 ``image``/``scene``/``icon`` 清空，同时要把新衣装与新的 G/X 变体带进来。
    """
    rows: dict[tuple[str, str], dict[str, Any]] = {}
    order: list[tuple[str, str]] = []
    for group in (previous, current):
        for skin in group if isinstance(group, list) else []:
            if not isinstance(skin, Mapping):
                continue
            art_id = _art_digits(str(skin.get("art_id") or ""))
            skin_id = skin.get("skin_id")
            key = (
                ("id", str(skin_id))
                if skin_id not in (None, "")
                else ("art", art_id)
            )
            if not key[1]:
                continue
            if key not in rows:
                rows[key] = copy.deepcopy(dict(skin))
                order.append(key)
                continue
            base = rows[key]
            for field in ("label", "order", "skin_id"):
                if base.get(field) in (None, "") and skin.get(field) not in (None, ""):
                    base[field] = skin.get(field)
            variants = base.get("variants")
            if not isinstance(variants, dict):
                variants = {}
                base["variants"] = variants
            source = skin.get("variants")
            for name, item in source.items() if isinstance(source, Mapping) else ():
                if name not in {"G", "X"} or not isinstance(item, Mapping):
                    continue
                variants[name] = _merge_roster_variant(variants.get(name), item)
    return [rows[key] for key in order]


def _merge_roster_status(
    previous: Mapping[str, Any], current: Mapping[str, Any]
) -> dict[str, Any]:
    """保留旧角色身份字段，合并本代语音、语音组、衣装与 Live2D 状态。"""
    row = dict(previous)
    voice = current.get("voice")
    try:
        voice_count = int(voice.get("count") or 0) if isinstance(voice, Mapping) else 0
    except (TypeError, ValueError):
        voice_count = 0
    if isinstance(voice, Mapping) and voice_count > 0:
        row["voice"] = dict(voice)
    groups = sorted({
        *(group for group in _voice_group_list(previous.get("voiceGroups"))),
        *(group for group in _voice_group_list(current.get("voiceGroups"))),
    })
    if groups:
        row["voiceGroups"] = groups
    skins = _merge_roster_skins(previous.get("skins"), current.get("skins"))
    if skins:
        row["skins"] = skins
    models = _merge_model_list(previous.get("live2d"), current.get("live2d"))
    if models:
        row["live2d"] = models
    live2d_groups = sorted({
        *_voice_group_list(previous.get("live2dGroups")),
        *_voice_group_list(current.get("live2dGroups")),
    })
    if live2d_groups:
        row["live2dGroups"] = live2d_groups
    return row


def _story_visual_missing(entry: Mapping[str, Any]) -> int:
    """统计章节缺件里会阻断画面的条数。"""
    missing = entry.get("missing")
    if not isinstance(missing, list):
        return 0
    return sum(1 for item in missing if isinstance(item, str) and not _is_audio_missing(item))


def _story_blocker_count(entry: Mapping[str, Any]) -> int:
    """统计章节的阻断原因条数；坏数据按零条处理。"""
    blockers = entry.get("blockers")
    return len(blockers) if isinstance(blockers, list) else 0


def _merge_partial_derived(
    previous: Mapping[str, bytes], current: Mapping[str, bytes]
) -> dict[str, bytes]:
    """把一次局部下载的派生结果合并到上一代目录上。

    上一代已经能播放、且本次重编译后文本不增多的章节保留原程序；本次确实
    编译出更多文本的章节才替换。上一代没有的新章节只加入能播放的条目，
    避免把主数据里尚未下载的章节堆成一片空壳。酒馆剧情按三段脚本编译时，
    单段下载只会得到其中一部分，文本更少，因此不会覆盖 seed 里的完整程序。

    Args:
        previous: 上一代派生文件（已换成新代际身份）。
        current: 本次由主数据或官方脚本生成的派生文件。

    Returns:
        dict[str, bytes]: 合并后的派生文件；目录解析失败时退回本次结果。
    """
    try:
        previous_catalog = json.loads(previous["catalog.json"].decode("utf-8"))
        current_catalog = json.loads(current["catalog.json"].decode("utf-8"))
    except (KeyError, UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError):
        return dict(current)
    if not isinstance(previous_catalog, dict) or not isinstance(current_catalog, dict):
        return dict(current)
    previous_stories = {
        str(item["key"]): item
        for item in previous_catalog.get("stories") or []
        if isinstance(item, Mapping) and item.get("key")
    }
    current_stories = {
        str(item["key"]): item
        for item in current_catalog.get("stories") or []
        if isinstance(item, Mapping) and item.get("key")
    }
    chosen: dict[str, tuple[dict[str, Any], str]] = {}

    def program(entry: Mapping[str, Any], source: str) -> bytes | None:
        path = str(entry.get("program_path") or f"stories/{entry.get('key')}.json")
        return (previous if source == "previous" else current).get(path)

    for key, old in previous_stories.items():
        new = current_stories.get(key)
        if new is None:
            chosen[key] = (old, "previous")
            continue
        old_playable = bool(old.get("playable"))
        new_playable = bool(new.get("playable"))
        if old_playable and not new_playable:
            chosen[key] = (old, "previous")
        elif not old_playable and new_playable:
            chosen[key] = (new, "current")
        elif old_playable and new_playable:
            old_events = _program_text_events(program(old, "previous"))
            new_events = _program_text_events(program(new, "current"))
            chosen[key] = (
                (new, "current") if new_events > old_events else (old, "previous")
            )
        else:
            # 双方都受阻时不能无条件保留旧行：补齐部分立绘或背景后，本次的
            # 缺件清单更短，继续留旧行会让页面永远显示已经解决的缺件。
            old_events = _program_text_events(program(old, "previous"))
            new_events = _program_text_events(program(new, "current"))
            old_missing = _story_visual_missing(old)
            new_missing = _story_visual_missing(new)
            old_blockers = _story_blocker_count(old)
            new_blockers = _story_blocker_count(new)
            improves = (
                new_events >= old_events
                and (
                    new_missing < old_missing
                    or (new_missing == old_missing and new_blockers < old_blockers)
                )
            )
            chosen[key] = (
                (new, "current") if improves else (old, "previous")
            )

    signatures: dict[tuple[str, str, str, int, int], str] = {}
    for key, (entry, _source) in chosen.items():
        if entry.get("catalog"):
            continue
        signature = _story_signature(entry)
        if signature is not None:
            signatures.setdefault(signature, key)
    for key, new in current_stories.items():
        if key in previous_stories:
            continue
        # 上一代没有的章节：能播放的照旧加入；官方目录已登记但尚未下载的
        # 占位也要保留，否则基础资料更新会把新角色剧情重新藏起来。
        if not new.get("playable") and not new.get("catalog"):
            continue
        if new.get("catalog"):
            # 官方目录中的每个脚本键都是独立章节；占位标题相同，不能用签名
            # 把不同键误判成同一章。它们也不应成为后续真实章节的去重依据。
            chosen[key] = (new, "current")
            continue
        signature = _story_signature(new)
        existing = signatures.get(signature) if signature is not None else None
        if existing is not None:
            if chosen[existing][0].get("playable"):
                continue
            # 同一章换了键且旧条目是空壳：让能播的新键替换它。
            del chosen[existing]
            chosen[key] = (new, "current")
            signatures[signature] = key
            continue
        chosen[key] = (new, "current")
        if signature is not None:
            signatures[signature] = key

    merged = dict(previous)
    for key, old in previous_stories.items():
        if key not in chosen:
            merged.pop(str(old.get("program_path") or f"stories/{key}.json"), None)
    for path, data in current.items():
        if path == "catalog.json":
            continue
        if path.startswith("stories/"):
            key = PurePosixPath(path).stem
            item = chosen.get(key)
            if item is None or item[1] != "current":
                continue
        merged[path] = data
    for key, (entry, source) in chosen.items():
        if source != "previous":
            continue
        path = str(entry.get("program_path") or f"stories/{key}.json")
        data = previous.get(path)
        if data is not None:
            merged[path] = data

    catalog_doc = dict(current_catalog)
    catalog_doc["stories"] = [chosen[key][0] for key in sorted(chosen)]
    catalog_doc["characters"] = _merge_by_id(
        previous_catalog.get("characters"), current_catalog.get("characters")
    )
    catalog_doc["roster"] = _merge_roster(
        previous_catalog.get("roster"), current_catalog.get("roster")
    )
    previous_live2d = previous_catalog.get("live2d")
    current_live2d = current_catalog.get("live2d")
    catalog_doc["live2d"] = {
        **(previous_live2d if isinstance(previous_live2d, Mapping) else {}),
        **(current_live2d if isinstance(current_live2d, Mapping) else {}),
    }
    catalog_doc["ui"] = current_catalog.get("ui") or previous_catalog.get("ui")
    merged["catalog.json"] = _json_bytes(catalog_doc)
    return merged


def _backfill_roster_voice_from_payloads(
    payloads: dict[str, bytes], root: Path
) -> dict[str, bytes]:
    """合并后把名册的语音条目指回上一代已落盘的语音文档。

    官方目录补入的角色行没有主数据语音生成路径，上一代的
    ``voices/<id>.json`` 与音频文件却还在活树里。不回填时页面会显示
    「未下载」，而音频明明可播。只认文档真实存在且至少一条 cue 的音频
    文件落盘的行；其余保持 ``voice=None``，交给 ``_prune_unbacked_voice``
    做最终收敛。

    Args:
        payloads: 合并后的派生文件（会被就地修整 ``catalog.json``）。
        root: 本代游戏根目录，用来核对 cue 音频文件。

    Returns:
        dict[str, bytes]: 同一 payloads 字典（已回填时重写了目录）。
    """
    data = payloads.get("catalog.json")
    if data is None:
        return payloads
    try:
        catalog = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return payloads
    if not isinstance(catalog, dict) or not isinstance(catalog.get("roster"), list):
        return payloads
    changed = False
    for row in catalog["roster"]:
        if not isinstance(row, dict):
            continue
        voice = row.get("voice")
        if isinstance(voice, Mapping):
            try:
                if int(voice.get("count") or 0) > 0:
                    continue
            except (TypeError, ValueError):
                pass
        identifier = str(row.get("id") or "")
        if not identifier:
            continue
        base_art = _art_digits(str(row.get("art_id") or ""))
        ordered_arts = ([base_art] if base_art else []) + sorted(
            art for art in _roster_art_prefixes(row) if art != base_art
        )
        candidates = [identifier] + [
            art for art in ordered_arts if art != identifier
        ]
        for candidate in candidates:
            path_key = f"{CHARACTER_VOICE_DIR}/{candidate}.json"
            raw = payloads.get(path_key)
            if not isinstance(raw, bytes):
                continue
            try:
                document = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            cues = document.get("cues") if isinstance(document, Mapping) else None
            if not isinstance(cues, list):
                continue
            kept = 0
            for cue in cues:
                if not isinstance(cue, Mapping):
                    continue
                cue_path = _safe_generation_path(root, cue.get("path"))
                if cue_path is not None and cue_path.is_file():
                    kept += 1
            if kept:
                row["voice"] = {"path": path_key, "count": kept}
                changed = True
                break
    if changed:
        payloads["catalog.json"] = _json_bytes(catalog)
    return payloads


def _prune_unbacked_voice(
    payloads: dict[str, bytes], root: Path
) -> dict[str, bytes]:
    """把角色语音条目收敛到本代实际存在的音频文件。

    旧版插件快照会携带 ``derived/voices/<id>.json``，但包内没有
    ``assets/voice/`` 音频；局部下载又优先保留上一代目录，于是角色卡一直
    显示「36 条语音」。这里按 cue 路径逐个核对落盘文件：全缺就清空语音并
    删除文档，部分缺就缩减 cue 与 ``count``。

    Args:
        payloads: 合并后的派生文件。
        root: 本代游戏根目录（``<library_root>/<game>``）。

    Returns:
        dict[str, bytes]: 已校准语音条目的派生文件。
    """
    data = payloads.get("catalog.json")
    if data is None:
        return payloads
    try:
        catalog = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return payloads
    if not isinstance(catalog, dict):
        return payloads
    roster = catalog.get("roster")
    if not isinstance(roster, list):
        return payloads
    changed = False
    for row in roster:
        if not isinstance(row, dict):
            continue
        voice = row.get("voice")
        if not isinstance(voice, Mapping):
            continue
        relative_doc = str(voice.get("path") or "")
        document: dict[str, Any] | None = None
        document_bytes = payloads.get(relative_doc)
        if document_bytes is not None:
            try:
                parsed = json.loads(document_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            if isinstance(parsed, dict):
                document = parsed
        cues = document.get("cues") if document is not None else None
        kept: list[dict[str, Any]] = []
        if isinstance(cues, list):
            for cue in cues:
                if not isinstance(cue, Mapping):
                    continue
                path = _safe_generation_path(root, cue.get("path"))
                if path is not None and path.is_file():
                    kept.append(dict(cue))
        if not kept:
            row["voice"] = None
            if relative_doc:
                payloads.pop(relative_doc, None)
            changed = True
            continue
        if document is not None and len(kept) != len(cues):
            document["cues"] = kept
            payloads[relative_doc] = _json_bytes(document)
            changed = True
        if voice.get("count") != len(kept):
            voice = dict(voice)
            voice["count"] = len(kept)
            row["voice"] = voice
            changed = True
    if changed:
        payloads["catalog.json"] = _json_bytes(catalog)
    return payloads


def _entry_files(entry: Any) -> list[Any]:
    """读取索引条目的文件列表。"""
    value = _value(entry, "files", [])
    return list(value) if isinstance(value, (list, tuple)) else []


@functools.lru_cache(maxsize=64)
def _resolved_generation_root(root: Path) -> Path:
    """解析代际根目录，同一代际内复用。

    代际目录一经发布不再改写，重复 realpath 只是浪费系统调用。
    """
    return root.resolve()


@functools.lru_cache(maxsize=65536)
def _resolved_generation_file(base: Path, relative: str) -> Path:
    """把已校验的 POSIX 相对路径解析到代际根内，按路径复用。"""
    return base.joinpath(*PurePosixPath(relative).parts).resolve()


def _safe_generation_path(root: Path, relative: Any) -> Path | None:
    """把索引中的 POSIX 相对路径解析到代际根内。"""
    if not isinstance(relative, str) or not relative or "\\" in relative:
        return None
    pure = PurePosixPath(relative)
    if pure.is_absolute() or any(part in {"", ".", ".."} for part in pure.parts):
        return None
    base = _resolved_generation_root(root)
    path = _resolved_generation_file(base, relative)
    try:
        path.relative_to(base)
    except ValueError:
        return None
    return path


def _usable_material(entry: Any, root: Path, roles: frozenset[str]) -> bool:
    """确认条目完整、无闭包问题且含有已落盘的指定角色文件。"""
    if not _value(entry, "complete", False) or _value(entry, "closure_issues", []):
        return False
    for file_record in _entry_files(entry):
        role = str(_value(file_record, "role", ""))
        if role not in roles:
            continue
        path = _safe_generation_path(root, _value(file_record, "path", None))
        if path is not None and path.is_file():
            expected_size = _value(file_record, "bytes", None)
            # 增量观看清单只保留路径，字节数记 0；0 与缺失一样按未知处理，
            # 否则上一轮下载的立绘、语音在下一轮目录重建时会被当成不可用。
            if (
                not isinstance(expected_size, int)
                or isinstance(expected_size, bool)
                or expected_size <= 0
                or path.stat().st_size == expected_size
            ):
                return True
    return False


def _portrait_scenes(
    entries: list[Any], root: Path, identity: dict[str, Any]
) -> tuple[dict[str, bytes], dict[str, str]]:
    """为带分层图的立绘条目生成派生场景文档。

    导出阶段把每层裁成独立 PNG，并在 ``tEXt`` 块写入图层矩形；这里只扫 PNG 头
    读回这些元数据，拼成播放层直接可用的文档。缺 ``Body`` 层或只有整身图时
    不生成文档，播放层退回合成图（表情不可切，但角色可见）。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 已校验的代际身份（含 schema/game/generation/source）。

    Returns:
        tuple: ``(路径到文档字节, 资源键到场景路径)``。

    复杂度:
        时间 O(立绘条目数 × 图层数)，空间 O(场景文档总字节数)。
    """
    from .portraits import LAYER_SCHEMA, is_body_layer, read_layer_metadata_file

    payloads: dict[str, bytes] = {}
    by_key: dict[str, str] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "charastand":
            continue
        key = str(_value(entry, "key", ""))
        if not key or not _usable_material(entry, root, frozenset({"texture"})):
            continue
        layers: list[dict[str, Any]] = []
        for file_record in _entry_files(entry):
            if _value(file_record, "role", "") != "image":
                continue
            relative = _value(file_record, "path", "")
            path = _safe_generation_path(root, relative)
            if path is None or not path.is_file():
                continue
            metadata = read_layer_metadata_file(path)
            if metadata is None or metadata.get("schema") != LAYER_SCHEMA:
                continue
            layer = _portrait_layer(metadata, str(relative))
            if layer is not None:
                layers.append(layer)
        body = next((layer for layer in layers if is_body_layer(layer["name"])), None)
        if body is None or len(layers) < 2:
            continue
        layers.sort(key=lambda item: item["order"])
        scene_path = (
            f"{PORTRAIT_SCENE_DIR}/"
            f"{hashlib.sha256(key.encode('utf-8')).hexdigest()[:32]}.json"
        )
        payloads[scene_path] = _json_bytes({
            "schema": identity["schema"],
            "game": identity["game"],
            "generation": identity["generation"],
            "source": identity["source"],
            "source_mode": identity["source_mode"],
            "format": PORTRAIT_SCENE_FORMAT,
            "version": PORTRAIT_SCENE_VERSION,
            "width": body["width"],
            "height": body["height"],
            "layers": layers,
        })
        by_key[key] = scene_path
    return payloads, by_key


def _portrait_layer(metadata: dict[str, Any], relative: str) -> dict[str, Any] | None:
    """把 PNG 里的图层元数据转成场景文档的一层。

    Args:
        metadata: ``read_layer_metadata_file`` 读到的字典。
        relative: 该层 PNG 的代际相对路径。

    Returns:
        dict | None: 规范化图层；字段缺失、类型不符或尺寸非正时返回 ``None``。
    """
    try:
        name = str(metadata["name"])
        order = int(metadata["order"])
        x = float(metadata["x"])
        y = float(metadata["y"])
        width = int(metadata["width"])
        height = int(metadata["height"])
        active = metadata["active"]
    except (KeyError, TypeError, ValueError):
        return None
    if not name or width <= 0 or height <= 0 or not isinstance(active, bool):
        return None
    return {
        "order": order,
        "name": name,
        "file": relative,
        "x": x,
        "y": y,
        "width": width,
        "height": height,
        "active": active,
    }


def _character_roster(
    entries: list[Any],
    root: Path,
    identity: dict[str, Any],
    master: Any,
    portrait_scenes: dict[str, str],
    live2d_models: dict[str, str],
    voice_groups_by_art: Mapping[str, Sequence[str]] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    """生成角色鉴赏目录与每角色的语音文档。

    目录取主数据里的全部角色，而不是剧情登场角色：角色页要能翻到没有个人
    章节的角色。每个角色列出主数据登记的衣装，同一 ``art_id`` 的 G 版与 X 版
    是同一套衣装的两个立绘（G 常态、X 酒馆），不同 ``art_id`` 是皮肤。立绘直接
    指向合成图与分层场景，动态模型按九位立绘 id 归到对应衣装，语音按角色落一
    份 cue 列表，界面不必再扫全量索引。

    ``voice_groups_by_art`` 来自官方 catalog 的语音组，不要求本机已经下载：
    新角色的语音按钮据此可用，下载后再由本代索引补出实际条目。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 已校验的代际身份。
        master: 主数据视图（``MasterData``），提供角色、衣装与立绘关联。
        portrait_scenes: 九位立绘 id 到分层场景路径。
        live2d_models: Live2D 模型 id 到派生文档路径。
        voice_groups_by_art: 九位立绘 id 到官方语音组；缺省为空。

    Returns:
        tuple: ``(角色目录, 语音文档路径到字节)``。目录按角色 id 排序；语音文档
        只含本代实际导出的条目。

    复杂度:
        时间 O(条目数 + 角色数 × 衣装数 × 变体数)，空间 O(角色目录 + 语音文档)。
    """
    by_key = {
        str(_value(entry, "key", "")): entry
        for entry in entries
        if _value(entry, "key", "")
    }
    stands = _stand_entries(entries, root)
    icons = _icon_keys(entries)
    voices = _voice_entries(entries, root)
    models_by_art = _models_by_art(live2d_models)
    texture_roles = frozenset({"texture"})

    roster: list[dict[str, Any]] = []
    payloads: dict[str, bytes] = {}
    for character_id in master.character_ids():
        name = master.character_name(character_id) or f"角色 {character_id}"
        base_art = _art_digits(str(master.art_for_character(character_id)))
        skins: list[dict[str, Any]] = []
        for skin in master.skins_for(character_id):
            variants: dict[str, dict[str, Any]] = {}
            for variant in ("G", "X"):
                art_key = skin.variants.get(variant)
                if not art_key:
                    continue
                art_id = _art_digits(art_key)
                entry = stands.get((art_id, variant))
                icon_key = _icon_for(icons, art_key)
                icon = (
                    _material_path(entries, root, icon_key, texture_roles, by_key)
                    if icon_key is not None
                    else None
                )
                if entry is None:
                    # 轻量更新只取角色图标时没有立绘条目:仍然让角色出现在
                    # 鉴赏目录里,用图标当封面,完整立绘等用户下载后再补。
                    if icon is None:
                        continue
                    variants[variant] = {
                        "art_id": art_key,
                        "key": icon_key,
                        "image": None,
                        "scene": None,
                        "icon": icon,
                    }
                    continue
                key = str(_value(entry, "key", ""))
                image = _material_path(entries, root, key, texture_roles, by_key)
                scene = portrait_scenes.get(key)
                if image is None and scene is None and icon is None:
                    continue
                variants[variant] = {
                    "art_id": art_key,
                    "key": key,
                    "image": image,
                    "scene": scene,
                    "icon": icon,
                }
            if not variants:
                continue
            skins.append({
                "skin_id": skin.skin_id,
                "art_id": skin.art_id,
                "label": skin.label,
                "order": skin.order,
                "variants": variants,
            })

        voice_entry = voices.get(base_art)
        voice: dict[str, Any] | None = None
        cues = _voice_cues(voice_entry, root) if voice_entry is not None else []
        if cues:
            document = _character_voice_document(
                identity, str(character_id), name, base_art, cues
            )
            voice_path = f"{CHARACTER_VOICE_DIR}/{character_id}.json"
            payloads[voice_path] = _json_bytes(document)
            voice = {"path": voice_path, "count": len(cues)}

        roster.append({
            "id": str(character_id),
            "name": name,
            "art_id": base_art,
            "skins": skins,
            "live2d": models_by_art.get(base_art, []),
            "voice": voice,
        })
    _attach_voice_groups(roster, voice_groups_by_art or {})
    return roster, payloads


def _character_voice_document(
    identity: Mapping[str, Any],
    character_id: str,
    name: str,
    art_id: str,
    cues: list[dict[str, str]],
) -> dict[str, Any]:
    """生成与主数据角色共用格式的角色语音文档。"""
    return {
        "schema": identity["schema"],
        "game": identity["game"],
        "generation": identity["generation"],
        "source": identity["source"],
        "source_mode": identity["source_mode"],
        "format": CHARACTER_VOICE_FORMAT,
        "version": CHARACTER_VOICE_VERSION,
        "character_id": character_id,
        "name": name or f"角色 {character_id}",
        "art_id": art_id,
        "groups": [
            {"id": group, "label": label}
            for group, label in CHARACTER_VOICE_GROUPS
        ],
        "cues": cues,
    }


def _attach_official_voice_documents(
    roster: list[dict[str, Any]],
    entries: list[Any],
    root: Path,
    identity: Mapping[str, Any],
    payloads: dict[str, bytes],
) -> None:
    """只为主数据未登记、由官方目录补入的角色生成已下载语音文档。

    已有正数语音计数的行保持原文档；仅当本代导出了可用 outv cue 时补齐空语音。

    复杂度:
        时间 O(条目数 + 角色数 + cue 数)，空间 O(角色数 + cue 数)。
    """
    voices = _voice_entries(entries, root)
    for row in roster:
        if not isinstance(row, dict):
            continue
        voice = row.get("voice")
        if isinstance(voice, Mapping):
            try:
                count = int(voice.get("count") or 0)
            except (TypeError, ValueError):
                count = 0
            if count > 0:
                continue
        identifier = str(row.get("id") or "")
        art_id = str(row.get("art_id") or "")
        if not identifier or not art_id:
            continue
        entry = voices.get(art_id)
        if entry is None:
            continue
        cues = _voice_cues(entry, root)
        if not cues:
            continue
        document = _character_voice_document(
            identity,
            identifier,
            str(row.get("name") or ""),
            art_id,
            cues,
        )
        path = f"{CHARACTER_VOICE_DIR}/{identifier}.json"
        payloads[path] = _json_bytes(document)
        row["voice"] = {"path": path, "count": len(cues)}


def _attach_reused_official_voice_documents(
    roster: list[Any],
    entries: list[Any],
    root: Path,
    identity: Mapping[str, Any],
    payloads: dict[str, bytes],
) -> None:
    """官方目录复用路径回填已有语音文档，必要时从本代 outv 条目生成。"""
    voices = _voice_entries(entries, root)
    for row in roster:
        if not isinstance(row, dict) or row.get("voice") is not None:
            continue
        identifier = str(row.get("id") or "")
        if not identifier:
            continue

        art_prefixes = _roster_art_prefixes(row)
        base_art = _art_digits(str(row.get("art_id") or ""))
        ordered_arts = ([base_art] if base_art else []) + sorted(
            art for art in art_prefixes if art != base_art
        )
        document_paths = [f"{CHARACTER_VOICE_DIR}/{identifier}.json"]
        document_paths.extend(
            f"{CHARACTER_VOICE_DIR}/{art}.json"
            for art in ordered_arts
            if f"{CHARACTER_VOICE_DIR}/{art}.json" not in document_paths
        )
        for path in document_paths:
            data = payloads.get(path)
            if not isinstance(data, bytes):
                continue
            try:
                document = json.loads(data.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            cues = document.get("cues") if isinstance(document, Mapping) else None
            if not isinstance(cues, list):
                continue
            row["voice"] = {"path": path, "count": len(cues)}
            break
        if row.get("voice") is not None:
            continue

        for art in ordered_arts:
            entry = voices.get(art)
            if entry is None:
                continue
            cues = _voice_cues(entry, root)
            if not cues:
                continue
            document = _character_voice_document(
                identity,
                identifier,
                str(row.get("name") or ""),
                art,
                cues,
            )
            path = f"{CHARACTER_VOICE_DIR}/{identifier}.json"
            payloads[path] = _json_bytes(document)
            row["voice"] = {"path": path, "count": len(cues)}
            break


def _art_digits(value: str) -> str:
    """从主数据立绘 id 取九位数字前缀；非法输入返回空串。"""
    digits = re.sub(r"\D", "", value or "")
    return digits[:9] if len(digits) >= 9 else ""


def _voice_groups_by_art(
    catalog: Catalog | None, classifies: Callable[[str], dict[str, Any] | None]
) -> dict[str, list[str]]:
    """从当前 catalog 收集每个九位立绘 id 的语音组。

    组名只认 ``hmn_``/``hmr_``/``outv_`` 三类官方前缀；判定走模块自己的
    ``classify``，避免在本机还没下载语音时漏掉新角色的可下载组。

    Args:
        catalog: 合并了补充目录的 catalog；``None`` 时返回空表。
        classifies: 模块的 ``classify`` 绑定方法。

    Returns:
        dict[str, list[str]]: 九位立绘 id 到排序去重后的语音组名。

    复杂度:
        时间 O(catalog 中 ACB 键数)，空间 O(语音组数)。
    """
    groups: dict[str, set[str]] = {}
    if catalog is None:
        return {}
    for key in catalog.key_locations:
        if not key.lower().endswith(".acb"):
            continue
        classification = classifies(key)
        if not classification or classification.get("kind") != "voice":
            continue
        group = classification.get("group")
        if not isinstance(group, str):
            continue
        if group.startswith(("hmn_", "hmr_")):
            art = group[4:13]
        elif group.startswith("outv_"):
            art = group[5:14]
        else:
            continue
        if re.fullmatch(r"[0-9]{9}", art):
            groups.setdefault(art, set()).add(group)
    return {art: sorted(values) for art, values in groups.items()}


def _roster_display_name(roster: Sequence[Any], art_id: str) -> str:
    """按九位 art id 在角色目录里找可读名字；占位名不算名字。"""
    target = _art_digits(str(art_id or ""))
    if not target:
        return ""
    for row in roster:
        if not isinstance(row, Mapping):
            continue
        row_art = _art_digits(str(row.get("art_id") or ""))
        if row_art != target:
            continue
        name = str(row.get("name") or "").strip()
        if name and not name.startswith("角色 "):
            return name
    return ""


def _roster_art_prefixes(row: Mapping[str, Any]) -> set[str]:
    """收集角色目录行里基础 art 与全部衣装变体的九位前缀。"""
    prefixes: set[str] = set()

    def add(value: Any) -> None:
        art = _art_digits(str(value or ""))
        if art:
            prefixes.add(art)

    add(row.get("art_id"))
    skins = row.get("skins")
    for skin in skins if isinstance(skins, list) else []:
        if not isinstance(skin, Mapping):
            continue
        add(skin.get("art_id"))
        variants = skin.get("variants")
        if isinstance(variants, Mapping):
            for variant in variants.values():
                if isinstance(variant, Mapping):
                    add(variant.get("art_id"))
    return prefixes


def _attach_voice_groups(
    roster: list[dict[str, Any]], groups_by_art: Mapping[str, Sequence[str]]
) -> None:
    """给角色目录行写入 ``voiceGroups``，空列表表示官方目录也没有语音。"""
    for row in roster:
        if not isinstance(row, dict):
            continue
        groups: set[str] = set()
        for art in _roster_art_prefixes(row):
            for group in groups_by_art.get(art, ()):
                if isinstance(group, str) and group:
                    groups.add(group)
        row["voiceGroups"] = sorted(groups)


def _stand_entries(entries: list[Any], root: Path) -> dict[tuple[str, str], Any]:
    """按 ``(九位立绘 id, G/X)`` 收集可用的 CharaStand 条目。

    9 位无尾缀与 7 位的 ``CharaStand`` 是副本模板，Sub 目录下的也不是角色
    立绘，统一跳过；同一组合出现多份时只取第一份，避免目录里出现重复衣装。
    """
    stands: dict[tuple[str, str], Any] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "charastand":
            continue
        key = str(_value(entry, "key", ""))
        matched = re.fullmatch(
            r"CharaStand([0-9]{9})([GX])\.prefab",
            PurePosixPath(key.replace("\\", "/")).name,
            re.IGNORECASE,
        )
        if matched is None or "/Sub/" in key:
            continue
        if not _usable_material(entry, root, frozenset({"texture"})):
            continue
        stands.setdefault((matched.group(1), matched.group(2).upper()), entry)
    return stands


def _icon_keys(entries: list[Any]) -> dict[str, str]:
    """按落盘文件名主干收集角色图标资源键，供衣装逐套匹配。"""
    icons: dict[str, str] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "icon":
            continue
        key = str(_value(entry, "key", ""))
        if not key.lower().endswith(".png"):
            continue
        icons.setdefault(PurePosixPath(key).stem.casefold(), key)
    return icons


def _icon_for(icons: dict[str, str], art_key: str) -> str | None:
    """按立绘 id 找角色图标；没有头肩像时依次试半身像与状态图。

    图标命名实测为 ``Common_CharaIcon_<M|L|Stat>_<立绘 id>.png``；同一衣装
    可能有多种尺寸，界面优先用 M 版，缺失时退回可用的那一种。
    """
    lowered = art_key.casefold()
    for prefix in ("m", "l", "stat", "gacha"):
        key = icons.get(f"common_charaicon_{prefix}_{lowered}")
        if key is not None:
            return key
    return None


def _catalog_art_assets(
    entries: list[Any],
) -> dict[tuple[str, str], dict[str, list[str]]]:
    """按 ``(九位立绘 id, G/X)`` 收集官方 catalog 的立绘与图标资源键。

    认三类路径：``Project.Ingame.UnitResourceAsset`` 的 ``.asset``、
    ``CharaStand<id><G|X>.prefab`` 与 ``CharaIcon/M/<G|X>/`` 下的 PNG。
    ``UnitResourceAsset`` 在当前分类器里通常落到 ``other``，这里按路径识别，
    不依赖 ``kind``；条目既可以来自代际索引，也可以来自官方 catalog 的键表。

    Args:
        entries: 代际索引条目或带 ``key`` 的官方 catalog 键记录。

    Returns:
        dict: ``(art_id, variant)`` 到
        ``{"unit": [...], "stand": [...], "icon": [...]}`` 的映射。

    复杂度:
        时间 O(条目数)，空间 O(角色衣装数)。
    """
    keys_by_pair: dict[tuple[str, str], dict[str, list[str]]] = {}
    for entry in entries:
        key = str(_value(entry, "key", "") or "").replace("\\", "/")
        if not key:
            continue
        lowered = key.casefold()
        pair: tuple[str, str] | None = None
        role = ""
        if (
            "project.ingame.unitresourceasset" in lowered
            and lowered.endswith(".asset")
        ):
            matched = re.search(r"/(1[0-9]{8})([GX])\.asset$", key, re.IGNORECASE)
            if matched is not None:
                pair = (matched.group(1), matched.group(2).upper())
                role = "unit"
        elif lowered.endswith(".prefab"):
            matched = re.fullmatch(
                r"CharaStand([0-9]{9})([GX])\.prefab",
                PurePosixPath(key).name,
                re.IGNORECASE,
            )
            if matched is not None:
                pair = (matched.group(1), matched.group(2).upper())
                role = "stand"
        elif lowered.endswith(".png"):
            folder = re.search(r"/charaicon/m/([gx])(/|$)", lowered)
            filename = re.search(
                r"(1[0-9]{8})([gx])\.png$",
                PurePosixPath(key).name,
                re.IGNORECASE,
            )
            if (
                folder is not None
                and filename is not None
                and folder.group(1).upper() == filename.group(2).upper()
            ):
                pair = (filename.group(1), filename.group(2).upper())
                role = "icon"
        if pair is not None:
            keys_by_pair.setdefault(pair, {}).setdefault(role, []).append(key)
    return keys_by_pair


def _catalog_key_entries(catalog: Catalog | None) -> list[dict[str, str]]:
    """把官方 catalog 的资源地址键转成 roster 补充器可读的轻量记录。

    只保留资源地址，不把 bundle 定位符带进角色目录；这里不读文件，下载状态
    仍由代际索引决定。``catalog`` 为空时返回空列表。
    """
    if catalog is None:
        return []
    return [
        {"key": key}
        for key in catalog.key_locations
        if key and not key.lower().endswith(".bundle")
    ]


def _catalog_script_keys(catalog: Catalog | None) -> set[str]:
    """汇总官方 catalog 里的剧情脚本键，包括本代尚未下载的章节。

    剧情 TextAsset 不在 Addressables 键表里，key 要从 bundle 的资源提示
    还原；这里复用清单构建的同一套规则，不读文件。
    """
    if catalog is None:
        return set()
    keys: set[str] = set()
    for location in catalog.locations.values():
        record = catalog.bundle_records.get(location.internal_id or "")
        if record is None:
            continue
        story_key = _story_key_from_bundle_hint(record.asset_hint)
        if story_key is not None:
            keys.add(story_key)
    return keys


def _catalog_unit_arts(catalog: Catalog | None) -> set[str]:
    """从官方 catalog 的 ``UnitResourceAsset`` 地址取全部角色 art id。"""
    if catalog is None:
        return set()
    arts: set[str] = set()
    for key in catalog.key_locations:
        matched = re.search(
            r"/(1[0-9]{8})[GX]\.asset$",
            key or "",
            re.IGNORECASE,
        )
        if matched is not None:
            arts.add(matched.group(1))
    return arts


def _catalog_live2d_groups(catalog: Catalog | None) -> dict[str, list[str]]:
    """按九位 art id 汇总官方 catalog 里可下载的 Live2D 模型 id。

    模型路径形如 ``hmr_<art>.../l2d_<art>.../l2d_<art>....prefab``；只登记
    模型 id，不要求本机已经导出派生文档。
    """
    if catalog is None:
        return {}
    groups: dict[str, set[str]] = {}
    for key in catalog.key_locations:
        normalized = (key or "").replace("\\", "/")
        if not normalized.lower().endswith(".prefab"):
            continue
        matched = re.search(
            r"/l2d_([0-9]{9})[0-9]*/l2d_[^/]+\.prefab$",
            normalized,
            re.IGNORECASE,
        )
        if matched is None:
            continue
        model = PurePosixPath(normalized).stem
        if re.fullmatch(r"l2d_[0-9]+", model) is None:
            continue
        groups.setdefault(matched.group(1), set()).add(model)
    return {art: sorted(models) for art, models in groups.items()}


def _attach_live2d_groups(
    roster: list[dict[str, Any]], groups_by_art: Mapping[str, Sequence[str]]
) -> None:
    """给角色目录行写入 ``live2dGroups``：官方目录里可下载的模型 id。"""
    for row in roster:
        if not isinstance(row, dict):
            continue
        models: set[str] = set()
        for art in _roster_art_prefixes(row):
            for model in groups_by_art.get(art, ()):
                if isinstance(model, str) and model:
                    models.add(model)
        for item in row.get("live2d") or []:
            if isinstance(item, Mapping) and isinstance(item.get("id"), str):
                models.add(item["id"])
        row["live2dGroups"] = sorted(models)


def _dedupe_roster_by_official_family(roster: list[Any]) -> list[Any]:
    """丢弃已被官方九位 art id 行覆盖的主数据行。

    同一人物可能在主数据 character_id（如 1300065）与官方 art id 家族
    （111801000/111801001）下各生成一行：主数据行 skits 已带九位 art_id，
    官方基行存在时主数据行即为重复，观看层之外不应再产出第二张角色卡。
    没有对应官方基行的主数据行保持原样。
    """
    official_ids = {
        str(row.get("id"))
        for row in roster
        if isinstance(row, dict) and re.fullmatch(r"[0-9]{9}", str(row.get("id") or ""))
    }
    if not official_ids:
        return roster
    kept: list[Any] = []
    for row in roster:
        if not isinstance(row, dict):
            kept.append(row)
            continue
        if re.fullmatch(r"[0-9]{9}", str(row.get("id") or "")):
            kept.append(row)
            continue
        art_ids: list[str] = []
        own_art = _art_digits(str(row.get("art_id") or ""))
        if own_art:
            art_ids.append(own_art)
        skins = row.get("skins")
        if isinstance(skins, list):
            for skin in skins:
                if isinstance(skin, dict):
                    art_id = _art_digits(str(skin.get("art_id") or ""))
                    if art_id:
                        art_ids.append(art_id)
        base_art = next((art for art in art_ids if art.endswith("000")), None)
        if base_art is None and art_ids and len(art_ids[0]) == 9:
            base_art = art_ids[0][:-3] + "000"
        if base_art is not None and base_art in official_ids:
            continue
        kept.append(row)
    return kept


def _official_catalog_roster(
    entries: list[Any],
    root: Path,
    previous_roster: Any,
    *,
    allowed_arts: set[str] | None = None,
    portrait_scenes: Mapping[str, str] | None = None,
) -> list[Any]:
    """从官方 catalog 索引补充角色目录，并复用上一代角色身份与名字。

    官方目录没有角色名。这里用 UnitResourceAsset、CharaStand 与 CharaIcon
    地址里的 art id 和 G/X 变体匹配上一代 roster；找不到匹配时为 art id
    单独建条目，不猜名字。``allowed_arts`` 用于只收录官方 UnitResourceAsset
    声明的角色，避免把商店图标或其他同名贴图误当成角色。``portrait_scenes``
    是已生成的分层场景路径表，按立绘预制体键关联，让新下载的立绘也能切换表情。
    """
    roster = copy.deepcopy(previous_roster) if isinstance(previous_roster, list) else []
    # 同一条目既在代际索引、又在官方 catalog 键表里出现时，保留先到的索引
    # 条目：只有它带文件与完整性信息，后到的 catalog 记录会把路径查空。
    by_key: dict[str, Any] = {}
    for entry in entries:
        key = str(_value(entry, "key", ""))
        if key:
            by_key.setdefault(key, entry)
    stands = _stand_entries(entries, root)
    keys_by_pair = _catalog_art_assets(entries)
    if allowed_arts is not None:
        keys_by_pair = {
            pair: roles
            for pair, roles in keys_by_pair.items()
            if pair[0] in allowed_arts
        }

    def asset(pair: tuple[str, str], role: str) -> tuple[str | None, str | None]:
        """优先选择当前代际中已有文件的资源键。"""
        candidates = keys_by_pair[pair].get(role, [])
        if not candidates:
            return None, None
        for key in candidates:
            path = _material_path(entries, root, key, frozenset({"texture"}), by_key)
            if path is not None:
                return key, path
        return candidates[0], None

    def variant_data(pair: tuple[str, str]) -> dict[str, Any]:
        stand_key, image = asset(pair, "stand")
        if stand_key is None:
            stand_key, image = asset(pair, "unit")
        # 官方 catalog 只登记地址;实际下载过的立绘以代际索引为准,这样纹理与
        # 分层场景才能关联到同一个变体。
        stand_entry = stands.get(pair)
        if stand_entry is not None:
            entry_key = str(_value(stand_entry, "key", ""))
            entry_image = _material_path(
                entries, root, entry_key, frozenset({"texture"}), by_key
            )
            if entry_image is not None:
                stand_key, image = entry_key, entry_image
        icon_key, icon = asset(pair, "icon")
        scene = (portrait_scenes or {}).get(stand_key) if stand_key else None
        return {
            "art_id": pair[0] + pair[1],
            "key": stand_key or icon_key,
            "prefab": stand_key is not None,
            "image": image,
            "scene": scene,
            "icon": icon,
        }

    def skin_art_id(skin: Mapping[str, Any]) -> str:
        art_id = _art_digits(str(skin.get("art_id") or ""))
        if art_id:
            return art_id
        variants = skin.get("variants")
        if isinstance(variants, Mapping):
            for item in variants.values():
                if isinstance(item, Mapping):
                    art_id = _art_digits(str(item.get("art_id") or ""))
                    if art_id:
                        return art_id
        return ""

    def exact_variant(skin: Mapping[str, Any], pair: tuple[str, str]) -> bool:
        variants = skin.get("variants")
        if not isinstance(variants, Mapping):
            return False
        for name, item in variants.items():
            if not isinstance(item, Mapping):
                continue
            art_id = _art_digits(str(item.get("art_id") or ""))
            variant = str(item.get("art_id") or "")[-1:].upper()
            variant = variant if variant in {"G", "X"} else str(name).upper()
            if (art_id, variant) == pair:
                return True
        return False

    def find_slot(pair: tuple[str, str]) -> tuple[dict[str, Any], dict[str, Any]] | None:
        for row in roster:
            if not isinstance(row, dict):
                continue
            skins = row.get("skins")
            if not isinstance(skins, list):
                continue
            for skin in skins:
                if isinstance(skin, dict) and exact_variant(skin, pair):
                    return row, skin
        for row in roster:
            if not isinstance(row, dict):
                continue
            skins = row.get("skins")
            if not isinstance(skins, list):
                continue
            for skin in skins:
                if isinstance(skin, dict) and skin_art_id(skin) == pair[0]:
                    return row, skin
        for row in roster:
            if isinstance(row, dict) and _art_digits(str(row.get("art_id") or "")) == pair[0]:
                skins = row.get("skins")
                if not isinstance(skins, list):
                    skins = []
                    row["skins"] = skins
                skin = {
                    "skin_id": None,
                    "art_id": pair[0],
                    "label": f"角色 {pair[0]}",
                    "order": len(skins) + 1,
                    "variants": {},
                }
                skins.append(skin)
                return row, skin
        return None

    unmatched: dict[str, dict[str, dict[str, Any]]] = {}
    for pair in sorted(keys_by_pair):
        data = variant_data(pair)
        slot = find_slot(pair)
        if slot is None:
            unmatched.setdefault(pair[0], {})[pair[1]] = data
            continue
        _row, skin = slot
        variants = skin.get("variants")
        if not isinstance(variants, dict):
            variants = {}
            skin["variants"] = variants
        previous = variants.get(pair[1])
        current = dict(previous) if isinstance(previous, Mapping) else {}
        current["art_id"] = data["art_id"]
        # 立绘预制体键优先于头像键：上一代可能只有图标（新角色首次出现），
        # 官方目录给出 CharaStand 后要把它升级成真正的可下载立绘。
        if data["key"] and (
            data["prefab"] or data["image"] is not None or not current.get("key")
        ):
            current["key"] = data["key"]
        if data["image"] is not None:
            current["image"] = data["image"]
        if data["icon"] is not None:
            current["icon"] = data["icon"]
        current.setdefault("scene", None)
        variants[pair[1]] = current

    for art_id in sorted(unmatched):
        name = f"角色 {art_id}"
        roster.append({
            "id": art_id,
            "name": name,
            "art_id": art_id,
            "skins": [{
                "skin_id": None,
                "art_id": art_id,
                "label": name,
                "order": 1,
                "variants": {
                    variant: unmatched[art_id][variant]
                    for variant in ("G", "X")
                    if variant in unmatched[art_id]
                },
            }],
            "live2d": [],
            "voice": None,
        })
    return roster


_STORY_NAME_PLACEHOLDERS = frozenset({
    "?", "??", "???", "？？", "？？？", "-", "--", "n/a", "na",
    "none", "null", "undefined", "unknown", "npc", "角色",
})


def _apply_story_roster_names(
    roster: list[Any], programs: Mapping[str, bytes]
) -> list[Any]:
    """只用编译剧情名填充 roster 中的空名或「角色 <id>」占位名。

    Args:
        roster: 主数据与官方目录合并后的角色目录。
        programs: 派生目录中的剧情程序路径到 JSON 字节映射。

    Returns:
        list[Any]: 已就地补齐名字的 roster。

    复杂度:
        时间/空间 O(剧情命令数 + roster 条目数)。
    """
    names = _story_roster_name_candidates(programs)
    for row in roster:
        if not isinstance(row, dict):
            continue
        current = str(row.get("name") or "").strip()
        if current and not current.startswith("角色 "):
            continue
        art_id = _story_art_id(row.get("art_id"))
        if art_id in names:
            row["name"] = names[art_id]
    return roster


def _apply_voice_document_names(
    payloads: dict[str, bytes], roster: Sequence[Any]
) -> None:
    """把剧情回填后的角色名同步进语音文档，避免鉴赏页两处名字不一致。"""
    names = {
        str(row.get("id")): str(row.get("name") or "").strip()
        for row in roster
        if isinstance(row, Mapping)
    }
    for path, data in list(payloads.items()):
        if not path.startswith(CHARACTER_VOICE_DIR + "/"):
            continue
        try:
            document = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(document, dict):
            continue
        name = names.get(str(document.get("character_id") or ""), "")
        if name and name != document.get("name"):
            document["name"] = name
            payloads[path] = _json_bytes(document)


def _story_roster_name_candidates(programs: Mapping[str, bytes]) -> dict[str, str]:
    """从结构化剧情程序提取 art id 到角色名的候选。

    同一角色剧情里的名字（剧情 key 末尾与 art id 前六位一致）优先，因为那通常
    是该角色自己的章节。NPC 与跨作品衣装只出现在别的角色剧情里，这类名字至少
    出现两次才采用，避免一次性的别名或误写。名字末尾的 ``（NPC）`` 标注先归一；
    ``シエナ<メモリアル・ブレザー>`` 这类衣装后缀保留。

    Args:
        programs: 派生程序路径到 JSON 字节映射；非剧情 JSON 与旧格式文件会跳过。

    Returns:
        dict[str, str]: 归一化九位 art id 到确定性胜出名称的映射。

    复杂度:
        时间/空间 O(剧情命令数)。
    """
    counts: dict[str, dict[str, dict[str, Any]]] = {}
    for program_path in sorted(programs):
        if not program_path.startswith("stories/") or not program_path.lower().endswith(".json"):
            continue
        try:
            program = json.loads(programs[program_path].decode("utf-8"))
        except (AttributeError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(program, Mapping):
            continue
        story_key = str(program.get("story_key") or PurePosixPath(program_path).stem)
        if STORY_KEY_RE.fullmatch(story_key) is None:
            continue
        owner = story_key.rsplit("_", 1)[-1]
        if len(owner) < 9:
            continue
        commands = program.get("commands")
        if not isinstance(commands, list):
            continue
        for command_index, command in enumerate(commands):
            if not isinstance(command, Mapping) or str(command.get("op", "")).casefold() != "charaload":
                continue
            args = command.get("args")
            if not isinstance(args, (list, tuple)) or len(args) < 3:
                continue
            art_id = _story_art_id(args[1])
            name = _normalize_story_character_name(str(args[2] or ""))
            if not art_id or not _usable_story_character_name(name):
                continue
            same_owner = art_id[:6] == owner[:6]
            by_name = counts.setdefault(art_id, {})
            item = by_name.setdefault(
                name,
                {
                    "count": 0,
                    "same_owner": False,
                    "first_story": story_key,
                    "first_command": command_index,
                },
            )
            item["count"] += 1
            item["same_owner"] = item["same_owner"] or same_owner
            if (story_key, command_index) < (item["first_story"], item["first_command"]):
                item["first_story"] = story_key
                item["first_command"] = command_index

    winners: dict[str, str] = {}
    for art_id, by_name in counts.items():
        # 本角色剧情里出现过的名字优先；没有时只收跨角色剧情里重复出现的名字。
        own_names = {name: item for name, item in by_name.items() if item["same_owner"]}
        pool = own_names or {
            name: item for name, item in by_name.items() if item["count"] >= 2
        }
        if not pool:
            continue
        # 频次优先；同频时取首次出现的最小剧情 key，剧情内再按命令顺序稳定排序。
        winner = min(
            pool,
            key=lambda name: (
                -pool[name]["count"],
                pool[name]["first_story"],
                pool[name]["first_command"],
                name,
            ),
        )
        winners[art_id] = winner
    return winners


def _story_art_id(value: Any) -> str:
    """去掉 art id 的 G/X 变体后缀，并校验其九位数字主体。"""
    art_id = str(value or "").strip()
    if art_id[-1:].upper() in {"G", "X"}:
        art_id = art_id[:-1]
    return art_id if re.fullmatch(r"[0-9]{9}", art_id) else ""


def _normalize_story_character_name(value: str) -> str:
    """去掉剧情显示名末尾的 ``（NPC）`` 标注，保留衣装等正式后缀。"""
    name = re.sub(
        r"\s*[（(]\s*NPC\s*[）)]\s*$", "", value.strip(), flags=re.IGNORECASE
    )
    return name.strip()


def _usable_story_character_name(value: str) -> bool:
    """拒绝空名、纯括号标记与常见占位文本。"""
    name = value.strip()
    if not name or name.startswith(("<", "＜")):
        return False
    normalized = name.casefold()
    return normalized not in _STORY_NAME_PLACEHOLDERS and not re.fullmatch(
        r"角色\s*[0-9]*", name
    )


def _voice_entries(entries: list[Any], root: Path) -> dict[str, Any]:
    """按九位立绘 id 收集本代可播放的角色语音条目。

    ACB 的音频流没有导出成功时条目不算可用：与其给角色一份点不响的列表，
    不如让界面明确显示「本代未收录语音」。
    """
    voices: dict[str, Any] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "voice":
            continue
        key = str(_value(entry, "key", ""))
        matched = CHARACTER_VOICE_FILE_RE.search(PurePosixPath(key.replace("\\", "/")).name)
        if matched is None:
            continue
        if not _usable_material(entry, root, frozenset({"audio"})):
            continue
        voices.setdefault(matched.group(1), entry)
    return voices


def _voice_cues(entry: Any, root: Path) -> list[dict[str, str]]:
    """把一个角色语音条目整理成按组排序的 cue 列表。

    ACB 导出的每条音轨一个文件，文件名就是 cue 名。这里按分组规则补中文标签；
    分组顺序与显示名沿用 :data:`CHARACTER_VOICE_GROUPS`，同名 cue 只留第一条。
    """
    found: dict[str, str] = {}
    for file_record in _entry_files(entry):
        if _value(file_record, "role", "") != "audio":
            continue
        relative = _value(file_record, "path", "")
        path = _safe_generation_path(root, relative)
        if path is None or not path.is_file():
            continue
        code = PurePosixPath(str(relative)).stem
        if code:
            found.setdefault(code, str(relative))
    labels = dict(CHARACTER_VOICE_GROUPS)
    cues: list[dict[str, str]] = []
    for code in found:
        group = _voice_group(code)
        cues.append({
            "code": code,
            "label": _voice_label(code),
            "group": group,
            "group_label": labels[group],
            "path": found[code],
        })
    cues.sort(key=lambda item: (CHARACTER_VOICE_GROUP_IDS[item["group"]], item["code"]))
    return cues


def _voice_group(code: str) -> str:
    """按 cue 名前缀归组；未登记的归日常。"""
    lowered = code.casefold()
    for group, prefixes in CHARACTER_VOICE_GROUP_RULES:
        if lowered.startswith(prefixes):
            return group
    return "daily"


def _voice_label(code: str) -> str:
    """把 cue 名换成中文标签；新 cue 先按前缀拼序号，再退回原名。"""
    label = CHARACTER_VOICE_LABELS.get(code)
    if label is not None:
        return label
    matched = re.fullmatch(r"(.+?)_([0-9]+)", code)
    if matched is not None:
        prefix = CHARACTER_VOICE_PREFIX_LABELS.get(matched.group(1))
        if prefix is not None:
            return f"{prefix} {int(matched.group(2))}"
    return code


def _models_by_art(live2d_models: dict[str, str]) -> dict[str, list[dict[str, str]]]:
    """把 Live2D 模型按九位立绘 id 归组。

    模型 id 形如 ``l2d_<九位立绘 id><两位序号>``，例如
    ``l2d_10040100012``；同一个立绘可能有多套动作版本，全部列出供界面切换。
    """
    grouped: dict[str, list[dict[str, str]]] = {}
    for model_id, path in live2d_models.items():
        matched = re.fullmatch(r"l2d_([0-9]{9})[0-9]+", model_id)
        if matched is None:
            continue
        grouped.setdefault(matched.group(1), []).append({"id": model_id, "path": path})
    for items in grouped.values():
        items.sort(key=lambda item: item["id"])
    return grouped


def _click_payload(document: Any, by_name: dict[str, str]) -> dict[str, Any] | None:
    """把点击特效里的落盘名换成代际路径。

    特效是装饰：贴图对不上或参数不是有限数时只丢那一层；全部丢掉就返回
    ``None``，播放层照常出剧情窗口，只是没有粒子。

    Args:
        document: 导出阶段的窗口文档。
        by_name: 落盘名到代际内路径的映射。

    Returns:
        dict | None: 可直接加载的特效参数；没有可用层时返回 ``None``。

    复杂度:
        时间 O(层数)，空间 O(层数)。
    """
    click = _value(document, "click", None)
    if not isinstance(click, dict):
        return None
    duration = _value(click, "duration", 0)
    pixels = _value(click, "pixelsPerUnit", 0)
    numbers = (duration, pixels)
    if any(
        isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item)
        for item in numbers
    ):
        return None
    if float(duration) <= 0 or float(pixels) <= 0:
        return None
    layers: list[dict[str, Any]] = []
    for layer in _value(click, "layers", []) or []:
        if not isinstance(layer, dict):
            continue
        file_name = str(layer.get("file", ""))
        if file_name not in by_name:
            continue
        values = [layer.get(key) for key in ("delay", "lifetime", "size", "scale", "rotation", "count")]
        if any(
            isinstance(item, bool)
            or not isinstance(item, (int, float))
            or not math.isfinite(item)
            for item in values
        ):
            continue
        layers.append({**layer, "file": by_name[file_name]})
    if not layers:
        return None
    return {"duration": float(duration), "pixelsPerUnit": float(pixels), "layers": layers}


def _window_payload(
    entries: list[Any], root: Path, identity: dict[str, Any]
) -> tuple[dict[str, bytes], str | None]:
    """把导出的窗口文档换成代际内路径，供播放层直接加载。

    导出阶段只写落盘名（``image-<摘要>.png``、``font-<摘要>-fill.png``），因为
    写入器到落盘时才分配 ``assets/<kind>/<摘要>/<name>``。这里按条目里的文件名
    对照真实路径改写，并补上代际身份；文档缺失或有引用对不上时返回 ``None``，
    播放层退回 CSS 文本框，不假装有原生窗口。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 已校验的代际身份。

    Returns:
        tuple: ``(派生文件表, 窗口文档路径或 None)``。

    复杂度:
        时间 O(窗口文档大小 + 条目文件数)，空间 O(窗口文档大小)。
    """
    entry = next(
        (item for item in entries if str(_value(item, "key", "")) == UI_SCENE_KEY), None
    )
    if entry is None or not _usable_material(entry, root, frozenset({"scene"})):
        return {}, None
    document: dict[str, Any] | None = None
    by_name: dict[str, str] = {}
    for file_record in _entry_files(entry):
        role = str(_value(file_record, "role", ""))
        relative = str(_value(file_record, "path", ""))
        path = _safe_generation_path(root, relative)
        if path is None or not path.is_file():
            continue
        by_name[PurePosixPath(relative).name] = relative
        if role == "scene" and PurePosixPath(relative).name == WINDOW_DOCUMENT:
            try:
                document = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                return {}, None
    if document is None:
        return {}, None
    views = _value(document, "views", {})
    if not isinstance(views, dict):
        return {}, None

    def rewrite_rows(rows: Any) -> list[dict[str, Any]] | None:
        """把一屏节点里的落盘名换成代际路径；引用对不上时返回 ``None``。"""
        if not isinstance(rows, list) or not rows:
            return None
        result: list[dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, dict):
                return None
            item = dict(row)
            image = item.get("image")
            if isinstance(image, dict):
                name = str(image.get("file", ""))
                if name not in by_name:
                    return None
                item["image"] = {**image, "file": by_name[name]}
            result.append(item)
        return result

    rewritten: dict[str, list[dict[str, Any]]] = {}
    for name in WINDOW_VIEWS:
        rows = rewrite_rows(views.get(name))
        if rows:
            rewritten[name] = rows
    # 对话框是播放器的骨架；它缺文件时整份文档作废，退回 CSS 文本框。
    # 菜单/弹窗缺视图只影响对应入口，旧代际只有对话框也能继续播。
    if "message" not in rewritten:
        return {}, None
    fonts: dict[str, Any] = {}
    for name, font in (_value(document, "fonts", {}) or {}).items():
        if not isinstance(font, dict):
            return {}, None
        masks: dict[str, str] = {}
        for field in ("fill", "outline"):
            file_name = str(font.get(field, ""))
            if file_name not in by_name:
                return {}, None
            masks[field] = by_name[file_name]
        fonts[name] = {**font, **masks}
    if not fonts:
        return {}, None
    title = _value(document, "title", None)
    if not isinstance(title, dict) or not isinstance(title.get("text"), dict):
        title = None
    background = _value(document, "background", {})
    if not isinstance(background, dict) or not isinstance(background.get("size"), list):
        background = {"size": [2744.0, 2744.0]}
    click = _click_payload(document, by_name)
    payload = {
        "schema": identity["schema"],
        "game": identity["game"],
        "generation": identity["generation"],
        "source": identity["source"],
        "source_mode": identity["source_mode"],
        "format": _value(document, "format", ""),
        "version": _value(document, "version", 0),
        "frame": _value(document, "frame", {}),
        "messageHeight": _value(document, "messageHeight", 0),
        "views": rewritten,
        "fonts": fonts,
        "title": title,
        "background": background,
        "click": click,
        # 缺失视图（多为弹窗预制体没下全）带进派生文档，播放层据此禁用入口，
        # 而不是弹出一个空窗。
        "missing": [str(name) for name in (_value(document, "missing", []) or [])],
    }
    path = "ui/window.json"
    return {path: _json_bytes(payload)}, path


def _live2d_models(
    entries: list[Any], root: Path, identity: dict[str, Any]
) -> tuple[dict[str, bytes], dict[str, str]]:
    """为已导出的 Live2D 模型生成派生文档。

    导出阶段的文件名只在本条目内有意义（多个模型都叫 ``model.moc3``），这里
    按条目文件表换成代际内真实路径，并补上代际身份。缺 moc3、缺贴图或缺演出
    文档时跳过：播放层宁可退回静态立绘，也不加载半套模型。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 已校验的代际身份。

    Returns:
        tuple: ``(派生文件表, 模型 id 到派生文档路径)``。

    复杂度:
        时间 O(Live2D 条目数 × 文件数)，空间 O(模型数)。
    """
    payloads: dict[str, bytes] = {}
    by_id: dict[str, str] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "live2d":
            continue
        key = str(_value(entry, "key", ""))
        if not key or not _usable_material(entry, root, frozenset({"model"})):
            continue
        files: dict[str, str] = {}
        for file_record in _entry_files(entry):
            relative = _value(file_record, "path", "")
            name = PurePosixPath(str(relative)).name
            path = _safe_generation_path(root, relative)
            if path is None or not path.is_file():
                continue
            files.setdefault(name, str(relative))
        moc = files.get("model.moc3")
        performance = files.get("performance.json")
        if moc is None or performance is None:
            continue
        textures = [
            files[name] for name in sorted(files)
            if name.startswith("texture_") and name.endswith(".png")
        ]
        if not textures:
            continue
        model_id = PurePosixPath(key).name.rsplit(".", 1)[0]
        document: dict[str, Any] = {
            "schema": identity["schema"],
            "game": identity["game"],
            "generation": identity["generation"],
            "source": identity["source"],
            "source_mode": identity["source_mode"],
            "format": "dotabyss-live2d",
            "version": 1,
            "model": model_id,
            "moc": moc,
            "textures": textures,
            "performance": performance,
            "materials": files.get("materials.json"),
            "grabMask": files.get("GrabMask.png"),
        }
        relative_doc = f"{LIVE2D_DIR}/{model_id}.json"
        payloads[relative_doc] = _json_bytes(document)
        by_id[model_id] = relative_doc
    return payloads, dict(sorted(by_id.items()))


def _effect_id(key: str) -> str | None:
    """把特效资源键换成命令里的相对路径。

    路径相对 ``EFFECT_ROOT``，与脚本引用保持同一种写法：
    ``Effects/Novel/...``、``Effects/Goreinu/...``、``Novel/VariantEffect/...``。
    播放层不需要知道资源键的完整前缀，编译期只按这段路径查派生文档。

    Args:
        key: 代际索引里的资源键。

    Returns:
        str | None: 去掉公共前缀与 ``.prefab`` 后的路径；键不在 ``EFFECT_ROOT``
            下时为 ``None``。
    """
    lowered = key.lower()
    if not lowered.endswith(".prefab"):
        return None
    if lowered.startswith(EFFECT_ROOT.lower()):
        return key[len(EFFECT_ROOT):-len(".prefab")]
    return None


def _effect_aliases(canonical: str, document_effect: str) -> set[str]:
    """列出同一特效在脚本里可能出现过的所有写法。

    ``prefabloadui``/``prefabshowall`` 省略 ``Effects/Novel``，
    旧代际的导出文档只存短路径，Spine 技能特效在脚本里写
    ``Spine/Chara/<unit>/Skill/Prefabs/<名>`` 而资源实际是
    ``Novel/VariantEffect/<unit>/<名>``。这些差异都在编译期抹平，
    播放层只认一张表。

    Args:
        canonical: 相对 ``EFFECT_ROOT`` 的规范路径。
        document_effect: 导出文档里记录的 ``effect`` 字段。

    Returns:
        set[str]: 需要登记为别名的路径（大小写由调用方统一处理）。
    """
    aliases = {canonical}
    if document_effect:
        aliases.add(document_effect)
    lowered = canonical.casefold()
    for prefix in ("effects/novel/", "novel/varianteffect/", "effects/"):
        if lowered.startswith(prefix):
            aliases.add(canonical[len(prefix):])
            break
    if lowered.startswith("novel/varianteffect/"):
        suffix = canonical[len("Novel/VariantEffect/"):]
        unit, _, name = suffix.partition("/")
        if name and unit.casefold().startswith("unit"):
            aliases.add(f"Spine/Chara/{unit}/Skill/Prefabs/{name}")
    return aliases


def _effects_payload(
    entries: list[Any], root: Path, identity: dict[str, Any]
) -> tuple[dict[str, bytes], dict[str, str]]:
    """为已导出的演出特效生成派生文档。

    导出阶段的贴图字段只是条目内的落盘名（``image-<摘要>.png``），这里按条目
    文件表换成代际内真实路径，并补上代际身份。缺贴图的层直接丢掉。层原本非空、
    丢完一层不剩时整份特效跳过：与其在舞台上画一片空白，不如让编译阶段记成
    缺件。相反，导出器本来就没有层（纯网格预制体或粒子全默认不发射）时保留
    空文档，让引用它的剧情在编译期能查到记录，而不是误报缺件。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 已校验的代际身份。

    Returns:
        tuple: ``(派生文件表, 小写特效路径到派生文档路径)``。

    复杂度:
        时间 O(特效条目数 × 层数)，空间 O(特效文档总大小)。
    """
    payloads: dict[str, bytes] = {}
    by_effect: dict[str, str] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) != "effect":
            continue
        key = str(_value(entry, "key", ""))
        if _effect_id(key) is None:
            continue
        if not _usable_material(entry, root, frozenset({"effect"})):
            continue
        files: dict[str, str] = {}
        document: dict[str, Any] | None = None
        for file_record in _entry_files(entry):
            role = str(_value(file_record, "role", ""))
            relative = str(_value(file_record, "path", ""))
            path = _safe_generation_path(root, relative)
            if path is None or not path.is_file():
                continue
            files.setdefault(PurePosixPath(relative).name, relative)
            if role != "effect" or document is not None:
                continue
            try:
                candidate = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                continue
            if isinstance(candidate, dict):
                document = candidate
        if document is None:
            continue
        if _value(document, "format", "") != EFFECT_FORMAT:
            continue
        if _value(document, "version", 0) != EFFECT_VERSION:
            continue
        raw_layers = _value(document, "layers", [])
        if not isinstance(raw_layers, list):
            continue
        layers: list[dict[str, Any]] = []
        for layer in raw_layers:
            if not isinstance(layer, dict):
                continue
            file_name = str(layer.get("file", ""))
            relative = files.get(file_name)
            if relative is None:
                continue
            layers.append({**layer, "file": relative})
        if not layers and raw_layers:
            # 层存在但贴图全没落盘：按缺件跳过，避免在舞台上画空白；
            # 而 raw_layers 本来就是空列表时，保留文档（见函数说明）。
            continue
        effect = str(_effect_id(key) or _value(document, "effect", "") or "")
        document_effect = str(_value(document, "effect", "") or "")
        payload = {
            "schema": identity["schema"],
            "game": identity["game"],
            "generation": identity["generation"],
            "source": identity["source"],
            "source_mode": identity["source_mode"],
            "format": EFFECT_FORMAT,
            "version": EFFECT_VERSION,
            "effect": effect,
            "pixelsPerUnit": _value(document, "pixelsPerUnit", 108.0),
            "playable": bool(layers),
            "layers": layers,
        }
        # 文档名取路径摘要：同一个特效跨代际路径稳定，且不会把斜杠带进文件名。
        digest = hashlib.sha256(effect.casefold().encode("utf-8")).hexdigest()[:16]
        relative_doc = f"{EFFECT_DIR}/{digest}.json"
        payloads[relative_doc] = _json_bytes(payload)
        for alias in _effect_aliases(effect, document_effect):
            by_effect[alias.casefold()] = relative_doc
    return payloads, dict(sorted(by_effect.items()))


def _material_catalog(entries: list[Any]) -> dict[str, list[tuple[str, str, str, Any]]]:
    """按 kind 预建图片条目索引，供剧情编译反复查找。

    每条素材引用都要在索引里找唯一条目；若对 5 千个索引项逐个 ``is_file()``，
    一次采集会被拖到几十分钟。这里只做一次字符串归类，文件可用性留到命中后
    再确认。

    Args:
        entries: 代际索引条目。

    Returns:
        dict[str, list[tuple[str, str, str, Any]]]: kind 到
        ``(小写键, 小写文件名, 小写词干, 条目)`` 的列表。

    复杂度:
        时间 O(条目数)，空间 O(图片条目数)。
    """
    catalog: dict[str, list[tuple[str, str, str, Any]]] = {}
    for entry in entries:
        kind = str(_value(entry, "kind", ""))
        key = str(_value(entry, "key", ""))
        if not kind or not key:
            continue
        name = PurePosixPath(key.replace("\\", "/")).name.casefold()
        catalog.setdefault(kind, []).append(
            (key.casefold(), name, name.rsplit(".", 1)[0], entry)
        )
    return catalog


def _prune_stale_roster_assets(
    payloads: dict[str, bytes], root: Path
) -> dict[str, bytes]:
    """清掉 roster 变体里在活树上已经不存在的头像、立绘与分层场景路径。

    目录会沿用上一代的图标与立绘路径：旧代际回收把原文件删掉、或索引换了
    内容寻址路径之后，这些路径会 404，角色卡只剩破图，资源状态却仍显示齐全。
    写目录前按当前活树逐个复核：文件不在就清空该字段（保留 ``key`` 作为下载
    入口），观看层据此回退到立绘、索引头像或占位，不再请求确定不存在的地址。

    Args:
        payloads: 派生文件映射，其中 ``catalog.json`` 是待写出的目录。
        root: 当前游戏活树根，图片在根下，分层场景在其 ``derived/`` 下。

    Returns:
        dict[str, bytes]: 清掉死路径后的派生映射；没有变化时原样返回。

    复杂度:
        时间 O(roster 变体数 × 路径解析 + 命中路径的 stat)，空间 O(目录大小)。
    """
    raw = payloads.get("catalog.json")
    if raw is None:
        return payloads
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (AttributeError, UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return payloads
    if not isinstance(doc, dict):
        return payloads
    roster = doc.get("roster")
    if not isinstance(roster, list):
        return payloads

    def present(relative: Any, *, under_derived: bool = False) -> bool:
        if not isinstance(relative, str) or not relative:
            return False
        target = f"derived/{relative}" if under_derived else relative
        path = _safe_generation_path(root, target)
        return path is not None and path.is_file()

    changed = False
    for row in roster:
        if not isinstance(row, Mapping):
            continue
        skins = row.get("skins")
        if not isinstance(skins, list):
            continue
        for skin in skins:
            variants = skin.get("variants") if isinstance(skin, Mapping) else None
            if not isinstance(variants, Mapping):
                continue
            for variant in variants.values():
                if not isinstance(variant, dict):
                    continue
                for field in ("icon", "image"):
                    value = variant.get(field)
                    if value is not None and not present(value):
                        variant[field] = None
                        changed = True
                scene = variant.get("scene")
                if scene is not None and not present(scene, under_derived=True):
                    variant["scene"] = None
                    changed = True
    if not changed:
        return payloads
    return {**payloads, "catalog.json": _json_bytes(doc)}


def _dedupe_catalog_characters(payloads: dict[str, bytes]) -> dict[str, bytes]:
    """目录里同名角色只留一行；合并旧代际后仍可能带回重复行。

    Args:
        payloads: 派生相对路径到字节。

    Returns:
        dict[str, bytes]: 去重后的派生映射；没有重复时原样返回。

    复杂度:
        时间 O(目录大小)，空间 O(目录大小)。
    """
    raw = payloads.get("catalog.json")
    if raw is None:
        return payloads
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return payloads
    rows = doc.get("characters") if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        return payloads
    characters = {
        str(row.get("id")): row
        for row in rows
        if isinstance(row, Mapping) and row.get("id") is not None
    }
    referenced = {
        str(row.get("character_id"))
        for row in doc.get("stories") or []
        if isinstance(row, Mapping) and row.get("character_id")
    }
    aliases = _character_merge_aliases(characters, referenced)
    if not aliases:
        return payloads
    merged = _merge_duplicate_characters(characters, referenced)
    doc["characters"] = [merged[key] for key in sorted(merged)]
    _remap_story_characters(doc.get("stories") or [], aliases)
    return {**payloads, "catalog.json": _json_bytes(doc)}


def _attach_orphan_character_stories(
    stories: list[dict[str, Any]], characters: dict[str, dict[str, str]],
) -> None:
    """把角色剧情里缺归属的条目按 key 前九位挂回已声明的同族角色。

    官方脚本有时只有章节标题、没有 ``charaload``，元数据解析不出角色名，
    但 ``hmr``/``hmn``/``men`` 的 key 前九位仍是角色 art id。这里仅在已有
    同 id 或同家族基 id 的角色行时补归属，避免凭空造出缺立绘的角色。

    Args:
        stories: 目录剧情行（原地修改）。
        characters: 已收集的角色 id 到目录行。

    复杂度:
        时间 O(剧情数)，空间 O(1)。
    """
    for row in stories:
        if not isinstance(row, dict) or row.get("character_id"):
            continue
        key = str(row.get("key") or "")
        matched = _SCRIPT_OWNER_RE.fullmatch(key)
        if matched is None:
            continue
        owner_art = matched.group(1)
        candidate = owner_art if owner_art in characters else None
        if candidate is None and len(owner_art) == 9 and not owner_art.endswith("000"):
            base = owner_art[:-3] + "000"
            if base in characters:
                candidate = base
        if candidate is not None:
            row["character_id"] = candidate


def _character_art_family(row: Mapping[str, Any]) -> str:
    """返回角色行所属的立绘家族，无法判断时为空串。

    九位 art id 的立绘家族按前六位归并到基础号（末三位 000）；七位主数据
    角色行从立绘键取 art id。不同家族即使同名也是两套衣装角色，不能互相
    合并，否则剧情会被改挂到另一个角色名下。
    """
    for value in (row.get("id"), row.get("portrait_key")):
        matched = re.search(r"(?<!\d)([0-9]{9})(?!\d)", str(value or ""))
        if matched is not None:
            return matched.group(1)[:6] + "000"
    return ""


def _apply_story_character_names(
    characters: dict[str, dict[str, str]], names: Mapping[str, str],
) -> None:
    """用剧情里频次胜出的角色名修正被日常脚本写短的显示名。

    同一衣装角色的不同脚本可能给出不同名字：角色剧情写完整名，日常脚本只写
    基础名。逐个剧情覆盖角色行会让后者盖掉前者；这里只在胜出名比当前名更
    具体（当前名为空、占位或以胜出名为后缀）时替换。
    """
    for row in characters.values():
        current = str(row.get("name") or "").strip()
        art = _art_digits(str(row.get("id") or "")) or _art_digits(
            str(row.get("portrait_key") or "")
        )
        winner = names.get(art)
        if not winner or not winner.strip():
            continue
        if not current or current.startswith("角色 ") or (
            winner != current and winner.endswith(current)
        ):
            row["name"] = winner


def _character_merge_aliases(
    characters: dict[str, dict[str, str]], referenced: set[str],
) -> dict[str, str]:
    """返回同名角色合并时被移除 id 到保留 id 的映射。

    同名只按同一立绘家族合并；不同家族的同名角色（例如衣装角色与基础角色
    共用基础名）保持两行，剧情引用也不改写。

    Args:
        characters: 角色 id 到目录行。
        referenced: 剧情里引用过的角色 id。

    Returns:
        dict: 被合并掉的 id 到保留 id 的映射；没有重复时为空。

    复杂度:
        时间 O(角色数)，空间 O(角色数)。
    """
    groups: dict[tuple[str, str], list[str]] = {}
    for key, row in characters.items():
        family = _character_art_family(row)
        groups.setdefault((str(row.get("name") or ""), family), []).append(key)
    if all(len(keys) == 1 for keys in groups.values()):
        return {}

    def rank(key: str) -> tuple[bool, bool]:
        row = characters[key]
        return (
            key in referenced,
            not str(row.get("portrait_key") or "").startswith("missing/"),
        )

    aliases: dict[str, str] = {}
    for keys in groups.values():
        if len(keys) <= 1:
            continue
        best = max(keys, key=rank)
        for key in keys:
            if key != best:
                aliases[key] = best
    return aliases


def _remap_story_characters(
    stories: list[dict[str, Any]], aliases: dict[str, str],
) -> None:
    """把剧情里指向已合并角色的 id 改到保留的同名角色。

    Args:
        stories: 目录剧情行（原地修改）。
        aliases: 被合并 id 到保留 id 的映射。

    复杂度:
        时间 O(剧情数)，空间 O(1)。
    """
    if not aliases:
        return
    for row in stories:
        if not isinstance(row, dict):
            continue
        character_id = str(row.get("character_id") or "")
        target = aliases.get(character_id)
        if target is not None:
            row["character_id"] = target


def _merge_duplicate_characters(
    characters: dict[str, dict[str, str]], referenced: set[str],
) -> dict[str, dict[str, str]]:
    """同名角色只留一行，优先剧情引用的、其次立绘可用的。

    Args:
        characters: 角色 id 到目录行。
        referenced: 剧情里引用过的角色 id。

    Returns:
        dict: 合并后的角色目录；没有同名重复时原样返回。

    复杂度:
        时间 O(角色数)，空间 O(角色数)。
    """
    aliases = _character_merge_aliases(characters, referenced)
    if not aliases:
        return characters
    return {key: row for key, row in characters.items() if key not in aliases}


def _find_material_key(
    entries: list[Any],
    root: Path,
    reference: str,
    kinds: set[str],
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
) -> str | None:
    """按完整 key 或素材 id 找到唯一且可用的图片条目。

    Args:
        entries: 代际索引条目。
        root: 代际根目录。
        reference: 剧情里的素材引用。
        kinds: 允许的资源类别。
        catalog: 预建索引；缺省时现建，供单次调用使用。

    Returns:
        str | None: 唯一可用条目的键；没有或歧义时返回 ``None``。
    """
    normalized = reference.strip().replace("\\", "/").casefold()
    basename = PurePosixPath(normalized).name
    stem = basename.rsplit(".", 1)[0]
    index = catalog if catalog is not None else _material_catalog(entries)
    exact: list[Any] = []
    fuzzy: list[Any] = []
    for kind in kinds:
        for key, _name, candidate_stem, entry in index.get(kind, ()):
            if key == normalized:
                exact.append(entry)
            elif stem and (candidate_stem == stem or stem in candidate_stem):
                fuzzy.append(entry)
    exact = [entry for entry in exact if _usable_material(entry, root, IMAGE_ROLES)]
    fuzzy = [entry for entry in fuzzy if _usable_material(entry, root, IMAGE_ROLES)]
    matches = exact or fuzzy
    if len(matches) > 1 and not exact:
        # 同一素材常有 G/X 两个立绘变体，模糊匹配会同时命中：
        # 常规 G 变体只有一个时优先它，否则两个候选互相抵消，
        # 角色被当成没有立绘。
        preferred = [
            entry for entry in matches
            if PurePosixPath(str(_value(entry, "key", ""))).stem.endswith("G")
        ]
        if len(preferred) == 1:
            matches = preferred
    if len(matches) != 1:
        return None
    return str(_value(matches[0], "key", ""))


def _material_path(
    entries: list[Any],
    root: Path,
    key: str,
    roles: frozenset[str],
    by_key: dict[str, Any] | None = None,
) -> str | None:
    """按资源键取一条已落盘文件的代际相对路径。

    命令流直接携带路径，播放层拼地址时不再二次查索引；同一键下有多份文件时
    （立绘的分层图与场景声明）按调用方给的角色挑第一份。

    Args:
        entries: 代际索引条目。
        root: 代际根目录，用来确认文件真实存在。
        key: 索引里的资源键。
        roles: 可接受的文件角色。
        by_key: 键到条目的映射；缺省时线性查找。

    Returns:
        str | None: 代际相对路径；键不存在、条目不完整或没有可用文件时返回 ``None``。
    """
    if by_key is not None:
        entry = by_key.get(key)
        candidates = [entry] if entry is not None else []
    else:
        candidates = [entry for entry in entries if str(_value(entry, "key", "")) == key]
    for entry in candidates:
        if not _usable_material(entry, root, roles):
            continue
        for file_record in _entry_files(entry):
            if _value(file_record, "role", "") not in roles:
                continue
            path = _value(file_record, "path", "")
            if isinstance(path, str) and _safe_generation_path(root, path) is not None:
                return path
    return None


def _spine_file_paths(entry: Any, root: Path) -> dict[str, Any] | None:
    """返回字节数有效的 Spine skeleton、atlas 与全部贴图相对路径。"""
    if entry is None or not _value(entry, "complete", False):
        return None
    if _value(entry, "closure_issues", []):
        return None
    found: dict[str, list[str]] = {"skel": [], "atlas": [], "texture": []}
    for file_record in _entry_files(entry):
        role = str(_value(file_record, "role", ""))
        if role not in found:
            continue
        relative = _value(file_record, "path", None)
        path = _safe_generation_path(root, relative)
        expected_size = _value(file_record, "bytes", None)
        if (
            path is None
            or not path.is_file()
            or not isinstance(expected_size, int)
            or isinstance(expected_size, bool)
            or expected_size < 0
        ):
            return None
        try:
            if path.stat().st_size != expected_size:
                return None
        except OSError:
            return None
        found[role].append(relative)
    if len(found["skel"]) != 1 or len(found["atlas"]) != 1 or not found["texture"]:
        return None
    return {
        "skel": found["skel"][0],
        "atlas": found["atlas"][0],
        "images": found["texture"],
    }


def _usable_spine_material(
    entries: list[Any],
    root: Path,
    reference: str,
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
    by_key: dict[str, Any] | None = None,
) -> tuple[str | None, dict[str, Any] | None]:
    """查找并校验可用于剧情角色的完整 Spine 文件组。"""
    key = _find_material_key(entries, root, reference, {"spine"}, catalog)
    if key is None:
        return None, None
    indexed = by_key if by_key is not None else {
        str(_value(entry, "key", "")): entry for entry in entries
    }
    files = _spine_file_paths(indexed.get(key), root)
    return (key, files) if files is not None else (None, None)


def _audio_index(entries: list[Any]) -> dict[str, str]:
    """把音频条目的音频文件整理成 cue 名到代际相对路径的表。

    一个 ACB 导出多条音频文件，落盘名就是 cue 名；剧情脚本只用 cue 名引用
    音效、BGM、语音与背景语音，所以这里按 kind 收集这几类条目，用文件名主干
    做键。

    Args:
        entries: 代际索引条目。

    Returns:
        dict[str, str]: cue 名到相对路径；同名只保留首条，不覆盖。

    复杂度:
        时间 O(条目数 + 文件记录数)，空间 O(音频条数)。
    """
    index: dict[str, str] = {}
    for entry in entries:
        if str(_value(entry, "kind", "")) not in AUDIO_ENTRY_KINDS:
            continue
        # 角色语音的 cue 是 ``obtain`` 这类通用名，只服务角色鉴赏；
        # 混进剧情 cue 表会让同名音效被它顶掉。
        if CHARACTER_VOICE_MARKER in str(_value(entry, "key", "")).lower():
            continue
        for file_record in _entry_files(entry):
            if _value(file_record, "role", "") != "audio":
                continue
            path = str(_value(file_record, "path", ""))
            if not path:
                continue
            cue = PurePosixPath(path).stem
            if cue:
                index.setdefault(cue, path)
    return index


def _audio_path(audio: dict[str, str] | None, cue: str) -> str | None:
    """按剧本 cue 名查音频路径，直接键不存在时再试 :data:`AUDIO_CUE_ALIASES`。

    别名在编译期解析成真实 cue 的路径，播放层与派生目录里只出现官方 ACB
    的 cue 名。真实 cue 已经导出时以真实条目为准，别名不覆盖它。

    Args:
        audio: cue 名到代际相对路径的表；``None`` 表示本代没有音频。
        cue: 剧本里写的 cue 名。

    Returns:
        str | None: 代际相对路径；直接键与别名目标都查不到时返回 ``None``。
    """
    if not cue:
        return None
    path = (audio or {}).get(cue)
    if path:
        return path
    alias = AUDIO_CUE_ALIASES.get(cue)
    if alias is None:
        return None
    return (audio or {}).get(alias)


def _read_story_script(entry: Any, root: Path) -> tuple[str | None, str | None]:
    """读取且校验剧情条目的唯一 UTF-8 text 文件。"""
    if not _value(entry, "complete", False):
        return None, "剧情脚本依赖未完整"
    if _value(entry, "closure_issues", []):
        return None, "剧情脚本 bundle 依赖未解决"
    candidates: list[tuple[Path, Any]] = []
    for file_record in _entry_files(entry):
        if _value(file_record, "role", "") != "text":
            continue
        path = _safe_generation_path(root, _value(file_record, "path", None))
        if path is not None and path.is_file():
            candidates.append((path, file_record))
    if not candidates:
        return None, "缺少剧情脚本素材"
    if len(candidates) != 1:
        return None, "剧情脚本素材存在歧义"
    path, file_record = candidates[0]
    raw = path.read_bytes()
    expected_size = _value(file_record, "bytes", None)
    expected_hash = _value(file_record, "sha256", "")
    # 增量观看清单只保留文件路径,字节数记 0、摘要留空;这类条目跳过完整性
    # 校验,但仍要求文件真实存在。
    if isinstance(expected_size, int) and expected_size > 0 and len(raw) != expected_size:
        return None, "剧情脚本文件大小与索引不一致"
    if expected_hash and hashlib.sha256(raw).hexdigest() != expected_hash:
        return None, "剧情脚本 SHA-256 与索引不一致"
    try:
        return raw.decode("utf-8-sig"), None
    except UnicodeDecodeError:
        return None, "剧情脚本不是有效 UTF-8"


def _compile_commands(
    lines: list[str],
    entries: list[Any],
    root: Path,
    master: MasterData,
    audio: dict[str, str] | None,
    labels: dict[str, int],
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
    portrait_scenes: Mapping[str, str] | None = None,
    live2d: Mapping[str, str] | None = None,
    effects: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """把脚本编译成按源顺序排列的命令流。

    与事件流的区别：事件流只保留当前播放器画得出的画面，命令流保留每一行的
    ``op``/``args`` 与源序号，等待、异步、对白序号和资源引用都在这里定好。
    播放层据此实现跳过、回看与延迟演出，不必再猜原始脚本。未列进
    :data:`SUPPORTED_COMMANDS` 的命令仍保留，只记进 ``ignored``。

    Args:
        lines: 脚本按行拆分后的文本。
        entries: 代际索引条目，用来把素材引用解析成代际相对路径。
        root: 代际根目录，用来确认文件真实存在。
        master: 主数据，用来补角色显示名。
        audio: cue 名到音频路径的表；``None`` 表示本代没有音效。
        labels: 标签名到行号的表，用于校验 ``labeljump``。
        catalog: 预建素材索引；缺省时按需现建。
        portrait_scenes: 立绘资源键到派生场景路径的表；缺省表示本代没有分层图。
        live2d: 模型 id 到派生文档路径的表；``l2dshow`` 据此判断动态 CG 是否存在。
        effects: 小写特效路径到派生文档路径的表；``prefabloadui``/``prefabshowall``
            据此判断演出特效是否存在。

    Returns:
        dict: ``commands``、``actors``、``dialogue``、``missing``、``warnings``、
        ``ignored`` 六个字段。

    复杂度:
        时间 O(行数 + 素材引用查找)，空间 O(命令数 + 角色数)。
    """
    commands: list[dict[str, Any]] = []
    actors: dict[str, dict[str, Any]] = {}
    missing: set[str] = set()
    warnings: set[str] = set()
    ignored: dict[str, int] = {}
    dialogue = 0
    # 整类素材还没接进采集时不逐条报缺件：那是「这一类还没采」，不是这一章坏了。
    # 单条缺件只在同类已经有导出条目时才报，避免每章几十条同质提示。
    present_kinds = {str(_value(entry, "kind", "")) for entry in entries}
    # 语音 bank 按「角色 × 剧情」各一套，cue 名是 ``vc_<剧情号>_<序号>_<段>``。
    # 只补了部分 bank 时，没补的那几套不该给每一章都挂一串缺件。
    voice_banks = {
        "_".join(cue.split("_")[:2])
        for cue in (audio or {})
        if cue.startswith("vc_")
    }
    by_key = {str(_value(entry, "key", "")): entry for entry in entries}

    def resolve(reference: str, kinds: set[str]) -> tuple[str | None, str | None]:
        """按素材引用找键与贴图相对路径；找不到时两个都返回 ``None``。"""
        if not reference:
            return None, None
        key = _find_material_key(entries, root, reference, kinds, catalog)
        if key is None:
            return None, None
        return key, _material_path(entries, root, key, frozenset({"texture"}), by_key)

    def register_actor(slot: str, art_id: str, name: str) -> None:
        """把一次立绘载入写进角色表；缺图也保留槽位与显示名。"""
        if not slot:
            return
        spec: dict[str, Any] = {"id": art_id, "name": name or _character_name_for_art(master, art_id)}
        key, path = resolve(art_id, {"charastand"})
        spine_selected = False
        if key is None:
            spine_key, spine_files = _usable_spine_material(
                entries, root, art_id, catalog, by_key
            )
            if spine_key is not None and spine_files is not None:
                key = spine_key
                spec["resource_key"] = spine_key
                spec["spine"] = spine_files
                spine_selected = True
        if key is not None:
            if not spine_selected:
                spec["resource_key"] = key
                scene = (portrait_scenes or {}).get(key)
                if scene:
                    spec["scene"] = scene
        if path is not None:
            spec["file"] = path
        elif not spine_selected:
            missing.add(f"立绘:{art_id or slot}")
        actors[slot] = spec

    for raw_line in lines:
        line = raw_line.strip().lstrip("\ufeff")
        if not line or line.startswith("//"):
            continue
        parts = line.split(",")
        raw_op = parts[0].strip()
        lowered = raw_op.lower()
        if lowered.startswith(":"):
            commands.append({"op": raw_op, "args": [], "source": len(commands), "label": True})
            continue
        args = [part.strip() for part in parts[1:]]
        asynchronous = lowered.startswith("async") and lowered not in ASYNC_CONTROL_COMMANDS
        op = lowered[5:] if asynchronous else lowered
        action: dict[str, Any] = {"op": op, "args": args, "source": len(commands)}
        if asynchronous:
            action["async"] = True
            mode = next(
                (index for index, value in enumerate(args) if value.upper() in {"STOP", "CONT"}),
                -1,
            )
            action["skipMode"] = args[mode].upper() if mode >= 0 else "STOP"
            delay = _number(args[mode + 1]) if mode >= 0 and mode + 1 < len(args) else None
            action["delay"] = max(0.0, delay or 0.0)

        if op in DIALOGUE_COMMANDS:
            action["dialogue"] = dialogue
            dialogue += 1
            action["speaker"] = args[0] if args else ""
            action["text"] = args[1] if len(args) > 1 else ""
            if op in {"message", "l2dmessage"}:
                actor = args[4] if op == "message" and len(args) > 4 else ""
                if actor:
                    action["actor"] = actor
                cue = args[3] if len(args) > 3 else ""
                if cue:
                    voice = (audio or {}).get(cue)
                    if voice:
                        action["voice"] = voice
                    elif "_".join(cue.split("_")[:2]) in voice_banks:
                        # 只有这一套 bank 已经采集时才报到具体 cue；
                        # bank 整体没收时那是「还没采」，不是这一句缺了。
                        missing.add(f"语音:{cue}")
        elif op == "charaload":
            register_actor(
                args[0] if args else "",
                args[1] if len(args) > 1 else "",
                args[2] if len(args) > 2 else "",
            )
        elif op == "l2dshow":
            model = args[0] if args else ""
            if model and (live2d or {}).get(model) is not None:
                # 只带模型 id：派生文档路径由目录里的 ``live2d`` 表提供，避免
                # 把派生路径混进代际素材预加载（那张表不在 assetBase 下）。
                action["model"] = model
            elif model:
                missing.add(f"动态CG:{model}")
            else:
                warnings.add("l2dshow 缺少模型参数")
        elif op in {"prefabloadui", "prefabshowall", "dotprefabload"}:
            # 第二个参数是特效相对路径；``prefabshowui`` 的第二个参数是
            # ON/OFF，不是资源，别拿它查表。
            reference = args[1] if len(args) > 1 else ""
            path = (effects or {}).get(reference.casefold())
            if path:
                action["effect"] = path
            elif reference and "effect" in present_kinds:
                missing.add(f"演出特效:{reference}")
            elif not reference:
                warnings.add(f"{op} 缺少特效参数")
        elif op == "objectload" and len(args) > 3 and args[1].upper() == "CHARA":
            register_actor(args[0], args[2], args[3])
            action["hidden"] = True
        elif op == "bg":
            reference = args[0] if args else ""
            key, path = resolve(reference, {"bg"})
            if path is None:
                missing.add(f"背景:{reference}")
            else:
                action["resource"] = path
                action["resource_key"] = key
        elif op == "subimage":
            reference = args[0] if args else ""
            if reference.startswith(BG_PREFIX):
                reference = reference[len(BG_PREFIX):].strip("/")
            key, path = resolve(reference, {"bg"})
            if path is None and reference:
                missing.add(f"背景:{reference}")
            elif path is not None:
                action["resource"] = path
                action["resource_key"] = key
        elif op in {"charaemo", "objectemo"}:
            emo = args[1] if len(args) > 1 else ""
            key, path = resolve(f"Emo_{emo}" if emo else "", {"emo"})
            if path is None and emo and "emo" in present_kinds:
                missing.add(f"情绪:{emo}")
            elif path is not None:
                action["resource"] = path
                action["resource_key"] = key
        elif op in {"seplay", "seplayingame"}:
            cue_index = 1 if op == "seplay" else 2
            cue = args[cue_index] if len(args) > cue_index else ""
            if cue:
                path = _audio_path(audio, cue)
                if path:
                    action["audio"] = path
                elif cue.upper() in SE_PLACEHOLDER_CUES:
                    # 占位 cue：这一拍本来就没有声音，不记缺件也不记未实现。
                    pass
                elif op == "seplayingame":
                    # 游戏内音效的 cue 名不带 ``se`` 前缀，未采到整组时无法
                    # 区分坏 cue 与还没采，先静默保留，避免每章挂一堆假缺失。
                    pass
                elif SE_CUE_RE.fullmatch(cue):
                    missing.add(f"音效:{cue}")
                else:
                    ignored[raw_op] = ignored.get(raw_op, 0) + 1
        elif op == "bgmplayworkunit":
            # ``bgmplayworkunit,<轨>,<workunit>,<cue>,<资源名>,...``：明说音效库，
            # 按 cue 查已导出的音频；路径里不写死某首曲子属于哪个库。
            cue = args[3] if len(args) > 3 else (args[2] if len(args) > 2 else "")
            if cue:
                path = _audio_path(audio, cue)
                if path:
                    action["audio"] = path
                elif "bgm" in present_kinds:
                    missing.add(f"BGM:{cue}")
            else:
                warnings.add("bgmplayworkunit 缺少 cue")
        elif op in {"bgmplay", "bgvplay"}:
            cue = args[1] if len(args) > 1 else ""
            if cue and op == "bgmplay" and cue in BGM_STOP_CUES:
                # 剧本用 ``bgmplay,<轨>,BGM_OFF,<淡出>`` 停掉这条音轨；转成停乐，
                # 不然会当成一首不存在的曲子记进 ``missing``。
                action["op"] = "bgmstop"
                action["args"] = [args[0], args[2] if len(args) > 2 else "0"]
            elif cue:
                path = _audio_path(audio, cue)
                if path:
                    action["audio"] = path
                else:
                    kind = "bgm" if op == "bgmplay" else "bgv"
                    if kind in present_kinds:
                        missing.add(("BGM:" if op == "bgmplay" else "背景语音:") + cue)
        elif op == "labeljump":
            target = args[0] if args else ""
            if not target or target not in labels:
                warnings.add(f"无效跳转:{target or '空'}")
                continue
            action["target"] = target
        elif op == "title":
            action["text"] = args[0] if args else ""

        if op not in SUPPORTED_COMMANDS_LOWER:
            ignored[raw_op] = ignored.get(raw_op, 0) + 1
        commands.append(action)

    return {
        "commands": commands,
        "actors": actors,
        "dialogue": dialogue,
        "missing": missing,
        "warnings": warnings,
        "ignored": ignored,
    }


#: 剧情程序缺件里属于音频的前缀。音频缺失不阻断文字与画面播放,只影响声音。
AUDIO_MISSING_PREFIXES = ("语音:", "BGM:", "背景语音:", "音效:")


def _is_audio_missing(item: str) -> bool:
    """判断一条剧情缺件是否只影响音频。"""
    return isinstance(item, str) and item.startswith(AUDIO_MISSING_PREFIXES)


def _compile_story(
    metadata: StoryMeta,
    entries: list[Any],
    root: Path,
    identity: dict[str, Any],
    master: MasterData,
    audio: dict[str, str] | None = None,
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
    portrait_scenes: Mapping[str, str] | None = None,
    live2d: Mapping[str, str] | None = None,
    sources: Sequence[str] | None = None,
    effects: Mapping[str, str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """把一章（可能由多段脚本组成）编译成一份程序。

    酒馆剧情在原版里拆成三段脚本：全年龄开场、R18 本体与收尾。放映厅按原版
    的「完整章节」展示，所以这里逐段编译再合并成一份程序，段与段之间插入
    ``segment`` 命令让播放层重置舞台。单段章节的行为与以前完全一样。

    Args:
        metadata: 章节元数据；合并时键取中段（见 ``_story_units``）。
        entries: 代际索引条目。
        root: 代际根目录。
        identity: 代际身份字段，原样写进程序。
        master: 主数据。
        audio: cue 名到音频路径的表。
        catalog: 预建素材索引。
        portrait_scenes: 立绘资源键到派生场景路径的表。
        live2d: 模型 id 到派生文档路径的表。
        sources: 组成这一章的脚本键，按播放顺序；缺省只用 ``metadata.key``。
        effects: 小写特效路径到派生文档路径的表；缺省表示本代没有演出特效。

    Returns:
        tuple: ``(程序文档, 阻断原因)``。
    """
    keys = list(sources) if sources else [metadata.key]
    if len(keys) == 1:
        return _compile_script(
            metadata, entries, root, identity, master, audio,
            catalog, portrait_scenes, live2d, effects,
        )
    programs: list[dict[str, Any]] = []
    blockers: list[str] = []
    for key in keys:
        part = metadata if key == metadata.key else replace(metadata, key=key)
        program, issues = _compile_script(
            part, entries, root, identity, master, audio,
            catalog, portrait_scenes, live2d, effects,
        )
        programs.append(program)
        # 「没有可播放文本」按整章判断，单独一段只有演出不算坏。
        blockers.extend(issue for issue in issues if "没有可播放文本" not in issue)
    merged = _merge_programs(programs, identity, metadata.key)
    if not any(event[0] in {"m", "n"} for event in merged["events"]):
        blockers.append("剧情脚本没有可播放文本")
    return merged, blockers


def _merge_programs(
    programs: Sequence[dict[str, Any]],
    identity: dict[str, Any],
    key: str,
) -> dict[str, Any]:
    """把同一章的几段程序按顺序拼成一份，段间插入 ``segment``。

    各段的角色槽位与标签名是各自独立的（每段都有 ``chara_1``、``:SkipPoint``），
    直接拼接会互相顶掉，所以按段加 ``s1:``/``s2:`` 前缀：角色槽位、标签定义、
    ``labeljump`` 目标与对白里的 ``actor`` 一起改名，事件流里的槽位同样处理。
    对白序号重排成整章连续编号，播放层据此计算进度。

    Args:
        programs: 按播放顺序排列的段程序。
        identity: 代际身份字段。
        key: 合并后章节的键。

    Returns:
        dict: 一份完整程序。
    """
    commands: list[dict[str, Any]] = []
    actors: dict[str, dict[str, Any]] = {}
    events: list[list[Any]] = []
    ignored: dict[str, int] = {}
    missing: set[str] = set()
    warnings: set[str] = set()
    dialogue = 0
    dot_stage = False
    for index, program in enumerate(programs, start=1):
        prefix = f"s{index}:"
        slots = set(program.get("actors") or {})
        if index > 1:
            commands.append({"op": "segment", "args": [], "source": len(commands)})
        for action in program.get("commands") or []:
            item = dict(action)
            item["source"] = len(commands)
            if action.get("label"):
                item["op"] = ":" + prefix + str(action.get("op", ":"))[1:]
            if "args" in action:
                item["args"] = [
                    prefix + value if value in slots else value
                    for value in action["args"]
                ]
            if action.get("target"):
                item["target"] = prefix + action["target"]
                item["args"] = [prefix + action["target"], *item["args"][1:]]
            if action.get("actor"):
                item["actor"] = prefix + action["actor"]
            if action.get("dialogue") is not None:
                item["dialogue"] = dialogue
                dialogue += 1
            commands.append(item)
        for slot, spec in (program.get("actors") or {}).items():
            actors[prefix + slot] = spec
        for event in program.get("events") or []:
            events.append([
                prefix + value if isinstance(value, str) and value in slots else value
                for value in event
            ])
        for record in program.get("ignored") or []:
            command = str(record.get("command", ""))
            ignored[command] = ignored.get(command, 0) + int(record.get("count", 0))
        missing |= set(program.get("missing") or [])
        warnings |= set(program.get("warnings") or [])
        dot_stage = dot_stage or bool(program.get("dot_stage"))
    return {
        **identity,
        "version": 2,
        "story_key": key,
        "canvas": {"width": 1920, "height": 1080},
        "dot_stage": dot_stage,
        "commands": commands,
        "actors": actors,
        "dialogue": dialogue,
        "events": events,
        "ignored": [
            {"command": command, "count": count}
            for command, count in sorted(ignored.items(), key=lambda item: (-item[1], item[0]))
        ],
        "missing": sorted(missing),
        "warnings": sorted(warnings),
    }


def _compile_script(
    metadata: StoryMeta,
    entries: list[Any],
    root: Path,
    identity: dict[str, Any],
    master: MasterData,
    audio: dict[str, str] | None = None,
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
    portrait_scenes: Mapping[str, str] | None = None,
    live2d: Mapping[str, str] | None = None,
    effects: Mapping[str, str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """把一份脚本编译成事件流。

    事件类型与参考项目 ``scenario.py`` 一致：``b`` 切背景、``+`` 载入角色、
    ``sh``/``h`` 显隐、``x``/``y``/``s`` 位置与缩放、``f`` 表情、``e`` 情绪符号、
    ``m`` 对白、``n`` 旁白、``clr`` 清场、``se`` 音效。``asyncseplay`` 按 cue 名
    在 ``audio`` 表里查已导出的 WAV，查到才生成 ``se`` 事件；查不到的真实 cue
    记入 ``missing``。动效、BGM、镜头等其余表现类命令忽略并计数；缺背景或立绘
    只记入 ``missing``，不阻断文字播放。
    """
    script_entries = [entry for entry in entries if _value(entry, "key", "") == metadata.key]
    blockers: list[str] = []
    events: list[list[Any]] = []
    missing: set[str] = set()
    warnings: set[str] = set()
    ignored: dict[str, int] = {}
    compiled: dict[str, Any] | None = None
    dot_stage = False

    if not script_entries:
        blockers.append("缺少剧情脚本素材")
    elif len(script_entries) > 1:
        blockers.append("剧情脚本索引条目存在歧义")
    else:
        text, issue = _read_story_script(script_entries[0], root)
        if issue:
            blockers.append(issue)
        elif text is not None:
            lines = text.splitlines()
            labels = _story_labels(lines)
            # 命令流与事件流并行编译：事件流供旧播放器过渡，命令流是新播放器的
            # 唯一依据。两者共用标签表，缺件与警告在下面合并去重。
            compiled = _compile_commands(
                lines, entries, root, master, audio, labels, catalog, portrait_scenes, live2d,
                effects,
            )
            missing |= compiled["missing"]
            warnings |= compiled["warnings"]
            position = 0
            jumps = 0
            while position < len(lines) and len(events) < MAX_STORY_EVENTS:
                raw_line = lines[position].strip().lstrip("\ufeff")
                position += 1
                if not raw_line or raw_line.startswith("//") or raw_line.startswith(":"):
                    continue
                parts = raw_line.split(",")
                command = parts[0].strip().lower()

                def arg(index: int) -> str:
                    """读取命令参数；越界时返回空串。"""
                    return parts[index].strip() if len(parts) > index else ""

                if command == "bg":
                    reference = arg(1)
                    if reference:
                        events.append(_background_event(entries, root, reference, missing, catalog))
                elif command == "subimage":
                    reference = arg(1)
                    if reference.startswith(BG_PREFIX):
                        reference = reference[len(BG_PREFIX):].strip("/")
                    if reference:
                        events.append(_background_event(entries, root, reference, missing, catalog))
                elif command == "dotbgload":
                    # 像素剧情的背景是运行时 3D 舞台，离线只能保留标记。
                    dot_stage = True
                elif command == "charaload":
                    slot, art_id, name = arg(1), arg(2), arg(3)
                    if slot:
                        events.append(_character_event(
                            entries, root, slot, art_id, name, master, hidden=0, missing=missing,
                            catalog=catalog,
                        ))
                elif command == "objectload" and arg(2).upper() == "CHARA":
                    slot, art_id, name = arg(1), arg(3), arg(4)
                    if slot:
                        events.append(_character_event(
                            entries, root, slot, art_id, name, master, hidden=1, missing=missing,
                            catalog=catalog,
                        ))
                elif command in {
                    "charashow", "charashowalpha", "asynccharashow", "asynccharashowalpha",
                    "objectshow", "asyncobjectshow",
                }:
                    if arg(1):
                        events.append(["sh", arg(1)])
                elif command in {
                    "charahide", "asynccharahide", "objecthide", "asyncobjecthide",
                }:
                    if arg(1):
                        events.append(["h", arg(1)])
                elif command in {"charamove", "asynccharamove"}:
                    slot = arg(1)
                    axis = next(
                        (index for index, part in enumerate(parts)
                         if part.strip().lower() in {"x", "charaheight"}),
                        -1,
                    )
                    if slot and axis >= 0 and len(parts) > axis + 1:
                        value = _number(parts[axis + 1])
                        if value is not None:
                            if parts[axis].strip().lower() == "x":
                                events.append(["x", slot, _percent_of_px(value)])
                            else:
                                events.append(["y", slot, value])
                elif command in {"dotmove", "asyncdotmove"}:
                    slot = arg(1)
                    value = _number(arg(3))
                    if slot and value is not None:
                        events.append(["x", slot, _percent_of_dot(value)])
                elif command in {"charascale", "asynccharascale"}:
                    slot = arg(1)
                    value = _number(arg(2))
                    if slot and value is not None and value > 0:
                        events.append(["s", slot, value])
                elif command in {"charaface", "asynccharaface"}:
                    slot, face = arg(1), _face_of(parts[2:])
                    if slot and face:
                        events.append(["f", slot, face])
                elif command in {
                    "charaemo", "asynccharaemo", "objectemo", "asyncobjectemo",
                }:
                    slot, emo, mode = arg(1), arg(2), arg(3).upper()
                    if slot and emo:
                        events.append(["e", slot, emo, "STOP" if mode == "STOP" else "CONT"])
                elif command == "emodelete":
                    events.append(["e", arg(1) or "*", "", "CONT"])
                elif command == "cleanall":
                    events.append(["clr"])
                elif command in {"asyncseplay", "seplayingame", "asyncseplayingame"}:
                    # 游戏内音效的参数比普通音效多一段 workunit，cue 在第四个
                    # 参数；不区分就会把一批命令一直算成未实现。
                    ingame = command.endswith("ingame")
                    cue = arg(3 if ingame else 2)
                    path = (audio or {}).get(cue) if cue else None
                    if path:
                        events.append(["se", path])
                    elif cue and cue.upper() in SE_PLACEHOLDER_CUES:
                        # 占位 cue：这一拍本来就没有声音，不是缺件也不算未实现。
                        pass
                    elif not ingame and cue and SE_CUE_RE.fullmatch(cue):
                        missing.add(f"音效:{cue}")
                    elif not ingame:
                        # 空参数或坏 cue 才按忽略计数。
                        ignored["asyncseplay"] = ignored.get("asyncseplay", 0) + 1
                elif command == "message":
                    speaker, body, slot = _message_parts(parts)
                    if body or speaker:
                        events.append(["m", speaker, body, slot] if slot else ["m", speaker, body])
                elif command == "dotmessage":
                    speaker, body = arg(1), arg(2)
                    slot = arg(8) if len(parts) > 12 else ""
                    emo = arg(10) if len(parts) > 12 else ""
                    if slot and emo:
                        events.append(["f", slot, emo])
                    if body or speaker:
                        events.append(["m", speaker, body, slot] if slot else ["m", speaker, body])
                elif command == "l2dmessage":
                    speaker, body = arg(1), arg(2)
                    if body or speaker:
                        events.append(["m", speaker, body])
                elif command in {"messagetextcenter", "messagetextunder"}:
                    body = arg(2)
                    if body:
                        events.append(["n", body, "c"] if command == "messagetextcenter" else ["n", body])
                elif command == "labeljump":
                    target = arg(1)
                    if target and target in labels and jumps < MAX_STORY_JUMPS:
                        position = labels[target]
                        jumps += 1
                    else:
                        warnings.add(f"无效跳转:{target or '空'}")
                else:
                    key = command or "(空命令)"
                    ignored[key] = ignored.get(key, 0) + 1

            if position < len(lines) and len(events) >= MAX_STORY_EVENTS:
                warnings.add("脚本事件数超出上限")

    if not blockers and not any(event[0] in {"m", "n"} for event in events):
        blockers.append("剧情脚本没有可播放文本")
    # 事件流是过渡期数据，命令流才是播放层的依据；ignored 取命令流的统计，
    # 因为它按声明支持的命令集判定，不会把已经保留在命令流里的表现类命令算丢。
    counted = compiled["ignored"] if compiled is not None else ignored
    program = {
        **identity,
        "version": 2,
        "story_key": metadata.key,
        "canvas": {"width": 1920, "height": 1080},
        "dot_stage": dot_stage,
        "commands": compiled["commands"] if compiled is not None else [],
        "actors": compiled["actors"] if compiled is not None else {},
        "dialogue": compiled["dialogue"] if compiled is not None else 0,
        "events": events,
        "ignored": [
            {"command": command, "count": count}
            for command, count in sorted(counted.items(), key=lambda item: (-item[1], item[0]))
        ],
        "missing": sorted(missing),
        "warnings": sorted(warnings),
    }
    return program, blockers


def _story_labels(lines: list[str]) -> dict[str, int]:
    """收集 ``:标签`` 定义到行号的映射，供 ``labeljump`` 解析。"""
    labels: dict[str, int] = {}
    for index, raw_line in enumerate(lines):
        line = raw_line.strip().lstrip("\ufeff")
        if line.startswith(":") and len(line) > 1:
            labels[line[1:].strip()] = index
    return labels


def _number(value: str) -> float | None:
    """把命令参数转成有限浮点数；无法解析时返回 ``None``。"""
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def _percent_of_px(value: float) -> float:
    """立绘剧情 ``charamove`` 的相对像素 X 转舞台百分比。

    设计稿宽 1920，中心为 50%，故 ``50 + x / 19.2``。
    """
    return round(50.0 + value / 19.2, 2)


def _percent_of_dot(value: float) -> float:
    """像素剧情 ``dotmove`` 的 0–20 舞台单位转百分比（10 为居中）。"""
    return round(value * 5.0, 2)


def _face_of(parts: list[str]) -> str:
    """从命令参数里找表情名（``FaceXxx`` / ``EyeXxx``）。"""
    for part in parts:
        candidate = part.strip()
        if STORY_FACE_RE.fullmatch(candidate):
            return candidate
    return ""


def _message_parts(parts: list[str]) -> tuple[str, str, str]:
    """解析 ``message`` 行，返回说话人、文本与角色槽。

    字段实测 3–6 个（``speaker, text[, art[, voice[, slot]]]``）；文本含半角
    逗号且字段数异常时，按末尾三个可选字段回退。
    """
    speaker = parts[1].strip() if len(parts) > 1 else ""
    slot = parts[-1].strip() if parts and GAME_SLOT_RE.fullmatch(parts[-1].strip()) else ""
    if len(parts) >= 6 and slot:
        body = ",".join(parts[2:-3])
    elif len(parts) > 2:
        body = parts[2]
    else:
        body = ""
    return speaker, body, slot


def _background_event(
    entries: list[Any],
    root: Path,
    reference: str,
    missing: set[str],
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
) -> list[Any]:
    """解析背景素材并生成 ``b`` 事件；缺失时保留引用供播放器提示。"""
    asset_key = _find_material_key(entries, root, reference, {"bg"}, catalog)
    if asset_key is None:
        missing.add(f"背景:{reference}")
        return ["b", "", reference]
    return ["b", asset_key, reference]


def _character_event(
    entries: list[Any],
    root: Path,
    slot: str,
    art_id: str,
    name: str,
    master: MasterData,
    *,
    hidden: int,
    missing: set[str],
    catalog: dict[str, list[tuple[str, str, str, Any]]] | None = None,
) -> list[Any]:
    """解析立绘素材并生成 ``+`` 事件；缺失时保留槽位与显示名。"""
    display_name = name or _character_name_for_art(master, art_id)
    asset_key = _find_material_key(entries, root, art_id, {"charastand"}, catalog) if art_id else None
    if asset_key is None:
        spine_key, _spine_files = _usable_spine_material(
            entries, root, art_id, catalog
        ) if art_id else (None, None)
        if spine_key is None:
            missing.add(f"立绘:{art_id or slot}")
        else:
            asset_key = spine_key
    return ["+", slot, asset_key or "", art_id, display_name, hidden]


def _character_name_for_art(master: MasterData, art_id: str) -> str:
    """按立绘 id 查询主数据中的角色名。"""
    character_id = master.character_for_art(art_id)
    return master.character_name(character_id)


# 注册入口(games/index.json 的 'games.dotabyss.module:MODULE')。
MODULE = DotabyssModule()
