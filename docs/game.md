# DOTABYSS

## 资源目录

插件包可携带发布时生成的 `seed/` 目录快照。安装后主程序会把它发布为 `metadata` 代际；快照包含裁剪索引、派生目录、角色头像、剧情窗口场景 `Assets/Project/LazyAssets/Scenes/Novel.unity` 的 93 个界面文件（原生对话框、菜单、标题、字体遮罩与点击特效，共 5,759,254 字节）、官方下载清单，以及清单所需的 `catalog_file` 与 `supplement_catalog_file`。`derived/voices/` 不随包发布，`roster[].voice` 统一写成 `null`，只保留 `voiceGroups` 作为可下载入口：快照不带 `assets/voice/` 音频，发布语音文档会把「未下载」显示成「已下载」。旧版快照留下的虚报由局部合并按 cue 文件逐个复核清掉。界面文件随快照写入 `assets/ui/...`，播放层进入剧情时直接按同一路径取图，空库首装不用先下载 `ui` 类别就能画出完整原生窗口；`tools/build_seed.py` 的 `collect_ui_paths` 只接受 `complete=true` 的界面条目，缺条目或未完整下载时拒绝生成，避免发布半套界面。两份 catalog 解压到 `data/cache/dotabyss/catalog/`，空库用户首次按需下载不必先跑一次完整更新。seed 数据不提交 git，由 `tools/build_seed.py` 从本机完整库生成。

按角色或单段剧情下载属于局部采集。游戏页提交的剧情、语音与立绘任务带 `overlay: true`，走增量观看清单：模块的 `build_overlay_artifacts` 只编译本次章节，把 `derived/stories/<key>.json` 与目录补丁交给流水线，任务在下载、导出后直接结束，不再合并整库索引、写播放分片或发布新代际。目录补丁按基础 `catalog.json` 做差集并累加上一轮补丁：`stories` 按 `key`、`characters` 与 `roster` 按 `id`、`live2d` 按模型 id 合并；`roster` 保留 seed 的名字、衣装与立绘键，`voice`、`voiceGroups` 与 `live2d` 取本代结果。语音文档路径固定为 `voices/<角色>.json`，内容变化时改用带内容摘要的新文件名，补丁里的 `voice.path` 跟着换，避免覆盖上次发布的文档。补丁引用的剧本程序、语音索引、立绘场景、Live2D 与特效文档落在 `derived/` 下；内容与已有文件相同就不重复写入，基础目录已有同路径剧情程序且字节变化时用 `replace` 原地替换，避免观看层继续读旧程序。已有派生 JSON 的来源身份与当前索引不一致时同样原地替换，旧代际的演出特效等文档在下一次按需下载时得到修复。可播放章节与缺件减少的受阻章节都会进入补丁：受阻章节补齐部分素材后缺件清单随本次结果缩短，上一轮发布过、本轮已不需要的补丁条目从 overlay 移除，不把首次失败的状态永久留在增量清单里。观看层启动时只读取一次 overlay，把目录补丁合入 `catalog.json`，并把精简素材条目按 key 覆盖合入基础索引；overlay 缺失或校验失败时回退到基础目录与索引。代际号与 manifest 保持不变，这些文件在下次整代重建时由正常采集重新纳入索引。

页面启动优先读观看层分片：向 `/api/games/dotabyss/view?entryState=1` 取分片清单，同时拿到代际来源与不完整条目键，每条素材的 `complete` 由这两项还原，批量下载、角色资源状态与完整索引口径一致。分片、来源或条目状态缺失（旧主程序、旧代际）时退回完整索引，不因为优化少读字段。本机库实测启动由约 2.1 秒降到约 1.2 秒。

播放时遇到 HTTP 404 的集会计入本页的待补集合（背景图预载失败与动态 CG 读取失败都算，不必等播放中止），状态栏同时提示可用「补全资源」重下；补全任务把这些集和目录里判为缺件的集一起提交，单集与补全的 payload 都带 `repair_missing`。主程序只在这种模式下、且旧代际校验的失败**全部是缺文件**并能逐条对上索引时，裁掉这些记录后继续；报告与索引对不上或混有其它失败仍按坏索引拒绝。索引说已下载、文件实际不在的库因此能恢复，本范围内的资源会重新导出。缓存 bundle 被其它进程短暂占用时，读取与写入按 0.2/0.5/1.0 秒退避重试，不再让整条任务直接失败。

选择性删除按角色与剧情单元生成索引 key 计划；酒馆中段键代表三段一体剧情，`story_keys` 与 `keys` 会包含同组实际脚本条目。仍被存活剧情程序引用的立绘及其它共享资源会保留，`CharaStand` 引用按 G/X 版本精确判断；未被引用的 overlay 独有立绘也会进入计划。

局部采集也保留非 overlay 的合并路径。流水线给 `build_derived` 传 `partial=True` 后，派生阶段在上一代目录上合并：seed 里已经能播放的章节保留原程序，只有本次下载且文本更完整的章节才替换；上一代没有的新章节只加入能播放的条目。双方都受阻的章节按缺件数与阻断项数比较，本次缺件更少且文本不减少才采用本次行，缺件更多或文本变少仍保留上一代，避免补下素材后缺件数停在旧值。流水线还传 `chapters`，只重编译本次涉及的章节，其余章节由合并沿用上一代程序。如果官方 catalog 已登记某段剧情、上一代派生目录却没有对应行，局部重建会把这一章补进本次编译范围；否则基础资料更新只刷新本次选中的脚本，角色页会一直停留在旧目录的几段剧情上。官方目录占位的 `catalog: true` 行不参与「同一章换键」的标题签名去重：没下载到真实标题时，同角色多段剧情的标题都合成角色名，按签名去重会把 `hmn_02/03`、`men_02/03` 与酒馆各组占位互相吃掉，只剩上一代的几段。酒馆剧情按三段脚本归成一章、单元键取中段 `…012`；主数据只有首段 `…011` 时回退到它的标题与角色元数据，再把单元键改成 `…012`，避免整章被当成空壳丢掉。页面只提交中段键，展开剧情范围时会把同组另两段脚本一并选中，并附带该章 `group=<剧情键>` 的 `voice` 条目与 `group=<剧情键>_bgv` 的 `bgv` 条目，不会展开角色鉴赏语音组；只下载中段会让派生程序缺开场或收尾，编译报「剧情脚本依赖未完整」。局部下载脚本更短或缺少单元键时不会覆盖 seed 的完整程序。局部合并对 `catalog.json` 的 `roster` 单独处理：角色名、衣装标签与立绘键沿用上一代的完整资料，`voice`、`voiceGroups` 与 `live2d` 取本代重新生成的结果。没有官方主数据时，本代九位 art id 也会按基础立绘与衣装变体 art id 回并到 seed 角色 id，避免生成重复角色。刚下载的语音因此会立刻显示条数，seed 里的 `voice: null` 不会把它盖掉；本次没有重新导出语音的角色继续保留上一代状态。官方目录补充的角色变体若本机已下载对应 `CharaStand` 预制体，会关联实际纹理与分层场景，表情可切换，不再只剩图标。

DOTABYSS 的 Addressables catalog 使用二进制 v2 格式。profile 路径可能把实际 bundle 名放在字符串链的末段。只有末段名称、MD5 和缓存目录元数据都符合格式时，解析器才会生成可用 bundle 记录。`LocalLoadPath` 和缺少缓存元数据的记录会保留为未决依赖，不会猜成可下载资源。

模块位于 `games/dotabyss/`，已在 `games/index.json` 注册，主页入口为 `/dotabyss`。catalog 与主数据默认来自本机安装目录（`LocalLow\EXNOA LLC_\ドットアビスX`），也可以用 `--catalog` 或 `--catalog-dir` 显式指定快照。bundle 默认从官方 CDN 读取，地址为 `https://api.abyss-prod-r18.dotabyss.dmmgames.com/resources/windows/r18/aas/13641/aa/`，其中 `13641` 是当前安装版本的资源目录号，游戏更新后会变，可用 `--cdn` 覆盖。旧目录可能仍返回旧包，不能只凭 HTTP 200 判断目录是否对应当前 catalog。官方 CDN 公开可读，不需要登录、签名或访问控制；边缘节点可能以 403 拒绝 TLS 1.2 握手，采集器在首次 403 时会改用 TLS 1.3 重试一次。

`dsv index --game dotabyss` 与 `dsv collect --game dotabyss` 默认使用官方来源，目录与剧情程序标记 `source_mode=official_cdn`。本机 `Caches` 命中时直接复用该包，未命中才下载，下载落点由 `--cache` 指定：`collect` 缺省为 `data/cache/dotabyss/bundle`，导出缓存（`client/`）也落在这个目录下；`index` 的清单缓存根缺省为 `data/cache/dotabyss`。`--cdn` 可覆盖默认地址，供镜像或分组号变化时应急。`--offline-snapshot` 显式改为只读本机缓存、不访问网络，产物标记 `source_mode=offline_snapshot`。两种模式都绑定 catalog 摘要与索引版本来源，`collect` 只接受与当前快照同模式的下载清单。

catalog 里的 bundle 路径是打包定位符，不是可导出素材；生成下载计划时会跳过 `*.bundle` 键，其依赖仍由资源条目的闭包带入。Unity 内置包（`unitybuiltinassets`、`monoscripts`）随播放器分发，不在游戏 CDN 里，下载计划不把它们记成缺失依赖。角色不可导出的 UI 数据资产（如 `*.asset`）不进入下载计划；全量采集只覆盖能落成文件的素材。剧情界面场景 `Assets/Project/LazyAssets/Scenes/Novel.unity` 归入 `ui` 分类、`scene` 角色，派生目录的 `catalog.json` 用 `ui` 字段给出窗口文档路径；未导出时该字段为 `null`。

UI 模板目录 `CharaAssetDummySet/` 下的 `CharaStand` 副本预制体在计划阶段直接跳过：它们没有 Body 图层，不是角色立绘，不下载也不导出，不会让整单导出失败。立绘预制体（`CharaStand*.prefab`）由 `games/dotabyss/portraits.py` 处理：按 RectTransform 求各层矩形，合成图（整身图加当前激活表情）占条目唯一的 `texture` 角色，每个图层再按绘制矩形裁成独立 PNG（`image` 角色），图层名、左上角、尺寸与初始显隐写进 PNG 的 `tEXt` 块。派生阶段只扫 PNG 头读回这些元数据，为每个立绘生成 `portraits/<hash>.json`，剧情里的 `actors` 带上该路径；播放层按场景文档逐层摆放，按 `charaface`/`charapose` 改显隐，闭眼层叠加在对应表情上。图层顺序按 Unity UI 的兄弟绘制顺序：父节点先画，子节点按 `m_Children` 顺序后画，`BackContent` 必须排在 `Body` 前面，不能按嵌套深度排序。顺序在导出时写进 PNG 元数据，旧代际的图层 PNG 不会因重新派生而改变；修复排序后需要重导受影响的 `charastand` 条目，g0005 核对时 233 个分层立绘的可见图层顺序与预制体一致；g0022 当前 `charastand` 已有 244 个条目，尚未重新核对。分层导出失败时退回单张合成图，角色仍可上台，只是表情不可切。背景、图标与剧情缩略图由 `games/dotabyss/export.py` 导出，包内对象名与资源名不一致时按“同名 Sprite → 唯一 Sprite → 同名 Texture2D → 唯一 Texture2D”回退，多个候选都对不上时记为失败，不猜。

Spine 角色是另一类立绘：预制体路径为 `Assets/Project/LazyAssets/General/Novel/Spine/Chara/Unit<编号>/Prefabs/Chara<编号>.prefab`，编号允许带一个字母后缀。`games/dotabyss/spine.py` 从预制体及其依赖闭包导出 `skel`（TextAsset 二进制骨架）、`atlas`（atlas 文本）与 `texture`（atlas 页 PNG）；条目 `kind` 与 `section` 都是 `spine`，首个文件角色为 `skel`。当前官方目录共 70 个，全部进入下载清单与索引。这些包虽然也登记在本机 catalog，但 Windows 目录返回 403；刷新选中官方候选时整份清单改用公开 WebGL catalog，`bundle_refs[].url` 指向 WebGL bundle 根。派生阶段按角色号找完整文件组，`actors` 写 `resource_key` 与 `spine: {skel, atlas, images}`，不再报 `立绘:`。播放层用 Spine 4.1 运行时挂载骨架，`objectmotion` 与 `objectskilltrigger` 按动作名播放；`N_` 前缀按一次性动作，其余循环。atlas 页是 476×140 这类非 2 的幂尺寸时必须关闭 mipmap，否则 WebGL1 采样全黑，只剩黑色剪影。TSKX 的 4.0 骨架继续用 4.0 运行时，两份运行时会覆盖同一个全局 `spine`，同一页面只能加载其中一份。

原生对话框由 `games/dotabyss/nativeui.py` 从同一场景导出。它只取 `MessageArea` 节点树，把参考实现里分开的底色与文字度量合并成一份 `window.json`：每层记锚点、轴心、偏移、尺寸、九宫格边框与显隐，文字记字号、配色、对齐与描边。图片按“贴图 + `m_Color`”导出，配色在导出时烘进像素，因为同一张白色渐变贴图在游戏里被染成黑色或淡蓝，播放层只调透明度会画出错误的颜色；透明度留在 `opacity` 里供播放层调节。字体没有可提取的 OTF（`m_SourceFontFile` 为空），按 TMP 的 SDF 图集导出两张遮罩（阈值 128 出字面、99 出外扩描边）加一张码位到字形的表，播放层把它当位图字体画。场景里 `MessageArea` 存的是隐藏态的 `y = -540`，导出时归零。派生阶段把图片与遮罩的落盘名换成游戏目录内路径，写成 `ui/window.json`；文档缺失、引用对不上或素材读不出来时 `catalog.json` 的 `ui` 为 `null`，播放层退回简化文本框并在舞台提示里写明原因。原生菜单、跳过确认、对白记录与设置面板都按节点树建出来。设置面板（`Popup_Option`）不在 Addressables 包里，只存在于 WebGL 客户端构建的 `WebGL.data.br` 中：采集器下载后 brotli 解压 `UnityWebData1.0` 容器，取出 `data.unity3d` 缓存到导出缓存目录的 `client/`，再从里面读设置面板；PC 客户端的 `resources.assets` 有同名根节点，但节点下没有图片与文字，不能当来源。离线模式只读缓存，缺缓存或没装 `brotli` 时设置面板记进 `missing`，点开设置时提示缺少面板，不伪造。同一份客户端资源里还挂着点击特效：`TouchEffect` 子树下的 `ParticleSystem` 层带起始延迟、寿命、尺寸曲线、颜色渐变与贴图。导出器只认子树里真的挂了粒子的那个同名节点（客户端里还有同名相机与转场），逐层写成 `click` 字段，贴图与窗口图片走同一套内容摘要命名；某层缺贴图或参数不成立就丢那一层，全丢光时 `click` 为 `null`，播放层不出粒子。

## 官方版本与增量更新

DOTABYSS 的内容更新不再只能等本机游戏目录出现新 catalog。官方给公开 WebGL 客户端提供 `/version` 接口，响应是 AES-256-CBC 封包；密钥由公开客户端的 `SecretKey`、`CryptoKey` 与 `production` 配置派生，不需要账号或 Cookie。`games/dotabyss/public_version.py` 下载 `WebGL.data.br`，从 IL2CPP 元数据取常量、解出 `AssetVersionWebDmmR18`，再按版本号访问 `resources/webgl/r18/aas/<版本>/aa/`。

`dsv index --game dotabyss --check` 只比较、不重写下载清单；公开 catalog 仍会写入清单缓存根。`--refresh` 在存在新增素材时重建下载清单。候选选择按折叠后的资源地址比较，而不是比较 bundle 名：同一份素材在 Windows 与 WebGL 目录里的 bundle 名不同，资源地址只差 `PC`/`WebGL` 一段。选中官方候选后，整份清单都以公开 WebGL catalog 与其 bundle 根构建；`load_local_snapshot` 仍保留可选补充 catalog 能力，以下字段用于该接口及兼容已有清单：

| 字段 | 作用 |
| --- | --- |
| `source_cdn` | 当前基础 catalog 使用的 bundle 根；官方候选使用公开 WebGL 根 |
| `supplement_catalog_file` | 可选第二份 catalog 的缓存文件名；官方刷新不再生成补充 catalog |
| `supplement_cdn` | 可选补充 catalog 的 bundle 根 |
| `catalog_hash` | 所选 catalog 字节的 SHA-256；存在补充 catalog 时也包含其字节 |
| `source_asset_version` | 当前清单对应的资源版本号 |

候选为官方公开 catalog 时，刷新始终以该 WebGL catalog 与其 bundle 根构建整份清单。Windows 目录的 bundle 已从 CDN 下线，继续按它生成下载地址会返回 403；将 Windows 键折叠为 PC 并统一大小写后，本机 catalog 的资源键是公开 WebGL catalog 的子集，因此改用 WebGL 不会漏掉折叠资源。公开版本没有新增素材、清单规则版本与条目投影都一致时，`--refresh` 与 `--check` 返回「已是最新」；资源版本没变但 `rules_version` 落后或条目集合变化时，刷新仍会重写清单并返回「清单已重建」，不会沿用旧投影。游戏页的更新检查走同一套逻辑，`action="update"` 的任务先刷新清单，再按范围采集；「基础资料」取 `story-script`、`story-s` 两个剧情段，以及 `Icon/CharaIcon/`、`Icon/CharaCutin/` 下的角色图标前缀（候选组之间取并集），刷新角色头像、剧情标题与剧情缩略图，服务启动发现新版本时自动执行；`icon` 段里的商店、横幅、扭蛋等界面贴图不进基础资料；「完整资源」做全范围采集。版本已是最新时也能手动重跑「基础资料」，任务同样先刷新清单再合并补洞，用于补齐上次失败或漏掉的剧情脚本。下载阶段允许单个包失败，失败条目沿用上一代数据，其余条目继续发布。资源库已升级、下载清单仍停在旧版本或旧规则版本时，检查项 `manifestStale` 为真，可以只起 `refresh_index` 任务补清单，不下载资源。首次安装（资源库还没有这个游戏的代际）同样忽略本机 catalog，整份清单只按当前公开 WebGL 目录构建；本机旧 catalog 不能再作为官方清单的下载基础。

游戏页的批量下载按角色选择资源：立绘由目录里的 `CharaStand` 变体与 Live2D 模型组成；语音优先取派生目录 `roster[].voiceGroups`，它是派生阶段从官方 catalog 汇总的 `hmn_`、`hmr_`、`outv_` 组，本机还没下载过的新角色也能直接发起下载，代际索引里的语音条目只作补充。完整且至少含一个文件的语音、立绘组不再列为可选项；已标记 `playable=true` 的剧情键从角色剧情与仅 R18 的缺失集合中剔除。剧情包含该角色的 `hmn_` 角色剧情、`men_` 日常剧情与 `hmr_` 酒馆剧情及其引用素材。仅 R18 是剧情下的子项，只取 `hmr_`。剧情以 `story_keys` 提交，服务端先确认每段剧情在下载清单里有 `story-script` 脚本条目，或本机 `derived/stories/<key>.json` 已有可播放内容；两者都没有时拒绝任务并提示先更新下载清单，不会静默放行一个只含语音组的空任务。本机还没有该集程序时，展开改用随包 seed 快照里的同集程序，首次在线下载也能带上立绘、动画与特效引用，不会只下脚本和语音。展开时不只取已解析的资源键：剧情程序里的 `charaload`/`objectload`、`l2dshow`、`bg`/`subimage` 会按立绘键、模型号与背景前缀反查下载清单，把缺失的立绘、动态 CG 与背景补进选择；脚本、语音、BGM、音效与演出特效一并纳入，否则缺立绘或背景的章节永远下不齐。酒馆中段键还会带上同组另两段脚本，避免整章缺开场或收尾。剧情与仅 R18 合并为一个任务，立绘与语音各自提交。剧情页每章标题旁另有「下载本章」，直接把该章全部 `story.key` 作为 `story_keys` 提交，空库首装只凭目录快照就能整章下载。每个单集行另有下载按钮，只提交该集的剧情键；已完整时禁用，可播放但只缺音频时提示补全本集音频，受阻时提示下载本集剧情素材。剧情页章节头和角色详情剧情区还各有「补全资源」与「修复资源」：前者收集当前范围内未完整或受阻的剧情键（以及本页播放时实际 404 的集），一次性提交补全任务；后者先提交主程序的通用修复任务，把活树派生文档的代际与来源身份改写为当前激活代际，再把同一范围的剧情按 `repair_missing` 重新提交下载，同一游戏的任务按提交顺序执行，补全结束后整页重载。修复任务本身只改身份、不补素材，所以不能单独使用。单目标任务可在标题显示唯一角色或章节名，多目标任务只显示资源类型；普通下载范围不再暴露内部组名，完成后可跳转到对应角色或剧情视图。按需任务显式带 `allow_version_change: true`：整包安装刷新官方清单后，旧 seed catalog 与刷新清单的 `catalog_hash` 不同，局部合并仍按同一来源继续，不因版本漂移拒绝任务。

维护者还可以分发完整库树资源包，避开逐个下载。游戏页更新坞与主页「添加游戏」抽屉里已安装游戏的应用行都提供「导入资源包」：路径可以手动填写，也可以用本机文件对话框选择 ZIP 或解压目录。导入按角色选择立绘、语音、剧情与剧情下的仅 R18；主线、支线剧情与界面素材是与角色同级的独立分组。角色剧情已经包含酒馆剧情，不再单列酒馆分类。导入只复制勾选内容，与现有索引合并后发布新代际。剧情程序的 `actors` 可能是数组，也可能是按槽位命名的对象；两种形状都会展开，程序引用的立绘场景、Spine 骨骼与角色资源随剧情一起复制，避免只导入剧情后播放缺素材。合并后的目录保留官方占位剧情（`catalog: true`，脚本尚未下载）的下载入口，并把包内与复用的本地派生文档统一改写成新代际身份，播放层不会因来源不一致中止。格式与事务细节见[资源包导入](../../technical/resource-import.md)。

## 剧情汉化

酒馆合并章按中段 key 同时载入首、中、末三段词表，中段词条优先，兄弟段只补缺失键；单段失败不影响其它段。

插件设置入口包含主机监听端口、局域网访问与绑定地址（经 `/api/settings` 读写），以及剧情汉化和共享 R18 封面遮罩偏好。主机设置保存在本机，插件与内容偏好保存在浏览器；远程会话只能修改浏览器内容偏好，主机设置、保存按钮与局域网地址摘要只在本机显示。汉化可选简体或繁体中文；页面经同源 `/api/translations/fetch` 读取固定 jsDelivr 词表 `names/zh_Hant.json` 与 `static/zh_Hant.json`，简体由服务端将繁体词表转换。两份主词表用于剧情标题、角色资料名称和对白说话人名称。播放单集前按目录中的 `story.key` 按需读取 `novels/<story.key>/zh_Hant.json`，用于对白、旁白正文、对白记录气泡和 `title` 指令标题；逐集词表优先于静态标题词表。逐集正文先按原文精确匹配，未命中时再折叠标签、换行与 Unicode 空白做归一化查找；归一化键对应不同译文时不兜底，避免误配。成功词表按剧本 key 与语言缓存，404、网络错误、空译文或未命中都安静回退原文，失败请求不缓存，后续重新选择或切换语言时可以再取。关闭汉化或切换语言会立即重绘当前显示；目录、剧情程序、剧情 key 与下载任务数据保持原样。启用状态、语言和更新时间分别保存在浏览器 `localStorage` 的 `dab-translation`、`dab-translation-variant`、`dab-translation-updated-at` 中。

剧情标题按 `story.key` 查询库内覆盖表 `${root}/dotabyss/overrides/story-titles.json`，文件内容是 key 到标题的 JSON 字符串映射，例如 `{"hmn_1001000101":"章节译名"}`。人工覆盖优先于静态标题词典；没有覆盖时先精确查标题词典，再对「角色名的剧情」只翻译角色名并保留「的剧情」，未归属角色的回退标题保留为「剧情 <key>」。官方剧情脚本可能只提供占位标题「タイトル」或空值，无法从脚本补出标题时可按剧情 key 添加覆盖。覆盖表请求的 404、其它失败或非法文档都按空表处理且不缓存，成功读取的结果在当前页面内缓存。

词表取回沿用主程序「更新代理」设置（`auto` 自动检测、`manual` 手动填写、`off` 直连）；国内访问翻译源可能不稳定，可在主机设置中配置代理。

单集标题在桌面与手机视图均最多显示两行，播放状态另列在标题下方；R18 封面保留独立缩略图列，下载与删除按钮不被标题挤压。

`/version` 的密钥解析需要 `cryptography`，`WebGL.data.br` 解压需要 `brotli`，元数据读取需要 `UnityPy`；缺失时检查会失败并给出安装提示。公开版本接口失败不会删除已安装版本，也不会把清单降级到旧目录。

## 游戏专属分类

剧情、立绘、过场、背景、图标和表情按 DOTABYSS 的 catalog 分组与资源路径分类。剧情脚本是 bundle 内的 TextAsset，脚本键从 bundle asset hint 中识别，不能只扫描 Addressables 资源键。未确认的资源类别不纳入目录。

系列归属按剧情键前缀判定，而不是按主数据表名：`m_novel_characters` 与 `m_novel_character_skins` 混放 `hmn_` 与 `hmr_` 两种前缀；`men_` 日常剧情由 `m_novel_homes` 提供。角色剧情按 `character_id` 统一收录这三类，酒馆不再作为独立分类；角色详情的剧情页签再按 `series` 把它们拆成「角色剧情 / 日常 / R18」三段展示，播放器队列仍是整份列表，行上的下标不变。

主数据只登记每组剧情的第一话（`hmr_10010100011`），后续话数（`...012`/`...013`）是独立脚本 bundle。采集计划与派生目录都按“末位归到主表 key”的规则纳入续篇，沿用主表条目的标题、系列与角色；目录里的 `part`/`parts` 按同组实际条目排序，不按 key 末位数字猜（`mas_...0902` 可能是独立章节，而不是 `...0901` 的第二话）。

酒馆剧情是例外：`hmr_` 的三段脚本原本是同一章的连续资源，第一段是全年龄开场，第二段是 R18 本体，第三段是收尾。派生阶段把同一组的三段按顺序合成一章，键取中段（`hmr_10010100012`），段间插入 `segment` 命令让播放层重置舞台；各段的角色槽位与标签按 `s1:`/`s2:`/`s3:` 前缀改名，避免互相顶掉。目录里只保留合并后的一章（`part`/`parts` 为 1/1），不再按三段式列表展示。只合并同组至少两段的情形，单段酒馆脚本保持原键；其余前缀的续篇仍各自成章。

## 剧情播放边界

剧情脚本在采集阶段编译成命令流（程序 `version: 2`）：每条命令保留 `op`、原始参数与源序号，对白命令另带 `dialogue` 序号、说话人、正文与语音路径，异步命令带 `skipMode` 与延迟，角色与背景在编译期解析成库内相对路径。旧的事件流仍写在同一份程序里供兼容，但放映厅只读命令流；`version` 缺失的旧程序会明确提示需要重新生成派生目录，不会退回静默降级。

播放器按脚本顺序执行，负责对白停顿、脚本时间等待、异步演出、逐字显示、自动播放、快进、回看与章节结束。对话框上按住 400 ms 进入连续推进，每 90 ms 一句，松开立即停；按住期间产生的点击与松开后 350 ms 内的点击都会被吞掉，避免多推进一句；按下后移动超过 12 像素或移出舞台视为误触，不进入快进。回看通过从头重放到目标对白重建舞台，不依赖撤销栈；重放期间复用已载入的演员与背景，图片解码完成后才替换显示，避免空舞台黑块；等待中的 `CONT` 异步命令在推进后继续执行，`STOP` 模式随推进取消。背景、立绘（含分层表情与姿势切换）、副图、相机、转场、震屏、遮罩、情绪符号、音效、动态 CG、演出特效与原生对话框已接入；点击特效按窗口文档的 `click` 字段在指针处放粒子。原生对话框负责普通对白、`adultui` 切换与 `window` 显隐；居中与底部旁白仍由页面覆盖层渲染，因为原版窗口只有对话框版面。`charaMask` 的左右两量分别是锚点左、右的可见范围（`1536,1536` 全开，`0` 表示该侧不裁剪），参数与立绘图层同在 3072 宽的原始舞台坐标、按 1920 设计稿换算，逐图层裁剪，`maskTime` 动画直接落终态，隐藏离场时遮罩复位全开；`charamove` 的坐标同属该原始舞台坐标，绝对目标与相对位移都按同一比例换算后落位，其中 `Set` 与以 `Target` 结尾的模式是绝对目标，`EaseOut`、`Linear`、`EaseIn` 给的是相对位移量。分层立绘载入时预载全部表情层（含闭眼层），切表情不再逐张现拉；Body 与 BackContent 仍按可见惰性载入。

窄屏（视口宽度小于 640 px）不用原生对话框：原版界面按 1920×1080 设计，缩到手机上对话框文字只剩 11～12 px，菜单按钮又画在画布里、手指点不到。此时播放层改用页面自己的文本框与控件，并在 CSS 里把对话框字号提到 14 px 以上；这是既定行为，不算缺件，也不报「原生对话框未启用」。舞台与文本框统一关掉浏览器的触摸手势（`touch-action: none`、禁止长按选字与系统菜单），全屏时给安全区留出内边距，长按快进才不会被系统手势打断。窄屏不再隐藏全屏按钮；浏览器不支持元素全屏时（iPhone Safari、内置 WebView）改用页面内伪全屏，先固定播放器覆盖视口并锁滚动，再尝试原生全屏作为增强，退出与切视图时清理状态。

播放页带 `?debug=1` 时右侧显示指令检查器，列出命令流的 `op`、行号、说话人与文本预览。点击某行时先把命令下标换算成其后最近的对白序号，再调用 `engine.seek`；引擎按对白序号定位，没有后续对白时提示无法定位。流畅模式关闭泛光与色差，并把 Live2D 像素预算减半，状态存 `localStorage` 的 `cg-smooth`，刷新后保留。

脚本里没有声明支持的命令不会丢弃：采集期保留全部命令，只把未声明支持的记进程序的 `ignored`；播放层遇到尚未实现的命令另记进运行时的 `unhandled`。两类计数都显示在舞台提示里。剧情内引用的语音、BGM 与音效缺失写入 `missing`，播放层静音跳过，不阻断文字与画面；整类素材尚未接入采集时不逐条报缺件。官方 catalog 把少量角色立绘登记为 Spine 预置体（`spine/chara/unit<id>/...`），这些已接入采集与播放，剧情引用时按骨架文件组上台，不再按缺立绘提示。DOTABYSS 不支持 `waitcustom`、`changesoundvolume`、`Delete`、`spriteoff` 这些 TSKX 播放层命令；出现时进入 `ignored` 统计，不按空操作静默继续。无效 `labeljump` 记入 `warnings`，不中断章节。剧情脚本缺失、重复、为空或没有可播放文本，以及章节主角色缺立绘或角色资料，都会让章节不可播放；剧情内引用的背景、立绘、Live2D 与演出特效缺失同样阻断可播放，语音、背景语音、BGM 与音效缺失只记 `missing` 与音频提示。

像素剧情（`dotbgload`）的背景是运行时 3D 场景，采集只还原角色与文本，程序里用 `dot_stage` 标记。播放器不复现 3D 背景与单位位移：`dotbgload` 与 `dotmove` 仍记入播放层的未实现计数。2D 舞台能承接的部分已接入：镜头（`dotcamerazoom`、`dotcameramove`、`dotcameralensmove`、`dotcamerainit`、`dotcameratargetobject`）、角色朝向与显隐（`objectdirect`、`objectshow`、`objecthide`）、位移（`dotscale`、`dotarcmove`、`dotshake`、`dotjump`、`charafocusout`）、背景层（`dotbgshow`、`dotbgdelete`、`dotbgblur`、`dotbgcolor`）与特效宿主（`dotprefabload` 及其显示、删除、移动、缩放、旋转变体）。`objectmotion` 与 `objectskilltrigger` 是 Spine 动作，播放层按动作名切换骨架动画；`N_` 前缀按一次性动作播放，其余循环。`balloonload`、`l2dlipsyncmode`、`sectionbreak` 显式放行，理由写进交接台账。

## 演出特效

剧情里的 `prefabloadui` 与 `prefabshowall` 引用 `Assets/Project/LazyAssets/General/Effects/Novel/` 下的预制体，第二个参数是这段前缀之后的相对路径。像素剧情的 `dotprefabload` 用另一种写法：`Effects/Novel/...`、`Effects/Goreinu/...` 或 `Novel/VariantEffect/...`，都相对 `Assets/Project/LazyAssets/General/`。因此 `Effects/` 与 `Novel/VariantEffect/` 两个目录整体归入 `effect` 分类与 `effect` 角色；脚本里的 Spine 技能写法（`Spine/Chara/UnitXXXX/Skill/Prefabs/<名>`）指向的其实是 `Novel/VariantEffect/UnitXXXX/<名>`，编译期按别名查同一份文档。粒子层由 `collector/effects.py` 沿节点树收集（与 TSKX 共用）：每层保留时长、循环、起始延迟、发射（含爆发）、形状、速度、尺寸、颜色与旋转模块，外加位置、父级累积缩放、自身局部缩放与 Unity 的 `scalingMode`，节点上材质颜色脚本的 `_mainTexColor` 与 `_emissionMapColor` 读成 `tint`（主色与自发光色），贴图按内容摘要命名。依赖包取不到时记导出失败；参数里的非有限浮点换成 0（Unity 用无限斜率表示曲线瞬时跃变），不整份作废。没有任何粒子层的预制体（抓屏用的 `DotNovelBgGrab`，只有 MeshFilter 与 MeshRenderer）导出一份 `playable: false` 的空文档：条目本身有导出产物，当前索引不会因它标成不完整；播放层不会把它当粒子特效。有粒子组件却一层都解析不出时仍记为不可导出，不产出半套特效。

派生阶段给每个特效写 `effects/<sha256(路径)前 16 位>.json`，贴图字段换成游戏目录内路径。缺贴图的层单独丢掉；有粒子组件却一层不剩时整份跳过，完全没有粒子组件的则按上一条导出空文档。编译时按特效路径查表，把文档路径写进命令的 `effect` 字段；同一特效同时登记完整相对路径、`Effects/Novel/` 之后的短路径与旧索引的短路径，`prefabloadui` 与 `dotprefabload` 才能共用一张表。`prefabshowui` 的第二个参数是 ON/OFF，不参与查表。

播放层在 `viewer/app/core/story-particles.js` 里用 Canvas 2D 按 1920×1080 重放（与 TSKX 共用）。它按 `rateOverTime` 与 `m_Bursts` 排出生时刻，循环层逐轮重发，双常量按种子取随机值，尺寸、颜色透明度与旋转走同样曲线，加色层用 `lighter` 合成。粒子颜色按材质主色乘起始色再乘贴图，自发光色以加色叠一遍；不带 `tint` 的旧文档按白色无染色。染色靠离屏画布乘色，画布建不出来时退回原图。种子只由层号与粒子序号决定，回看同一段命令得到同样的画面。尺寸吃哪一级缩放按 `scalingMode` 区分：`Hierarchy` 用父级累积缩放，`Local` 只用自身局部缩放，`Shape` 不看缩放。一律取累积缩放会把 5 倍的魔法阵放大成整屏。每个槽位一个宿主，粒子实例惰性创建，`prefabloadui` 只挂宿主，`prefabshowui` 第一次显示才建实例，`OFF` 与 `prefabhideall` 停掉循环，`prefabdeleteui` 与 `prefabdeleteall` 删除宿主。单层每帧最多 300 颗、整帧 900 颗，爆发再密也不会拖住主线程。

采集入库的特效条目会派生出对应的粒子文档。只有网格、没有粒子组件的预制体（例如抓屏用的 `DotNovelBgGrab`）导出 `playable: false` 的空文档，条目本身仍有导出产物；播放层不会把它当粒子特效。特效路径覆盖 `Effects/` 与 `Novel/VariantEffect/` 两个目录，编译时按特效路径查表，`dotprefabload` 与 `prefabloadui` 共用同一张表。网格粒子（`renderMode` 为 4）与自定义着色器的扭曲仍按公告板画，带缩放动画的节点按静态变换播放，这两处观感与 Unity 有差异。

## 动态 CG（Live2D）

动态 CG 是预制体加依赖包的组合：预制体是 `l2d_<模型号>/l2d_<模型号>.prefab`，归入 `live2d` 分类与 `model` 角色；同目录的 `EffectObject.prefab` 不参与。`moc3` 在紧随其后的 `*.asset` 依赖包 MonoBehaviour 的 `_bytes` 里，贴图与 AnimatorController 的动画片段挂在预制体上。模型与材质只认预制体自己的 CAB，依赖包里同 path_id 的着色器与材质属于别的模型，混用会出错。

`games/dotabyss/live2d.py` 导出四类产物：原样取出的 `model.moc3`、模型贴图（外加着色器用的 `GrabMask.png`）、`performance.json` 与 `materials.json`。Cubism 的 `model3.json` 不落盘，播放层按 moc3 与贴图即时拼出来，避免把索引版本路径写进文档。动画片段里只有绑定到 `CubismParameter.Value` 与 `CubismPart.Opacity` 的曲线能驱动模型，绑定表存的是 CRC32 哈希，导出时按对象路径逐段后缀反查；认不出的绑定跳过，与 Unity 忽略过期绑定一致。

`performance.json` 把曲线编成三种通道：常量、密采样（逐帧线性插值）与三次曲线（Hermite 形式 `((a·t+b)·t+c)·t+d`）。`materials.json` 记每个绘制对象的着色器（`unlit`、`mosaic` 或 `effect`）、混合参数、剔除、发光色，以及这一层在 Cubism 渲染器组件上的颜色，播放层按它逐层作画。颜色里的 alpha 不能省：原版把半透明的加色发光层画在这个 alpha 上，丢了它会按全强度叠加，整幅画面泛白。空材质槽的绘制对象在 Unity 里本来就画不出东西，导出时跳过，不让一个空槽拖垮整个模型。

派生阶段为每个完整模型生成 `live2d/<模型号>.json`，并在 `catalog.json` 的 `live2d` 表里登记「剧情参数 → 文档路径」。缺 `moc3`、缺贴图、缺演出数据或条目不完整时跳过，不产出半套模型；剧情里的 `l2dshow` 找不到模型时记入 `missing`（`动态CG:<模型号>`）。

播放语义来自原生动画状态机：`performance.json` 现在同时导出 AnimatorController 的状态机，含状态（层、片段、循环、权重、叠加、速度、顺序）、状态间过渡（固定时长或按退出时间归一）、AnyState 过渡与触发名到状态的动作表。播放层按 Unity Animator 的规则走：每个层一条轨，显示模型时从默认状态起步，带退出时间的状态到点自动接下一段，跨淡出期间进出两个片段各自继续推进；动作命令按触发名切层，认不出的触发名与缺失片段不切轨。没有导出控制器的模型（旧索引、部分模型）退回旧的族轨道规则：每个表情族同时只有一轨，新动作顶掉同族旧动作，`XxxReset` 清轨回到默认值，`sceneNN` 播完接 `sceneNN_loop`，没有循环段就停在末帧，场景轨在表情轨之后写入。取景按原生画布中央 1920×1080、以 `画布高/1696` 归一化后 cover 铺满，与参考实现一致。剧情页舞台固定 16:9；控制条缩放滑杆旁有「重置」按钮，点击回到 1（16:9 取景），并写入 `dotabyss-cg-scale`。

渲染器与 WebGL 上下文整段播放共用一个，隐藏时保留最近一个模型：切段、回看同一模型时直接挂回舞台，不再重新解析 moc3、解码贴图并上传。渲染分辨率按舞台面积与 220 万像素预算取（模型占满全屏时降采样，小画布用满 DPR），容器尺寸没变就不重设渲染缓冲，帧率上限定在 60；没有模型时渲染 ticker 停止。

运行库是第三方 MIT 包加官方 `Live2DCubismCore`：Pixi 7.4.3、`pixi-live2d-display-advanced` 1.1.0 的 Cubism 4 入口、`@pixi/unsafe-eval` 7.4.3，连同 Core 一起放在 `vendor/live2d/`（仓库忽略该目录）。`tools/vendor_live2d.py` 从本机 npm 目录取这些文件并改写导入：宿主页面的 CSP 是 `script-src 'self'`，内联 import map 会被拦掉，所以裸模块名换成同源相对路径，三个 `@pixi/*` 子包共用同一个 `pixi.mjs`。Pixi 7 默认用 `new Function` 拼 uniform 同步函数，CSP 不允许，因此必须加载 `@pixi/unsafe-eval` 的逐项 `gl.uniform*` 实现。缺少 `vendor/live2d/` 时播放层报「Live2D 运行库加载失败」，不静默跳过该 CG。

播放层用一个材质渲染器接管 Cubism 内部的逐层绘制：着色器按游戏内置的 `Live2DUnlit` 与 `Live2DMosaicV2` 翻译，混合因子、渲染队列、剔除、发光色与马赛克块大小全部取自 `materials.json`，绘制顺序按材质队列重排。马赛克层先截一张场景快照，再按遮罩区域取样像素化，不会画成实色方块；`Abyss/MultiEffectUnlit` 的 `effect` 层按 unlit 路径画，保留发光色。`Abyss/Live2DLighting` 是受光变体（材质名 `LightUnlit*`，混合系数与 `Live2DUnlit` 相同），也按 unlit 播，少一层方向光。材质表缺失或某一层参数不全时，播放层退回「关掉 mosaic/effect 层、其余按普通混合画」，并把原因写进舞台提示，不静默降级。相机后处理也已接入：导出器从模型的 URP Volume 里读 Bloom 与 ChromaticAberration，按体积的 `priority` 与 `weight` 叠加后写进 `materials.json` 的 `postProcessing`；播放层先把模型画进半浮点离屏目标，再按参考实现的多级降采样高斯重放。色彩空间与参考实现一致：装得上后处理时材质层把贴图解码成线性，泛光在线性空间里算完，最后一遍才编码回 sRGB；没有后处理时保持 sRGB，否则整块画面会压暗。马赛克层用 `glCopyTexSubImage2D` 抓场景，抓屏纹理由材质渲染器按同一半浮点格式创建。参数缺失、无效或 WebGL 不支持时按无后期播放，原因写进舞台提示。同模型比对时，moc3 字节、默认参数、动画片名与材质层级按源数据对齐；贴图受 BC7 解码影响，允许少量像素差。

采集范围按需：剧情引用的模型随章节补采，已采集的模型在 `catalog.live2d` 登记，带控制器的模型会在 `performance.json` 写入 `controller`；没有控制器的模型按族轨道规则回退。补采时官方 CDN 对 TLS 1.2 握手统一回 403，强制 TLS 1.3 后同一 URL 返回 200；采集器在首次 403 时会自动改用 TLS 1.3 重试一次，这条回退写在 `collector/fetch.py`。响应体读到一半被远端断连（`RemoteDisconnected`、`IncompleteRead`）同样按传输失败重试，不会让整批采集中途退出。

播放器另有「弱码」档位：只把马赛克层的 `uSize` 按档缩放，1.0 为标准、0.5 为弱码、0.25 为更弱，默认 0.5；0 档是去码，直接跳过马赛克层，底层场景原样保留。每轴块数按 `1/档位` 增加，打码区域和其余画面不变；切换热切当前渲染器，不重建 WebGL 上下文或渲染缓冲。档位存 `localStorage` 的 `cg-weak-mosaic`，控制条按钮在四档间循环。

## 音频链路

DOTABYSS 的音效、BGM、语音与背景语音都由 CRI ADX2 承载，catalog 里的 `.acb` 是一组音频的容器。音频流有两种容器：AAC（`.m4a`，浏览器可直接播放）与 HCA。HCA 头部 `ciph` 的值为 0，说明没有加密，只是 HCA 压缩，浏览器不能直接播放，需要在采集阶段解码。

按用途分四类，各归一个 `section`：`se`（`workunit_novel_se` 与像素剧情复用的 `workunit_ingame_se`）、`bgm`（`workunit_novel_bgm` 与 `workunit_ingame_bgm`）、`voice`（`workunit_novel_voice` 与 `workunit_novel_r18_voice`，对白第四段的 `vc_*`）、`bgv`（`workunit_novel_r18_backgroundvoice`）。BGM 的 ACB 只带 cue 表，音频流在独立 `.awb`；BGV 与语音的 ACB 自带内嵌 AWB。`.awb` 是直接的 CDN 文件、不在 bundle 内，所以依赖闭包把它转成 `BundleRef`，走同一套取源逻辑下载，再按 `AFS2` 头校验。WebGL 目录把远端名写成 `<名>.awb_<哈希>.bundle`，下载地址仍指向原始 AWB 流。音效的 ACB 也自带内嵌 AWB，直接读 ACB 自身。

导出时一个 ACB 拆成每条 cue 一个文件，文件名就是 cue 名：`ftyp` 容器原样导出 `.m4a`，HCA 先用 `cricodecs` 解码成 PCM，再由 `av`（PyAV）编码成 AAC 并封进 `.m4a`。扩展名按容器魔数判定，HCA 条目同样落成 `.m4a`。比特率随声道取：单声道 128 kbps，立体声 192 kbps。源为 HCA 时先解码再编码，落盘体积取决于源码率与时长。`cricodecs` 是带原生扩展的轮子，它和 `av` 缺任何一个都记成带原因的导出失败（`缺少 cricodecs 解码器`、`缺少 av 编码器`），不会静默跳过该条目。

派生阶段按 cue 名建索引，编译剧情时把命令里的 cue 换成库内相对路径：`seplay`、`bgmplay`、`bgvplay` 与 `bgmplayworkunit` 的 cue 写成 `audio`，`message` 与 `l2dmessage` 的第四个参数写成 `voice`。`bgmplayworkunit` 的 cue 优先取第四个参数，缺省才退回第三个，因为前两个是音量轨与 workunit 名。`SE_DUMMY` 是占位 cue，表示这一拍本来没有声音，编译期直接跳过，不记 `missing`，也不记 `ignored`。播放层在显示这一句时播放语音，推进或停止后停掉；BGM 与 BGV 按脚本给的音量循环播放，语音走独立声道，受设置面板的ボイス滑杆控制；`sevolumeadjust` 与 `sefade` 调整音效声道，`bgmplayworkunit` 与普通 `bgmplay` 共用同一套 BGM 声道。

某一类别在当前索引里已经有条目时，找不到的 cue 记进 `missing`（`BGM:bgm...`、`音效:se...`），在舞台提示里按「画面素材」与「音频」分开展示：画面类标「对应画面已跳过」，音频类标「对应段落静音」。剧本用 `bgmplay,...,BGM_OFF` 表达停乐，编译时转成 `bgmstop`，不算缺曲。语音按 bank 判定：cue 名是 `vc_<剧情号>_<序号>_<段>`，只有同一套 bank 已经采集时才报到具体 cue；bank 整体没收时那是「这一套还没采」，不逐条报缺，否则每一章都会挂几十条同质提示。

采集按需：`--kind` 与 `--prefix` 组合只补指定 bank，可以只补一段剧情用到的 BGM、BGV 与音效，也可以只补一个角色的语音 bank。语音 bank 按「角色 × 剧情」各一套；落盘体积取决于编码格式，统一编码成 M4A 后显著小于未压缩 WAV，补采前按实际源估算存储预算。对白里有语音路径的条目按 bank 采集，缺 bank 时按上面的缺件规则提示，不逐条伪造缺件。界面音效（`workunit_outgame_se`）不属于剧情，未接入；角色鉴赏用的 `workunit_outgame_voice` 归 `character-voice` 段，见上一节。

## 角色鉴赏目录

角色目录以官方 catalog 的 `UnitResourceAsset` 为准，而不是只取剧情登场角色或本机已下载内容：官方目录当前声明 117 个 art id，派生目录将它们写入 `catalog.json` 的 `roster`。`m_characters` 的角色名与 `m_character_skins` 的衣装标签仍取本机主数据；本机索引里已有、主数据尚未登记的资源也会并入。每个条目登记 `CharaStand`、`UnitResourceAsset` 的立绘键与 `CharaIcon/M` 头像，本机已下载的图片与分层场景写路径，未下载的只保留资源键，页面据此显示「未下载 · N 张可下载」。图标只作头像回退，不计入立绘已下载数；只有合成图或分层场景才算这套立绘已入库。官方目录不含角色名文本，名字仍从主数据取；主数据缺该角色时先从已导出的结构化剧情 `charaload` 补：同角色剧情里的名字优先，没有时跨角色剧情里的名字至少出现两次才采用；名字末尾的 `（NPC）` 会归一，`シエナ<...>` 这类衣装后缀保留。剧情里也找不到名字时才写成「角色 &lt;id&gt;」，例如只有图标与立绘、没有剧情脚本的 `116501001`。同一 `art_id` 的 G 版与 X 版是同一套衣装的常态与 X 版立绘，不同 `art_id` 是皮肤。发生补充时 `catalog.json` 的 `metadataSource` 标 `official_catalog` 或 `official_script`，否则仍是 `master_data`。旧字段 `characters` 仍只含剧情登场角色，供章节列表使用。

目录里的 `skins` 按 `art_id` 排序，界面再按 `order` 重排，每套衣装带 `label` 与 `order`；`variants` 里 G 与 X 各自给出 `image`（合成图）、`scene`（分层场景）与 `icon`（头肩像）。三者都是代际内相对路径，缺哪一项都由界面按可用项回退。`live2d` 按九位立绘 id 归组，模型号形如 `l2d_10040100012`，同一个立绘的多套动作版本全部列出；目录仍保留这些模型供采集核对，角色详情不再展示动态立绘页签。每行还带 `live2dGroups`，从官方 catalog 的 `l2d_<art>...prefab` 汇总本机尚未导出的模型 id；角色页把它并入立绘下载分组，下载后再替换成真实 `live2d` 条目。增量观看清单只保留文件路径，条目里的字节数记 0 表示未知大小；立绘与语音的可用性判断不会把这种条目当成 0 字节文件丢掉，上一轮按需下载的素材在后续增量目录里仍能显示。

DOTABYSS 角色总览按九位 art id 的基础号归并，而不是按名字分组：id 末三位不是 `000` 且同前缀的 `...000` roster 行存在时，后者是基角色，前者作为皮肤加入基角色；皮肤标签为「皮肤 N」，N 是 art id 的末三位数字。基角色的立绘、语音组、Live2D、语音和剧情会与家族成员合并，剧情按 `key` 排序；基角色名字是「角色 &lt;id&gt;」占位时，观看层从 `characters` 或家族成员补真实名字。没有对应 `...000` 基角色的 `116501001` 这类条目仍独立显示，不能因为名字相同而归并；旧代际没有可用的 roster 基行时，角色列表继续使用 `characters`。详情页因此不再有衣装分类，顶部保留角色切换；立绘面板把「皮肤 × 版本」展平成一张张立绘条目（`portraitEntries`，双版本的皮肤才带 `· 常态 G` / `· X 版` 后缀），点击即在舞台预览；剧情行不再标所属衣装，页面也不再统计每套皮肤名下的剧情条数（`dotabyss-story-series.js` 里的 `storyArtId` 与 `skinStoryCounts` 已删除）。角色卡始终按角色列出，资源轨里的立绘数按展平后的张数计。

上一代已有同一 art id 时沿用原角色 id 与名字，并补上新增的 G/X 图标；官方目录后来给出 `CharaStand` 预制体时，把它替换掉先前的图标键，作为立绘下载入口。匹配不到的新 art id 单独成条，名字按上一段从脚本回填；仍找不到才写成「角色 &lt;id&gt;」，`metadataSource` 标 `official_catalog`。主数据可用时，只有发生补充才这样标记，其余派生文件仍按主数据生成；没有主数据但有上一代时，`stories`、`characters`、`ui` 与 `live2d` 等派生文件沿用上一代内容。

干净机器没有上一代可比对时，派生阶段直接用当前代际已导出的官方剧情脚本重建：标题取脚本 `title` 指令，占位标题（`タイトル` 开头）回退到角色名或剧情 key；`hmr`、`hmn`、`men` 的剧情 key 前九位是角色 art id，脚本里匹配的 `charaload` 提供角色名与 G/X 立绘。角色壳从官方 catalog 的 `UnitResourceAsset`、`CharaStand` 与 `CharaIcon` 地址生成，再按 `charaload` 回填名字，这条路径的 `metadataSource` 标 `official_script`。没有脚本也没有官方资源时产出空目录，不再要求先在命令行建下载清单或先装游戏。名字的权威来源仍是本机 `DownloadCache` 的 `m_characters`；`charaload` 在官方脚本里，公开 catalog 只提供资源地址、立绘键与图标，不包含角色名文本。

角色语音单独占一个 `character-voice` 段，资源键是 `Assets/Project/LazyAssets/General/Sound/Cri/PC/workunit_outgame_voice/charavoice/outv_<九位立绘 id>.acb`。一个 ACB 装该角色的全部 35～36 条 cue，导出沿用音频链路，每条 cue 一个 M4A；派生阶段按角色写 `voices/<character_id>.json`，`catalog.json` 的 `roster[].voice` 只记路径与条数。主数据没有的官方新增角色不会被主数据角色循环覆盖，派生阶段按 roster 行的 `art_id` 从本代索引的 `outv_<art>.acb` 条目补一份同样的文档；否则增量下载后只有 `voiceGroups`，页面会显示「N 组语音已下载」却没有可播放条目。无主数据而沿用上一代派生目录时，也会先从已有 `voices/<角色 id>.json` 或 art 前缀文档回填 `roster[].voice`；文档不存在时再按 roster 的 art 前缀查本代 `outv_` 条目生成文档，最后按目录中的角色名同步文档姓名。分组在派生时定序：日常、互动、养成、战斗、季节、酒馆，界面不再重排；详情页只按组做筛选（胶囊上带条数），不改变组序与组内顺序。cue 的中文标签按名称表与前缀拼序号，未登记的 cue 保留原名。

每个 `roster` 行还带 `voiceGroups`：派生阶段遍历官方 catalog 的 `.acb` 键，把 `hmn_`、`hmr_`、`outv_` 三类组按九位立绘 id 汇总，基础 art 与全部衣装变体都算。它表示「官方目录里有哪些语音可下载」，与本机是否已经导出 `voice` 无关；角色 0 条本地语音但官方目录有组时，详情页显示「N 组语音可下载」，按钮仍可提交语音任务，下载并发布新代际后才显示实际条数。`voiceGroups` 缺失或为空表示官方目录也没有该角色的语音。

这批 cue 有 `obtain`、`battle_victory` 这类通用名，与剧情音效同名。派生阶段建剧情音频索引时跳过 `character-voice` 条目，避免角色语音顶掉剧情的 `obtain`。

当前库 g0027 的 `roster` 原始目录为 98 行、117 套衣装；角色总览会再按九位 art id 基础号归并家族，卡片数按归并后的角色计算。原始目录中 93 行能从官方目录取到语音组，89 行已有图鉴语音（官方新增角色由增量补丁再补 2 行），93 行登记了可下载的 Live2D 模型组。此前缺失的 5 个 `outv_` 包不是目录缺项，而是下载时用了 TLS 1.2，被 CloudFront 统一返回 403；官方采集改用 TLS 1.3 后 5 个包都返回 200 并已入库。未收录图鉴语音的角色在目录里 `voice` 为 `null`，但只要有 `voiceGroups` 或 `live2dGroups`，界面仍显示可下载组数，不会误报「没有可下载的语音」或「没有动态立绘」。语音文档只收录 `outv_` 图鉴语音；`hmn_`/`hmr_` 剧情语音不生成文档，文件齐全后按组显示「已下载」。图鉴语音文件已进索引但文档还没生成时，页面保留这组下载入口，避免按钮被误禁用。

剧情目录同样以官方 catalog 为准：派生阶段把官方 bundle 提示里的剧情键并入 `stories`，本代还没下载脚本的章节先生成占位行（标题「剧情 &lt;key&gt;」、`catalog: true`），进入主线、支线或角色剧情，页面可提交本章下载；脚本下载后由 `_ScriptSupplementedMasterData` 换成脚本标题与 `charaload` 角色名，局部合并会保留上一代没有的 `catalog` 占位，不会在基础资料更新时又把新章节藏起来。角色章没有立绘时先用头像作为列表头像，再按下载入口补齐立绘。`116501001` 这类官方只有图标与立绘、没有剧情脚本的角色不会凭空生成剧情、语音或 Live2D。

## 选择性删除

角色整体删除按 `catalog.json` 的角色行选择资源。九位 art id 只有在目录里存在对应 `...000` 基角色时才按家族合并；其衣装变体、角色语音与角色剧情一并纳入计划。没有基角色的 art id 保持独立，不因前缀或名称相似而扩大范围。剧情单集删除按目录里的剧情单元处理；酒馆 `hmr_<art>1/2/3` 的三段脚本作为同一集删除，语音与背景语音只按目录登记的剧情单元键归组。剧情程序引用的美术、背景与特效资源会一并纳入候选，仍被存活剧情或角色使用的共享资源保留。

删除后重新生成并过滤 `catalog.json`、角色语音与剧情程序，再按同一计划过滤增量观看目录：目标剧情的分段语音、`derived/stories/` 占位与动态模型补丁一起移除，仍被存活剧情引用的立绘保留。主目录保留的剧情行会降为不可播放并标注「已删除，可重新下载」，不再把已删程序显示成可播放；删除任务发布新代际后页面直接整页重载，避免内存里的旧目录继续显示已删除资源。主程序回收旧代际资源时把存活 overlay 条目引用的资产与派生文档列为保护项，既删掉本角色的按需素材，也不影响其它角色的增量内容。

## 放映厅分组

放映厅只读取当前索引的派生目录。剧情页把主线与支线放在同一个视图里，用「主线 / 支线」分段切换；两条线都按剧情键的数字段前六位归组，`mas_1001000101` 归入 `100100`，组名取该组第一条剧情的标题。角色视图按目录里的 `character_id` 聚合 `chara`、`home` 与 `tavern` 三类剧情；九位 art id 家族成员的剧情归到其 roster 基角色，没有关联剧情的角色仍然保留。

酒馆剧情已经包含在角色个人剧情里，不再单独成视图。角色详情只保留「立绘 / 语音 / 剧情」三个页签；剧情页签内按 `series` 分成「角色剧情 / 日常 / R18」三段，每段标题带条数，`hmr_` 行继续标「R18」徽标。

R18 剧情的封面取自它自己的动态 CG：`hmr_` 剧情键的数字段就是模型号后缀（`hmr_10010100012` → `l2d_10010100012`），页面用 `catalog.live2d` 校验模型存在后渲染。渲染在 `viewer/app/games/dotabyss/story-cover.js`：全程只有一个离屏 `LiveStage`，槽位进入视口才排队、队列串行执行，渲染完立刻把首帧读成 JPEG data URL 并销毁模型，缩略图从此是普通 `<img>`；缓存按模型 id 跨角色复用，离开角色视图时释放离屏渲染器。封面渲染失败（运行库缺失、模型文档损坏、素材未缓存）时静默回退到行首编号，不阻断列表，也不写进播放提示。

页面布局按 TSKX 的实测尺寸重排：内容区宽 1240px，页头高 58px。剧情页在桌面是两层网格，外层为 `clamp(190px, 21vw, 248px)` 的章节目录加主区，主区内再分播放器与 `clamp(190px, 19vw, 228px)` 的分集栏，整体高 `min(76vh, 780px)`、最小 480px；窄屏用章节选择器打开底部弹层。角色总览用最小 146px 的自动填充网格，桌面 8 列、手机 3 列，卡片的资源轨压成一行四列状态点，缺口另占一行摘要，逐项数值留在 `title` 与 `aria-label` 里。角色详情隐藏总览页头与更新坞，内容区恢复全宽；顶部用 sticky 角色条放置「角色档案」、前后切换与当前角色按钮，按钮展示头像、名称和 `#id · N 段剧情` 摘要，搜索弹层保留全部 93 名角色并在角色条下方展开，最大宽度 420px。立绘舞台高为 `clamp(420px, 60vh, 640px)`，与右侧 `minmax(216px, 300px)`「立绘版本」列表等高，列表内部滚动；舞台四角放编号、当前立绘名与缩放控件，底部是表情条。语音面板按 TSKX 的语音档案排布：块头写总条数，下面是分类筛选胶囊，再往下是带边框的分组列表，每组一个标题加 `repeat(auto-fill, minmax(230px, 1fr))` 的行网格，每行是编号、名称、cue 代码与圆形播放键。角色剧情播放器与分集并排，右栏宽为 `clamp(230px, 22vw, 300px)`；R18 行首换成 76px 宽的 16:9 封面。959px 以下角色条仍横向排列且不留左侧空位，859px 以下媒体区改为单列，639px 以下立绘保持 3:4 并限制最大高度，语音行网格收成一列。

页面不再展示无信息量的装饰文本：品牌副标、模块 kicker、详情编号与 `CHARACTER` 标签、与副标题重复的字段表、页签计数、页脚状态行与播放器角标都已移除；顶栏状态只在资料未标记完整或目录读取失败时出现，页脚只留版权声明一行。

无法归入任何视图的剧情不会静默丢弃：页面顶部会列出它们的数量与键名，需在目录层补齐归属。章节与单集的播放状态直接取自目录里的 `playable` 与 `blockers`，受阻项在列表里标注，并在舞台上显示具体原因。

舞台立绘按自身宽高比取宽（`.pa-cast-item` 用 `max-content`），容器偏窄时不会把立绘压扁；缩放命令只改变高度。

本页发起的下载（角色、章节、批量与单独资源）都会登记到本页任务集合。任务面板关闭后页面仍每 2 秒回读一次任务；本页任务全部结束且至少有一个成功时，页面在 600 ms 后自动重载，新代际的目录、可播放集数与语音条数随即可见。批量提交在全部任务创建完成后才登记，避免第一个任务极快结束时打断后续提交。

页面路由为 `#/story`、`#/characters` 与 `#/characters/<id>`；旧的 `#/main`、`#/side` 与 `#/tavern` 仍可打开剧情总览，未知路由与不存在的角色会回退到对应列表，不会停在空白视图。

跨游戏的模块边界与资源库格式见[公共架构文档](../../technical/architecture.md)和[资源库格式](../../technical/library-format.md)。
