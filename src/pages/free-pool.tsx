/**
 * free-pool.tsx —— 「免费池」页:查看 nodes-sub 抓到的免费节点池,并把勾选的发布到 free-published。
 *
 *   1. 顶部   定时抓取的健康状态(GET /free/status):颜色 + 一句话 + 最近一轮各源结果,
 *             以及池子总数、协议分布
 *   2. 列表   GET /free/pool?format=json 的节点(虚拟化,几千条不卡)
 *   3. 复制   全部 / 选中的分享链接,每行一条
 *   4. 发布   选中的节点发布到 free-published 池(#30,components/free-pool/free-publish.tsx)
 *   5. 实测   「实测一轮」:拉池 → 探针测 → 上报 /free/verify(#57,components/free-pool/free-verify.tsx)
 *
 * 不改本机配置;实测用独立探针进程,发布和实测都不改变本地列表。
 * 服务地址和密钥复用 Deno Push 的设置(services/deno-push.ts 的 loadSettings),
 * 在设置页的「Deno Push」一节里填,这里不提供编辑。
 *
 * 两个接口各自出错各自提示:/free/status 是新接口,服务端没更新时它 404,
 * 但 /free/pool 可能照样能用 —— 不能因为一个失败就整页什么都不显示。
 */

import { ContentCopyRounded, RefreshRounded } from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material'
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BasePage } from '@/components/base'
import FreePublish from '@/components/free-pool/free-publish'
import FreeVerify from '@/components/free-pool/free-verify'
import FreePoolTable from '@/components/free-pool/pool-table'
import { loadSettings } from '@/services/deno-push'
import {
  type FreePool,
  FreePoolError,
  type FreeStatus,
  fetchFreePool,
  fetchFreeStatus,
  harvestLabel,
  POOL_FETCH_LIMIT,
  shareLinksOf,
} from '@/services/free-pool'
import { showNotice } from '@/services/notice-service'

type Loaded<T> = { ok: true; data: T } | { ok: false; error: unknown }

const ROUND_GRID: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(100px,1fr) 56px 64px 64px minmax(120px,2fr)',
  gap: '2px 12px',
  fontSize: 12,
  alignItems: 'center',
}
const NUM: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' }
const ELLIPSIS: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const HEALTH_SEVERITY = {
  success: 'success',
  warning: 'warning',
  error: 'error',
  default: 'info',
} as const

function settle<T>(p: Promise<T>): Promise<Loaded<T>> {
  return p.then(
    (data): Loaded<T> => ({ ok: true, data }),
    (error: unknown): Loaded<T> => ({ ok: false, error }),
  )
}

const FreePoolPage = () => {
  const { t } = useTranslation()

  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<Loaded<FreeStatus> | null>(null)
  const [pool, setPool] = useState<Loaded<FreePool> | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [proto, setProto] = useState('')
  const deferredQuery = useDeferredValue(query)

  /** 错误 -> 人话。FreePoolError 按 kind 翻译,其它异常给通用提示 + 原文。 */
  const errorText = useCallback(
    (e: unknown): { text: string; detail: string } => {
      if (e instanceof FreePoolError) {
        return { text: t(`layout.freePool.errors.${e.kind}`), detail: e.detail }
      }
      return { text: t('layout.freePool.errors.unknown'), detail: String(e) }
    },
    [t],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const settings = await loadSettings()
      const [s, p] = await Promise.all([
        settle(fetchFreeStatus(settings)),
        settle(fetchFreePool(settings, POOL_FETCH_LIMIT)),
      ])
      setStatus(s)
      setPool(p)
      // 刷新后只保留还在池子里的勾选
      if (p.ok) {
        const alive = new Set(p.data.nodes.map((n) => n.uriHash))
        setChosen((prev) => new Set([...prev].filter((h) => alive.has(h))))
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const nodes = useMemo(() => (pool?.ok ? pool.data.nodes : []), [pool])
  const protos = useMemo(() => [...new Set(nodes.map((n) => n.proto))].sort(), [nodes])

  const shown = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase()
    return nodes.filter(
      (n) =>
        (!proto || n.proto === proto) &&
        (!q ||
          n.name.toLowerCase().includes(q) ||
          n.server.toLowerCase().includes(q) ||
          n.sourceId.toLowerCase().includes(q)),
    )
  }, [nodes, proto, deferredQuery])

  const onToggle = useCallback((uriHash: string) => {
    setChosen((prev) => {
      const next = new Set(prev)
      if (next.has(uriHash)) next.delete(uriHash)
      else next.add(uriHash)
      return next
    })
  }, [])

  const copy = useCallback(
    async (rows: { uri: string }[]) => {
      try {
        await navigator.clipboard.writeText(shareLinksOf(rows))
        showNotice.success(t('layout.freePool.copied', { count: rows.length }))
      } catch (e) {
        showNotice.error(t('layout.freePool.copyFailed', { error: String(e) }))
      }
    },
    [t],
  )

  const chosenRows = useMemo(
    () => nodes.filter((n) => chosen.has(n.uriHash)),
    [nodes, chosen],
  )

  const renderError = (e: unknown, title: string) => {
    const { text, detail } = errorText(e)
    return (
      <Alert severity="error" sx={{ mb: 1.5 }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
        <Typography variant="body2">{text}</Typography>
        {detail && (
          <Typography variant="caption" sx={{ opacity: 0.75, wordBreak: 'break-all' }}>
            {t('layout.freePool.errors.detail', { detail })}
          </Typography>
        )}
      </Alert>
    )
  }

  const renderStatus = () => {
    if (!status) return null
    if (!status.ok) return renderError(status.error, t('layout.freePool.statusUnavailable'))
    const { harvest, pool: ps } = status.data
    const label = harvestLabel(harvest.state)
    return (
      <Card variant="outlined" sx={{ p: 1.5, mb: 1.5 }}>
        <Alert severity={HEALTH_SEVERITY[label.color]} sx={{ mb: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Chip
              size="small"
              color={label.color}
              label={t(`layout.freePool.health.${label.key}`)}
            />
            <Typography variant="body2">{harvest.message}</Typography>
          </Box>
          <Typography variant="caption" component="div" sx={{ mt: 0.5, opacity: 0.8 }}>
            {harvest.lastRunAt
              ? t('layout.freePool.health.lastRun', {
                  time: new Date(harvest.lastRunAt).toLocaleString(),
                  hours: harvest.hoursSinceLastRun ?? '?',
                })
              : t('layout.freePool.health.lastRunNever')}
          </Typography>
          {harvest.missingSources.length > 0 && (
            <Typography variant="caption" component="div" sx={{ opacity: 0.8 }}>
              {t('layout.freePool.health.missing', {
                list: harvest.missingSources.join(', '),
              })}
            </Typography>
          )}
        </Alert>

        {harvest.lastRound.length > 0 ? (
          <Box sx={{ ...ROUND_GRID, mb: 1.5, px: 0.5 }}>
            <b>{t('layout.freePool.round.source')}</b>
            <b>{t('layout.freePool.round.result')}</b>
            <b style={NUM}>{t('layout.freePool.round.parsed')}</b>
            <b style={NUM}>{t('layout.freePool.round.kept')}</b>
            <b>{t('layout.freePool.round.error')}</b>
            {harvest.lastRound.map((r) => (
              <RoundRow key={r.source} row={r} />
            ))}
          </Box>
        ) : (
          <Typography variant="caption" component="div" sx={{ mb: 1.5, opacity: 0.7 }}>
            {t('layout.freePool.round.empty')}
          </Typography>
        )}

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
          <Typography variant="body2">
            {t('layout.freePool.summary.total')}: <b>{ps.total}</b>
          </Typography>
          <Typography variant="body2">
            {t('layout.freePool.summary.creds')}: <b>{ps.creds}</b>
          </Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
            <Typography variant="body2">{t('layout.freePool.summary.byProto')}:</Typography>
            {ps.byProto.map((p) => (
              <Chip key={p.proto} size="small" variant="outlined" label={`${p.proto} ${p.n}`} />
            ))}
          </Box>
        </Box>
      </Card>
    )
  }

  const renderPool = () => {
    if (!pool) return null
    if (!pool.ok) return renderError(pool.error, t('layout.freePool.poolUnavailable'))
    return (
      <>
        <FreePublish rows={chosenRows} />
        <Card variant="outlined" sx={{ p: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1 }}>
            <TextField
              size="small"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('layout.freePool.filter')}
              sx={{ minWidth: 220 }}
            />
            <TextField
              select
              size="small"
              value={proto}
              onChange={(e) => setProto(e.target.value)}
              sx={{ minWidth: 130 }}
            >
              <MenuItem value="">{t('layout.freePool.allProtos')}</MenuItem>
              {protos.map((p) => (
                <MenuItem key={p} value={p}>
                  {p}
                </MenuItem>
              ))}
            </TextField>
            <Button
              size="small"
              onClick={() => setChosen(new Set(shown.map((n) => n.uriHash)))}
              disabled={!shown.length}
            >
              {t('layout.freePool.selectAll')}
            </Button>
            <Button size="small" onClick={() => setChosen(new Set())} disabled={!chosen.size}>
              {t('layout.freePool.clearSelection')}
            </Button>
            <Typography variant="body2" sx={{ opacity: 0.8 }}>
              {t('layout.freePool.selected', { count: chosen.size })}
            </Typography>
            <Box sx={{ flex: 1 }} />
            <Button
              size="small"
              variant="outlined"
              startIcon={<ContentCopyRounded />}
              onClick={() => void copy(chosenRows)}
              disabled={!chosenRows.length}
            >
              {t('layout.freePool.copySelected')}
            </Button>
            <Button
              size="small"
              variant="contained"
              startIcon={<ContentCopyRounded />}
              onClick={() => void copy(nodes)}
              disabled={!nodes.length}
            >
              {t('layout.freePool.copyAll')}
            </Button>
          </Box>
          <Typography variant="caption" component="div" sx={{ mb: 1, opacity: 0.7 }}>
            {t('layout.freePool.summary.listed', { count: pool.data.count })}
          </Typography>
          {nodes.length ? (
            <FreePoolTable rows={shown} chosen={chosen} onToggle={onToggle} />
          ) : (
            <Typography variant="body2" sx={{ py: 4, textAlign: 'center', opacity: 0.7 }}>
              {t('layout.freePool.emptyList')}
            </Typography>
          )}
        </Card>
      </>
    )
  }

  return (
    <BasePage
      title={t('layout.freePool.title')}
      header={
        <Button
          size="small"
          variant="contained"
          startIcon={loading ? <CircularProgress size={14} /> : <RefreshRounded />}
          onClick={() => void refresh()}
          disabled={loading}
        >
          {t('layout.freePool.refresh')}
        </Button>
      }
      contentStyle={{ padding: 2 }}
    >
      <Box sx={{ p: 1.5 }}>
        <Typography variant="caption" component="div" sx={{ mb: 1.5, opacity: 0.7 }}>
          {t('layout.freePool.readOnlyHint')}
        </Typography>
        {loading && !status && !pool && (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
            <CircularProgress />
          </Box>
        )}
        {renderStatus()}
        <FreeVerify />
        {renderPool()}
      </Box>
    </BasePage>
  )
}

function RoundRow({ row }: { row: FreeStatus['harvest']['lastRound'][number] }) {
  const { t } = useTranslation()
  return (
    <>
      <span style={ELLIPSIS} title={row.source}>
        {row.source}
      </span>
      <span style={{ color: row.ok ? '#34c759' : '#ff3b30' }}>
        {row.ok ? t('layout.freePool.round.ok') : t('layout.freePool.round.failed')}
      </span>
      <span style={NUM}>{row.parsed}</span>
      <span style={NUM}>{row.kept}</span>
      <span style={ELLIPSIS} title={row.err}>
        {row.err}
      </span>
    </>
  )
}

export default FreePoolPage
