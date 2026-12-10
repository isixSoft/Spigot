/**
 * pool-filter.ts — 池 URL 过滤规则的本地实现(P-012,Issue #31)。
 *
 * 逐条移植 nodes-sub `pool_filter.ts`(分支 claude/41-pool-filter-patch,提交 1e7448f),
 * 语义必须与服务端一致,用于发布前预览「会保留 / 会被过滤」的条数:
 *   - 匹配对象是完整 URI,不区分大小写;
 *   - 规则不含 `*` 时按子串匹配;含 `*` 时 `*` 匹配任意(含零个)字符,并整串匹配;
 *   - 保留 = (没有 include 规则 或 命中任一 include)且 不命中任一 exclude;
 *   - 两侧都为空 = 过滤关闭,全部保留。
 * 上限常量同服务端(POOL_MVP_SPEC 4.2)。客户端约定见 docs/AGENT-SPEC.md P-012。
 *
 * 本文件是纯函数,不发请求;PATCH 请求在 pool-filter-api.ts。
 */

export interface UrlFilterRules {
  filterInclude?: readonly unknown[] | null
  filterExclude?: readonly unknown[] | null
}

export interface NormalizedUrlFilterRules {
  filterInclude: string[]
  filterExclude: string[]
}

/** 每侧(include / exclude 各自)规范化后最多多少条。同服务端 MAX_FILTER_RULES。 */
export const MAX_FILTER_RULES = 100
/** 单条规则 trim 后最多多少字符。同服务端 MAX_FILTER_RULE_LENGTH。 */
export const MAX_FILTER_RULE_LENGTH = 200

/** 规则列表规范化:只留字符串,trim,丢空白,保序,不去重。 */
export function normalizeFilterRules(rules: unknown): string[] {
  if (!Array.isArray(rules)) return []
  const out: string[] = []
  for (const r of rules) {
    if (typeof r !== 'string') continue
    const v = r.trim()
    if (!v) continue
    out.push(v)
  }
  return out
}

export function normalizeUrlFilterRules(rules?: UrlFilterRules | null): NormalizedUrlFilterRules {
  return {
    filterInclude: normalizeFilterRules(rules?.filterInclude),
    filterExclude: normalizeFilterRules(rules?.filterExclude),
  }
}

export function hasActiveUrlFilterRules(rules?: UrlFilterRules | null): boolean {
  const n = normalizeUrlFilterRules(rules)
  return n.filterInclude.length > 0 || n.filterExclude.length > 0
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 一条规则匹配完整 URI(不区分大小写)。
 * - `*` 匹配零个或多个字符,整串匹配;
 * - 不含 `*` 时按子串匹配。
 */
export function matchUrlFilterPattern(uri: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase()
  if (!p) return false
  const u = (uri ?? '').toLowerCase()
  if (!p.includes('*')) return u.includes(p)
  // 和服务端一样不加 s 标志(`.` 不匹配换行);URI 里本来就不该有换行
  const re = new RegExp('^' + p.split('*').map(escapeRegExp).join('.*') + '$')
  return re.test(u)
}

export function matchesAnyUrlFilterPattern(uri: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (matchUrlFilterPattern(uri, p)) return true
  }
  return false
}

/** 保留 = included && !excluded;没有任何规则时全部保留。 */
export function shouldKeepUriByUrlFilter(uri: string, rules?: UrlFilterRules | null): boolean {
  const n = normalizeUrlFilterRules(rules)
  if (n.filterInclude.length === 0 && n.filterExclude.length === 0) return true
  const included =
    n.filterInclude.length === 0 || matchesAnyUrlFilterPattern(uri, n.filterInclude)
  if (!included) return false
  const excluded =
    n.filterExclude.length > 0 && matchesAnyUrlFilterPattern(uri, n.filterExclude)
  return !excluded
}

export interface UrlFilterResult<T> {
  kept: T[]
  removed: T[]
  received: number
  keptCount: number
  removedCount: number
  active: boolean
  rules: NormalizedUrlFilterRules
}

/** 按规则过滤;规则不生效时原样返回。getUri 取要匹配的完整 URI。 */
export function filterItemsByUrlRules<T>(
  items: readonly T[],
  rules: UrlFilterRules | null | undefined,
  getUri: (item: T) => string,
): UrlFilterResult<T> {
  const normalized = normalizeUrlFilterRules(rules)
  const active = normalized.filterInclude.length > 0 || normalized.filterExclude.length > 0
  if (!active) {
    const kept = [...items]
    return {
      kept,
      removed: [],
      received: items.length,
      keptCount: kept.length,
      removedCount: 0,
      active: false,
      rules: normalized,
    }
  }
  const kept: T[] = []
  const removed: T[] = []
  for (const item of items) {
    if (shouldKeepUriByUrlFilter(getUri(item), normalized)) kept.push(item)
    else removed.push(item)
  }
  return {
    kept,
    removed,
    received: items.length,
    keptCount: kept.length,
    removedCount: removed.length,
    active: true,
    rules: normalized,
  }
}

export function filterUrisByUrlRules(
  uris: readonly string[],
  rules?: UrlFilterRules | null,
): UrlFilterResult<string> {
  return filterItemsByUrlRules(uris, rules, (u) => u)
}

// ---------------------------------------------------------------- 编辑框 ↔ 规则

/** 多行文本(每行一条)→ 规则数组,规范化同服务端。 */
export function rulesFromText(text: string): string[] {
  return normalizeFilterRules(text.split(/\r?\n/))
}

/** 规则数组 → 多行文本。非数组按空。 */
export function rulesToText(rules: unknown): string {
  return normalizeFilterRules(rules).join('\n')
}

/** 本地校验超限的原因,对应服务端 validatePoolFilterPatch 的上限检查。 */
export type RulesProblem =
  | { kind: 'too_many'; field: keyof NormalizedUrlFilterRules; max: number }
  | { kind: 'too_long'; field: keyof NormalizedUrlFilterRules; line: number; max: number }

/** 规范化后的规则是否超过服务端上限。不超返回 null。line 从 1 开始数(规范化后的第几条)。 */
export function checkRulesLimits(rules: NormalizedUrlFilterRules): RulesProblem | null {
  for (const field of ['filterInclude', 'filterExclude'] as const) {
    const list = rules[field]
    for (let i = 0; i < list.length; i++) {
      if (list[i].length > MAX_FILTER_RULE_LENGTH) {
        return { kind: 'too_long', field, line: i + 1, max: MAX_FILTER_RULE_LENGTH }
      }
    }
    if (list.length > MAX_FILTER_RULES) {
      return { kind: 'too_many', field, max: MAX_FILTER_RULES }
    }
  }
  return null
}

// ---------------------------------------------------------------- 发布预览

/** 同服务端 pool_store.ts normalizeUri:trim,去掉 `#` 及之后,再 trim。 */
export function normalizeUri(uri: string): string {
  const trimmed = (uri ?? '').trim()
  const hashAt = trimmed.indexOf('#')
  return (hashAt >= 0 ? trimmed.slice(0, hashAt) : trimmed).trim()
}

export interface FilterPreview {
  /** 规则是否生效(两侧都空 = 不生效) */
  active: boolean
  /** 不会被过滤的条数(含服务端会计入 skipped 的空 uri 行) */
  kept: number
  /** 会被过滤的条数,应等于发布返回的 filtered */
  filtered: number
}

/**
 * 发布预览:口径同服务端 applyUrlFilterToPoolNodeInputs —— 只有「去掉 # 后 uri 非空」且
 * 不满足规则的行计入 filtered;空 uri 的行留给服务端计 skipped,这里算进 kept。
 */
export function previewFilter(
  nodes: readonly { uri?: unknown }[],
  rules?: UrlFilterRules | null,
): FilterPreview {
  if (!hasActiveUrlFilterRules(rules)) {
    return { active: false, kept: nodes.length, filtered: 0 }
  }
  const normalized = normalizeUrlFilterRules(rules)
  let filtered = 0
  for (const n of nodes) {
    const uri = n && typeof n.uri === 'string' ? n.uri : ''
    if (normalizeUri(uri) && !shouldKeepUriByUrlFilter(uri, normalized)) filtered++
  }
  return { active: true, kept: nodes.length - filtered, filtered }
}

/** 两份规则规范化后是否相同(判断编辑框有没有未保存修改)。 */
export function sameRules(a?: UrlFilterRules | null, b?: UrlFilterRules | null): boolean {
  const x = normalizeUrlFilterRules(a)
  const y = normalizeUrlFilterRules(b)
  return (
    JSON.stringify(x.filterInclude) === JSON.stringify(y.filterInclude) &&
    JSON.stringify(x.filterExclude) === JSON.stringify(y.filterExclude)
  )
}

// ---------------------------------------------------------------- 编辑框状态(界面用,纯函数便于测试)

/** 池视图里编辑器用到的字段(deno-push.ts PoolView 的子集)。 */
export interface PoolRulesView {
  id: string
  filterInclude: readonly string[]
  filterExclude: readonly string[]
}

export interface FilterDraft {
  /** 编辑框对应的池 */
  poolId: string
  /** 载入编辑框时服务端的规则;用来判断有没有未保存修改 */
  base: NormalizedUrlFilterRules
  /** 「只保留」编辑框原文 */
  include: string
  /** 「排除」编辑框原文 */
  exclude: string
}

export function draftOf(pool: PoolRulesView): FilterDraft {
  const base = normalizeUrlFilterRules(pool)
  return {
    poolId: pool.id,
    base,
    include: rulesToText(base.filterInclude),
    exclude: rulesToText(base.filterExclude),
  }
}

/** 编辑框当前内容对应的规则(即保存时的请求体)。 */
export function rulesOfDraft(d: FilterDraft): NormalizedUrlFilterRules {
  return { filterInclude: rulesFromText(d.include), filterExclude: rulesFromText(d.exclude) }
}

export function isDraftDirty(d: FilterDraft): boolean {
  return !sameRules(d.base, rulesOfDraft(d))
}

/**
 * 池列表给了新的池对象时,编辑框该变成什么:
 *   - pool 为 null(池列表在重新加载/加载失败):保持原样,不丢输入;
 *   - 换了池:换成那个池的规则;
 *   - 同一个池、规则没变:保持原样;
 *   - 同一个池、规则变了:没有未保存修改就跟上服务端;有修改就只更新 base,输入不动。
 */
export function nextDraft(cur: FilterDraft | null, pool: PoolRulesView | null): FilterDraft | null {
  if (!pool) return cur
  if (!cur || cur.poolId !== pool.id) return draftOf(pool)
  const fresh = draftOf(pool)
  if (sameRules(cur.base, fresh.base)) return cur
  return isDraftDirty(cur) ? { ...cur, base: fresh.base } : fresh
}

/**
 * 保存结束后编辑框该变成什么。失败:原样返回(**不丢用户输入**)。
 * 成功:还是同一个池就用服务端返回的规则回填;保存期间切到了别的池就不动。
 */
export function draftAfterSave(
  cur: FilterDraft | null,
  poolId: string,
  saved: PoolRulesView | null,
): FilterDraft | null {
  if (!saved || !cur || cur.poolId !== poolId) return cur
  return draftOf(saved)
}
