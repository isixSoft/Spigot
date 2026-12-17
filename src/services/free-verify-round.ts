/**
 * free-verify-round.ts —— 免费池页「实测一轮」的流程和状态机(Issue #57)。
 *
 *   idle → fetching(拉池)→ probing(探针测)→ reporting(上报 /free/verify)→ done
 *                                     任何一步出错 → error;用户取消 → cancelled
 *
 * 依赖全部注入(拉池 / 探针 / 上报 / 停探针),组件只负责展示,这里可以离线测。
 * 规格见 docs/FREE_VERIFY.md「界面行为」。
 */

import { type DenoPushSettings, loadSettings } from './deno-push'
import { type FreePool, FreePoolError, fetchFreePool } from './free-pool'
import {
  FreeVerifyError,
  type ParsedPool,
  parsePoolRows,
  postVerifyResults,
  probeStop,
  type ProbeOptions,
  type VerifyCandidate,
  type VerifyResult,
  type VerifySummary,
  verifyWithProbe,
} from './free-verify'

export type VerifyPhase =
  | 'idle'
  | 'fetching'
  | 'probing'
  | 'reporting'
  | 'done'
  | 'error'
  | 'cancelled'

/** 出错在哪一步。 */
export type VerifyStage = 'fetch' | 'probe' | 'report'

export interface VerifyRoundError {
  stage: VerifyStage
  /** 完整的 i18n key(layout.freePool...),界面直接 t(key)。 */
  key: string
  /** 原始错误文字,只做"详情"展示。 */
  detail: string
}

export interface VerifyRoundSummary {
  /** 拉到的池子行数 */
  total: number
  /** 解析成节点、送去测的条数 */
  parsed: number
  /** 解析不了而跳过的条数(不上报) */
  skipped: number
  ok: number
  failed: number
  /** ok 节点延迟的中位数(毫秒,取整);没有 ok 的为 null */
  medianMs: number | null
  /** 服务端分配的轮号(超过 10000 条分批时可能有多个) */
  rounds: number[]
  /** 服务端存下的条数 */
  saved: number
  /** 服务端跳过的条数(库里已没有这个节点) */
  serverSkipped: number
}

export interface VerifyRoundState {
  phase: VerifyPhase
  /** fetching 之后才有;done 时是完整汇总 */
  summary: VerifyRoundSummary
  error?: VerifyRoundError
}

export interface VerifyRoundDeps {
  fetchPool: () => Promise<Pick<FreePool, 'nodes'>>
  verify: (candidates: readonly VerifyCandidate[]) => Promise<VerifyResult[]>
  post: (results: readonly VerifyResult[]) => Promise<VerifySummary>
  /** 取消时调用(probeStop,幂等) */
  stop: () => Promise<void>
}

/** 一轮默认测多少条。每条最多 timeoutMs,并发 8 的话 200 条约两分钟。 */
export const VERIFY_LIMITS = [50, 100, 200, 500] as const
export const DEFAULT_VERIFY_LIMIT = 100

export function emptyRoundSummary(): VerifyRoundSummary {
  return {
    total: 0,
    parsed: 0,
    skipped: 0,
    ok: 0,
    failed: 0,
    medianMs: null,
    rounds: [],
    saved: 0,
    serverSkipped: 0,
  }
}

export const IDLE_STATE: VerifyRoundState = {
  phase: 'idle',
  summary: emptyRoundSummary(),
}

/** 是否在跑(按钮禁用 / 显示进度用)。 */
export function isRunning(phase: VerifyPhase): boolean {
  return phase === 'fetching' || phase === 'probing' || phase === 'reporting'
}

/** 只有拉池和探针阶段能取消;上报已经发出去,等它回来。 */
export function canCancel(phase: VerifyPhase): boolean {
  return phase === 'fetching' || phase === 'probing'
}

/** 中位数,偶数个取中间两个的平均;取整。空数组 null。 */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  const m = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
  return Math.round(m)
}

/** 探针结果 → ok / failed / 中位延迟。 */
export function tallyResults(
  results: readonly VerifyResult[],
): Pick<VerifyRoundSummary, 'ok' | 'failed' | 'medianMs'> {
  const lat: number[] = []
  let ok = 0
  for (const r of results) {
    if (!r.ok) continue
    ok++
    if (typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs))
      lat.push(r.latencyMs)
  }
  return { ok, failed: results.length - ok, medianMs: medianOf(lat) }
}

const PROBE_CODES = new Set([
  'PROBE_INVALID_INPUT',
  'PROBE_BUSY',
  'PROBE_SETUP_FAILED',
  'PROBE_SPAWN_FAILED',
  'PROBE_NOT_READY',
  'PROBE_CANCELLED',
])

/** invoke reject 的 CommandFailure `{ code, detail }`;别的形状返回 null。 */
function probeFailureOf(e: unknown): { code: string; detail: string } | null {
  if (!e || typeof e !== 'object') return null
  const { code, detail } = e as { code?: unknown; detail?: unknown }
  if (typeof code !== 'string') return null
  return { code, detail: typeof detail === 'string' ? detail : '' }
}

/** 是不是探针被 probe_stop 取消了。 */
export function isProbeCancelled(e: unknown): boolean {
  return probeFailureOf(e)?.code === 'PROBE_CANCELLED'
}

const V = 'layout.freePool.verify.errors'

/** 某一步的异常 → i18n key + 详情。 */
export function verifyErrorOf(
  stage: VerifyStage,
  e: unknown,
): VerifyRoundError {
  if (stage === 'fetch' && e instanceof FreePoolError) {
    return { stage, key: `layout.freePool.errors.${e.kind}`, detail: e.detail }
  }
  if (stage === 'probe') {
    const f = probeFailureOf(e)
    if (f && PROBE_CODES.has(f.code)) {
      return { stage, key: `${V}.probe.${f.code}`, detail: f.detail }
    }
    return {
      stage,
      key: `${V}.probe.unknown`,
      detail: f ? `${f.code}: ${f.detail}` : String(e),
    }
  }
  if (stage === 'report' && e instanceof FreeVerifyError) {
    return {
      stage,
      key: `${V}.report.${e.kind}`,
      detail: e.detail || e.message,
    }
  }
  return { stage, key: `${V}.unknown`, detail: String(e) }
}

/**
 * 跑一轮。每次状态变化回调 onProgress,返回最终状态(done / error / cancelled),不抛异常。
 *
 * 取消:signal 中止时立即调用 deps.stop()(探针命令随即以 PROBE_CANCELLED 失败);
 * 拉池阶段取消则等请求回来后不再往下走。上报阶段不可取消,结果照常返回 done。
 * 被取消的一轮不上报任何结果(没测完的节点不能算"不通")。
 */
export async function runVerifyRound(
  deps: VerifyRoundDeps,
  onProgress: (s: VerifyRoundState) => void = () => {},
  signal?: AbortSignal,
): Promise<VerifyRoundState> {
  let summary = emptyRoundSummary()
  let state: VerifyRoundState = { phase: 'idle', summary }
  const emit = (
    phase: VerifyPhase,
    error?: VerifyRoundError,
  ): VerifyRoundState => {
    state = {
      phase,
      summary: { ...summary, rounds: [...summary.rounds] },
      ...(error ? { error } : {}),
    }
    onProgress(state)
    return state
  }

  let reporting = false
  const onAbort = () => {
    if (!reporting) void deps.stop().catch(() => {})
  }
  if (signal?.aborted) return emit('cancelled')
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    emit('fetching')
    let parsed: ParsedPool
    try {
      const pool = await deps.fetchPool()
      parsed = parsePoolRows(pool.nodes)
      summary = {
        ...summary,
        total: pool.nodes.length,
        parsed: parsed.candidates.length,
        skipped: parsed.skipped,
      }
    } catch (e) {
      if (signal?.aborted) return emit('cancelled')
      return emit('error', verifyErrorOf('fetch', e))
    }
    if (signal?.aborted) return emit('cancelled')
    if (parsed.candidates.length === 0) return emit('done')

    emit('probing')
    let results: VerifyResult[]
    try {
      results = await deps.verify(parsed.candidates)
    } catch (e) {
      if (signal?.aborted || isProbeCancelled(e)) return emit('cancelled')
      return emit('error', verifyErrorOf('probe', e))
    }
    if (signal?.aborted) return emit('cancelled')
    summary = { ...summary, ...tallyResults(results) }
    if (results.length === 0) return emit('done')

    reporting = true
    emit('reporting')
    try {
      const s = await deps.post(results)
      summary = {
        ...summary,
        rounds: s.rounds,
        saved: s.saved,
        serverSkipped: s.skipped,
      }
    } catch (e) {
      if (e instanceof FreeVerifyError) {
        const c = e.completed
        summary = {
          ...summary,
          rounds: c.rounds,
          saved: c.saved,
          serverSkipped: c.skipped,
        }
      }
      return emit('error', verifyErrorOf('report', e))
    }
    return emit('done')
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 真实依赖:读设置 → fetchFreePool(limit) → verifyWithProbe → postVerifyResults。 */
export function defaultVerifyDeps(
  limit: number,
  probeOptions?: ProbeOptions,
  settingsOf: () => Promise<DenoPushSettings> = loadSettings,
): VerifyRoundDeps {
  let settings: Promise<DenoPushSettings> | null = null
  const getSettings = () => (settings ??= settingsOf())
  return {
    fetchPool: async () => fetchFreePool(await getSettings(), limit),
    verify: (candidates) => verifyWithProbe(candidates, probeOptions),
    post: async (results) => postVerifyResults(await getSettings(), results),
    stop: probeStop,
  }
}
