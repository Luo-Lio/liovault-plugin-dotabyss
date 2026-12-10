/**
 * 剧情目录的分页计算。
 *
 * 页面只负责把这里的结果画成行与页码；页码夹取、空列表和固定槽位都在这里
 * 算好，避免章节列表与单集列表各写一套边界判断。
 *
 * @module viewer/app/games/dotabyss/story-pages
 */

/** 章节列表每页条数；章节行比单集行高，桌面左栏一页放 6 条。 */
export const STORY_CHAPTER_PAGE_SIZE = 6
/** 单集列表每页条数；与 TSKX 的章节分页保持同一档。 */
export const STORY_EPISODE_PAGE_SIZE = 8
/** 页码槽位里的省略号占位。 */
export const PAGE_GAP = 'gap'

/**
 * 把页码夹到 1–总页数。
 * @param {unknown} value - 目标页码。
 * @param {unknown} totalPages - 总页数。
 * @returns {number} 合法页码；空列表按 1 页算。
 */
export function clampPage(value, totalPages) {
  const total = Math.max(1, Math.floor(Number(totalPages) || 1))
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(total, Math.max(1, Math.floor(parsed)))
}

/**
 * 切出当前页，并给出首尾下标与总页数。
 * @param {unknown} items - 条目列表。
 * @param {unknown} page - 目标页码。
 * @param {unknown} pageSize - 每页条数。
 * @returns {{items: unknown[], page: number, totalPages: number, start: number, end: number, total: number}} 分页结果。
 */
export function pageSlice(items, page, pageSize) {
  const rows = Array.isArray(items) ? items : []
  const size = Number.isSafeInteger(pageSize) && pageSize > 0 ? pageSize : 1
  const totalPages = Math.max(1, Math.ceil(rows.length / size))
  const current = clampPage(page, totalPages)
  const start = (current - 1) * size
  const end = Math.min(start + size, rows.length)
  return {
    items: rows.slice(start, end),
    page: current,
    totalPages,
    start,
    end,
    total: rows.length,
  }
}

/**
 * 固定页码槽位：最多 5 个页码位，首尾与当前页优先，其余用省略号占位。
 *
 * 槽位数固定，翻页时按钮行宽不会跳动；上一页/下一页由调用方另加。
 *
 * @param {unknown} page - 当前页。
 * @param {unknown} totalPages - 总页数。
 * @returns {(number|string)[]} 页码或 {@link PAGE_GAP}。
 */
export function paginationSlots(page, totalPages) {
  const total = Math.max(1, Math.floor(Number(totalPages) || 1))
  const current = clampPage(page, total)
  if (total <= 5) {
    return Array.from({ length: total }, (_, index) => index + 1)
  }
  if (current <= 3) return [1, 2, 3, PAGE_GAP, total]
  if (current >= total - 2) return [1, PAGE_GAP, total - 2, total - 1, total]
  return [1, PAGE_GAP, current, PAGE_GAP, total]
}
