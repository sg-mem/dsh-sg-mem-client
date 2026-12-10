/**
 * @module lib/util
 *
 * 小工具：工具输出前的 `undefined` 清理（宿主把显式 undefined 视为非无损 JSON 整条拒收）。
 */

/**
 * 去掉值为 `undefined` 的属性。
 * @param value - 任意对象。
 * @returns 只保留 JSON 可表示属性的新对象。
 */
export function compact(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}
