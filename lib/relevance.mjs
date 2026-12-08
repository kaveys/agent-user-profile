/**
 * 宿主注入与 CLI explain 共用的作用域、相关性和字符预算判定（无 I/O）。
 */
import { relationBigrams } from './text.mjs'

export const DEFAULT_MIN_KEEP = 12
export const REDLINE_SECTION = /红线|硬要求/
/** 置顶段：用户亲手钉住的条目，和红线一样「永远带走」，不参与相关性筛选。 */
export const PINNED_SECTION = /钉住|每轮必带/

const entryTag = (line) => /^- \[([^\]]*)\]/.exec(line)?.[1] ?? ''
const isEntry = (row) => row.line.startsWith('- [')
const isPinned = (row) => PINNED_SECTION.test(row.section)
const isRedline = (row) => REDLINE_SECTION.test(row.section)
const isHeading = (line) => line.startsWith('## ')
const isBlank = ({ line }) => /^\s*$/.test(line)

/** 读取注入行的标签和正文。 */
export function injectionEntry({ line, section }) {
  const tag = entryTag(line)
  const labelWeight = /^(.*?)\s+(\d+(?:\.\d+)?)\s*(?:·|$)/.exec(tag)
  return {
    line,
    section,
    dimLabel: labelWeight?.[1] ?? '',
    weight: Number(labelWeight?.[2] ?? 0),
    text: line.slice(tag.length + 5),
    pinned: isPinned({ section }),
    redline: isRedline({ section }),
  }
}

const parseLines = (text) => {
  let section = ''
  return String(text ?? '').split('\n').map((line) => {
    if (isHeading(line)) section = line
    return { line, section }
  })
}
const joinLines = (rows) => rows.map(({ line }) => line).join('\n')

function filterScopeLines(rows, currentScopeId) {
  const dropped = []
  const kept = rows.filter((row) => {
    const project = /·\s*project(?::(.*?))?(?:·\s*(?:已确认|我的观察))?$/.exec(entryTag(row.line))
    if (project === null || (project[1] !== undefined && project[1] === currentScopeId)) return true
    dropped.push(row)
    return false
  })
  const emptySections = new Set(dropped.map((row) => row.section))
  for (const row of kept) {
    if (isEntry(row)) emptySections.delete(row.section)
  }
  const scoped = kept.filter((row) => !emptySections.has(row.section) || (!isHeading(row.line) && !isBlank(row)))
  return { rows: scoped, dropped }
}

/** 其他项目的条目不能进入本轮的注入块。 */
export function filterForeignScope(md, currentScopeId) {
  const scoped = filterScopeLines(parseLines(md), currentScopeId)
  return { text: scoped.dropped.length === 0 ? md : joinLines(scoped.rows), dropped: scoped.dropped.length }
}

export function weightOfLine(line) {
  return injectionEntry({ line: String(line ?? ''), section: '' }).weight
}

/**
 * 保底条数：只对「可筛条目」（非红线段）算。
 * 线索少的轮次（「继续」「对的」）不能把画像清空 —— 那是画像最该起作用的时候。
 * 条数少时按比例保底，保证闸门仍然真的在筛（6 条保 4 条、25 条保 12 条）。
 */
export function floorFor(filterableTotal, minKeep = DEFAULT_MIN_KEEP) {
  const limit = Number.isFinite(Number(minKeep)) && Number(minKeep) > 0 ? Number(minKeep) : DEFAULT_MIN_KEEP
  return Math.min(limit, Math.max(2, Math.ceil(filterableTotal * 0.6)))
}

const toQuery = (query) => (query instanceof Set ? query : relationBigrams(query))

const shares = (text, query) => {
  if (query.size === 0) return false
  for (const gram of relationBigrams(text)) if (query.has(gram)) return true
  return false
}

/**
 * 唯一判定：返回哪些进、哪些靠保底进、哪些被挡。
 * items: [{ text, weight, redline }]，顺序即展示顺序。
 */
export function decideCarried(items, queryText, opts = {}) {
  // 环境变量兜底：DSH_PROFILE_MIN_KEEP 写坏时退回默认，不能让闸门失效。
  const minKeep = opts.minKeep ?? process.env.DSH_PROFILE_MIN_KEEP ?? DEFAULT_MIN_KEEP
  const query = toQuery(queryText)
  const all = Array.isArray(items) ? items : []
  const redline = all.filter((item) => item.redline === true)
  const rest = all.filter((item) => item.redline !== true)
  if (query.size === 0) {
    return { carried: all, hit: rest, filled: [], dropped: [], floor: 0 }
  }
  const hit = rest.filter((item) => shares(item.text, query))
  const spare = rest.filter((item) => !hit.includes(item))
  const floor = floorFor(rest.length, minKeep)
  const need = Math.max(0, Math.min(floor - hit.length, spare.length))
  const filled = spare
    .map((item, index) => ({ item, index, weight: Number(item.weight ?? 0) }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
    .slice(0, need)
    .map((row) => row.item)
  const dropped = spare.filter((item) => !filled.includes(item))
  return { carried: [...redline, ...hit, ...filled], hit, filled, dropped, floor }
}

/**
 * 注入用的 Markdown 视图：按行扫描，用 decideCarried 决定去留，再拼回去。
 * 保留原有分段顺序与标题；被保底带回的条目单列一段，让模型分得清「因为相关」还是「因为重要」。
 */
function gateRelevance(rows, userText, opts) {
  const query = toQuery(userText)
  if (query.size === 0) return { rows, dropped: [], filled: [], floor: 0 }
  const entries = rows.filter(isEntry).map((row) => ({
    row, text: row.line, weight: weightOfLine(row.line), redline: isRedline(row) || isPinned(row),
  }))
  if (entries.length === 0) return { rows, dropped: [], filled: [], floor: 0 }
  const verdict = decideCarried(entries, query, opts)
  const filled = verdict.filled.map(({ row }) => row)
  const filledSet = new Set(filled)
  const keptRows = new Set(verdict.carried.map(({ row }) => row).filter((row) => !filledSet.has(row)))
  const kept = []
  let heading
  for (const row of rows) {
    if (isHeading(row.line)) {
      heading = row
    } else if (!isEntry(row)) {
      kept.push(row)
    } else if (keptRows.has(row)) {
      if (heading !== undefined) kept.push(heading)
      heading = undefined
      kept.push(row)
    }
  }

  const blank = { line: '' }
  if (filled.length > 0) kept.push(blank, { line: '## 保底带入（本轮字面无关，按权重补足）' }, ...filled)
  const compact = kept.filter((row, index) => index === 0 || !isBlank(row) || !isBlank(kept[index - 1]))
  while (compact.length > 0 && isBlank(compact.at(-1))) compact.pop()
  const dropped = verdict.dropped.map(({ row }) => row)
  if (dropped.length > 0) {
    compact.push(blank, { line: `（另有 ${dropped.length} 条与本次无关的条目未带入；需要时可让我按关键词查。）` })
  }
  compact.push(blank)
  return { rows: compact, dropped, filled, floor: verdict.floor }
}

export function relevantOnly(md, userText, opts = {}) {
  const verdict = gateRelevance(parseLines(md), userText, opts)
  return { text: joinLines(verdict.rows), dropped: verdict.dropped.length, filled: verdict.filled.length }
}

const TRUNCATION = '…（画像正文已按 maxChars 截断）'

function completeLines(rows, limit) {
  let end = 0
  let used = 0
  for (const { line } of rows) {
    used += line.length + (end === 0 ? 0 : 1)
    if (used > limit) break
    end += 1
  }
  return end
}

function updateCount(text, count) {
  return text.replace(/^(> 生成于 [^\n]*，本次带入 )\d+( 条)$/m, (_, prefix, suffix) => prefix + count + suffix)
}

function budgetLines(rows, limit, legacy = false) {
  const raw = joinLines(rows)
  if (!Number.isFinite(limit) || limit <= 0 || raw.length <= limit) return { text: raw, rows }
  if (legacy) {
    const slice = raw.slice(0, limit)
    const newline = slice.lastIndexOf('\n')
    const body = newline > limit * 0.5 ? slice.slice(0, newline) : slice
    return { text: `${body}\n${TRUNCATION}`, rows: rows.slice(0, completeLines(rows, body.length)) }
  }

  // 注入产物里版本行、置顶与红线排在普通条目之前，预算再小也要保留它们。
  const endOfHeader = rows.findLastIndex(({ line }) => line.startsWith('# ') || line.startsWith('> ')) + 1
  const required = Math.max(endOfHeader, rows.findLastIndex((row) => isEntry(row) && (isPinned(row) || isRedline(row))) + 1)
  let end = Math.max(required, completeLines(rows, limit))
  while (end > required && (isBlank(rows[end - 1]) || isHeading(rows[end - 1].line))) end -= 1
  const kept = rows.slice(0, end)
  const body = joinLines(kept).trimEnd()
  return { text: body === '' ? TRUNCATION : `${body}\n${TRUNCATION}`, rows: kept }
}

export function applyBudget(text, limit, legacy = false) {
  const budgeted = budgetLines(parseLines(text), limit, legacy)
  return legacy ? budgeted.text : updateCount(budgeted.text, budgeted.rows.filter(isEntry).length)
}

/** 宿主与 explain 共用同一份逐行去留结果。 */
export function selectInjection(text, scopeId, userText, options = {}) {
  const rows = parseLines(text)
  const scoped = scopeId === undefined ? { rows, dropped: [] } : filterScopeLines(rows, scopeId)
  const gated = options.relevantOnly === false
    ? { rows: scoped.rows, dropped: [], filled: [], floor: 0 }
    : gateRelevance(scoped.rows, userText, options)
  const budgeted = budgetLines(gated.rows, options.maxChars, options.legacy)
  const carried = new Set(budgeted.rows.filter(isEntry))
  return {
    text: options.legacy ? budgeted.text : updateCount(budgeted.text, carried.size),
    entries: rows.filter(isEntry),
    carried,
    foreign: new Set(scoped.dropped),
    unrelated: new Set(gated.dropped),
    filled: new Set(gated.filled.filter((row) => carried.has(row))),
    floor: gated.floor,
  }
}
