/**
 * pool-filter-api.ts — 修改池的 URL 过滤规则:`PATCH /pools/{poolId}`(P-012,Issue #31)。
 *
 * 服务端:nodes-sub routes/pools.ts 与 docs/POOL_MVP_SPEC.md 4.2(nodes-sub PR 45 / Issue #41)。
 * 客户端约定见 docs/AGENT-SPEC.md P-012。鉴权同 /push,走 deno-push.ts 的 authedFetch(B-2)。
 *
 * 服务端还没部署 PATCH 时,旧版 handlePools 对 `/pools/{id}` 落到最后的 404 {"error":"Not Found"},
 * 更旧的版本返回 HTML;新版对非 PATCH 方法返回 405。这些都归为 outdated(「服务端还没更新」)。
 */

import {
  authedFetch,
  type DenoPushSettings,
  InsecureEndpointError,
  looksHtml,
  type PoolView,
} from './deno-push'
import {
  checkRulesLimits,
  normalizeUrlFilterRules,
  type NormalizedUrlFilterRules,
  type RulesProblem,
  type UrlFilterRules,
} from './pool-filter'

/** 各 code 的条件见 docs/AGENT-SPEC.md P-012。message 只给日志看。 */
export type PoolFilterErrorCode =
  | 'not_configured'
  | 'invalid_pool'
  | 'invalid_rules'
  | 'insecure'
  | 'bad_request'
  | 'unauthorized'
  | 'pool_not_found'
  | 'outdated'
  | 'no_database'
  | 'bad_response'
  | 'http'
  | 'network'

export class PoolFilterError extends Error {
  readonly code: PoolFilterErrorCode
  readonly status?: number
  /** 服务端 JSON 里的 error 字段(有的话),界面会附在提示后面 */
  readonly detail: string
  /** invalid_rules 时本地校验的具体原因 */
  readonly problem?: RulesProblem
  constructor(
    code: PoolFilterErrorCode,
    message: string,
    opts: { status?: number; detail?: string; problem?: RulesProblem } = {},
  ) {
    super(message)
    this.name = 'PoolFilterError'
    this.code = code
    this.status = opts.status
    this.detail = opts.detail ?? ''
    this.problem = opts.problem
  }
}

/** 从 pushUrl 推出 `PATCH /pools/{poolId}` 的地址。pushUrl 不合法或 poolId 为空返回 null。 */
export function poolFilterUrlOf(pushUrl: string, poolId: string): string | null {
  if (!poolId) return null
  try {
    return new URL(`/pools/${encodeURIComponent(poolId)}`, pushUrl).toString()
  } catch {
    return null
  }
}

/** PATCH 请求体:两个字段总是都给,整体替换。 */
export function poolFilterPatchBody(rules: UrlFilterRules): NormalizedUrlFilterRules {
  return normalizeUrlFilterRules(rules)
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

/** 解析成功返回体 `{ ok, pool }`;缺 pool 或两个规则数组时抛 bad_response。 */
export function parsePoolFilterResult(data: unknown): PoolView {
  const pool = (data as { pool?: unknown } | null)?.pool
  if (
    !pool ||
    typeof pool !== 'object' ||
    !isStringArray((pool as PoolView).filterInclude) ||
    !isStringArray((pool as PoolView).filterExclude)
  ) {
    throw new PoolFilterError('bad_response', '返回体缺少 pool.filterInclude / filterExclude', {
      status: 200,
    })
  }
  return pool as PoolView
}

/**
 * 保存池的过滤规则,返回服务端更新后的池视图。
 * 失败抛 PoolFilterError;没配置、poolId 为空、规则超限、地址不过关(B-2)时**不发请求**。
 */
export async function savePoolFilter(
  settings: DenoPushSettings,
  poolId: string,
  rules: UrlFilterRules,
): Promise<PoolView> {
  if (!settings.pushUrl || !settings.pushKey) {
    throw new PoolFilterError('not_configured', '还没配好推送地址和密钥')
  }
  if (!poolId) throw new PoolFilterError('invalid_pool', '没有选中池')
  const body = poolFilterPatchBody(rules)
  const problem = checkRulesLimits(body)
  if (problem) throw new PoolFilterError('invalid_rules', `规则超过上限: ${problem.kind}`, { problem })
  const url = poolFilterUrlOf(settings.pushUrl, poolId)
  if (!url) throw new PoolFilterError('insecure', '推送地址不是合法的网址')

  let r: Response
  try {
    r = await authedFetch(url, settings.pushKey, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      connectTimeout: 15000,
    })
  } catch (e) {
    if (e instanceof InsecureEndpointError) throw new PoolFilterError('insecure', e.message)
    throw new PoolFilterError('network', String(e))
  }

  const status = r.status
  const text = await r.text().catch(() => '')
  const html = looksHtml(r.headers.get('content-type') ?? '', text)
  let data: unknown
  let parsed = false
  if (!html) {
    try {
      data = JSON.parse(text)
      parsed = true
    } catch {
      parsed = false
    }
  }
  const serverError =
    parsed && data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : ''
  const fail = (code: PoolFilterErrorCode) =>
    new PoolFilterError(code, `HTTP ${status}: ${text.slice(0, 120)}`, { status, detail: serverError })

  if (status === 401) throw fail('unauthorized')
  if (status === 503) throw fail('no_database')
  if (html || status === 405) throw fail('outdated')
  if (status === 404) {
    // 旧服务端没有 PATCH 路由时,handlePools 落到最后的 {"error":"Not Found"}
    throw fail(parsed && serverError && serverError !== 'Not Found' ? 'pool_not_found' : 'outdated')
  }
  if (status === 400) throw fail('bad_request')
  if (!r.ok) throw fail('http')
  if (!parsed) {
    throw new PoolFilterError('bad_response', `不是 JSON: ${text.slice(0, 120)}`, { status })
  }
  return parsePoolFilterResult(data)
}
