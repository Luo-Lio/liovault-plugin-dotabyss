/**
 * DOTABYSS 角色剧情的分类。
 *
 * 角色剧情在目录里天然带 `series`，页面要把它拆成三类展示。剧情已按角色合并，
 * 不再按皮肤归属：皮肤只是同一角色的额外立绘，不构成另一个单位。
 * 这一层只做纯计算：不读 DOM、不请求数据，Node 测试可以直接跑。
 *
 * 分类口径与 `dotabyss-archive.js` 的 `CHARACTER_SERIES` 一致（chara / home /
 * tavern）；这里额外给出展示名与 R18 标记，页面不再自行拼文案。
 *
 * @module viewer/app/core/dotabyss-story-series
 */

/** 剧情键形状：`前缀_数字段`。前缀决定系列，数字段决定封面模型。 */
const STORY_KEY = /^(?:mas|men|hmn|hmr|evs)_(\d+)$/u

/**
 * 角色剧情的固定展示顺序与名称。
 *
 * 顺序按阅读习惯排：先角色自己的剧情，再日常，最后 R18。`r18` 为真的一类在
 * 界面上带 R18 徽标，也是批量下载「仅 R18」的口径。
 */
export const STORY_SERIES = Object.freeze([
  Object.freeze({ id: 'chara', label: '角色剧情', r18: false }),
  Object.freeze({ id: 'home', label: '日常', r18: false }),
  Object.freeze({ id: 'tavern', label: 'R18', r18: true }),
])

/** 系列 id → 展示定义；未登记的系列不参与分组。 */
const SERIES_BY_ID = new Map(STORY_SERIES.map((item) => [item.id, item]))

/**
 * 取剧情键的数字段。
 * @param {unknown} key - 剧情键。
 * @returns {string|null} 数字段；形状不符时为 null。
 */
function digitsOf(key) {
  const match = STORY_KEY.exec(String(key ?? ''))
  return match === null ? null : match[1]
}

/**
 * 剧情所属的系列 id。
 * @param {{series?: string}} story - 目录里的剧情。
 * @returns {string} 系列 id；未登记或缺失时为空串。
 */
export function storySeriesId(story) {
  const id = String(story?.series ?? '')
  return SERIES_BY_ID.has(id) ? id : ''
}

/**
 * 剧情是否属于 R18（酒馆）系列。
 * @param {{series?: string, key?: string}} story - 目录里的剧情。
 * @returns {boolean} 属于 R18 时为 true。
 */
export function isR18Story(story) {
  if (storySeriesId(story) === 'tavern') return true
  return String(story?.key ?? '').startsWith('hmr_')
}

/**
 * R18 剧情的动态 CG 模型 id。
 *
 * 派生阶段保证 `hmr_` 剧情的数字段（十一位）就是模型 id 的后缀，因此不需要读
 * 剧情程序就能推出封面模型；页面仍需用 `catalog.live2d` 校验它确实存在。
 *
 * @param {string} key - 剧情键。
 * @returns {string} 模型 id，如 `l2d_10010100012`；不是 R18 剧情键时为空串。
 */
export function storyCoverModel(key) {
  const text = String(key ?? '')
  if (!text.startsWith('hmr_')) return ''
  const digits = digitsOf(text)
  return digits === null ? '' : 'l2d_' + digits
}

/**
 * 按系列把角色剧情分组，保留每条剧情在原数组里的下标。
 *
 * 分组只影响展示：播放器队列仍是整份列表，行上的 `index` 指向原数组，页面据此
 * 选中单集，分类切换不需要重建队列。
 *
 * 复杂度：时间 O(n)，空间 O(n)。
 *
 * @param {object[]} stories - 角色剧情（已按剧情键排序）。
 * @returns {{id: string, label: string, r18: boolean, items: {story: object, index: number}[]}[]} 固定顺序的分组；空组不返回。
 * @example
 * groupStoriesBySeries([{ key: 'hmn_10010100001', series: 'chara' }])
 * // => [{ id: 'chara', label: '角色剧情', r18: false, items: [{ story, index: 0 }] }]
 */
export function groupStoriesBySeries(stories) {
  const list = Array.isArray(stories) ? stories : []
  const buckets = new Map(STORY_SERIES.map((item) => [item.id, []]))
  list.forEach((story, index) => {
    const id = storySeriesId(story)
    const bucket = buckets.get(id)
    if (bucket) bucket.push({ story, index })
  })
  return STORY_SERIES
    .map((item) => ({ ...item, items: buckets.get(item.id) }))
    .filter((group) => group.items.length > 0)
}
