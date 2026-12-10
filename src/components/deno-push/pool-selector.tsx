/**
 * pool-selector.tsx — Deno Push 页上的「订阅池」卡片(P-009a,只读)。
 *
 * 拉 `GET /pools`,列出每个池的 name / id / role / priority / nodeCount / enabled /
 * subscribeEnabled / updatedAt,点一行选中,选中的 poolId 记进设置文件(非密钥)。
 * 没有记忆或记忆的池不在了,回到 DEFAULT_POOL_ID(paid-primary)。
 *
 * **失败只在这张卡片里显示。** 拉不到池列表(旧服务端、没配数据库、密钥错、断网)
 * 不弹全局错误、不往外抛,页面其它功能(扫描、推送、服务开关)照常可用。
 *
 * 本组件不发布、不改池。选中的池通过 onPoolChange 交给页面,作为「发布到池」(P-010,
 * pool-publish.tsx)的目标;refreshToken 变了就重新拉一次(发布后 nodeCount 会变)。
 * 原来的「推送选中」仍走 /push。
 */

import { RefreshRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Card,
  CircularProgress,
  Radio,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DEFAULT_POOL_ID,
  type DenoPushSettings,
  fetchPools,
  PoolsError,
  type PoolView,
  resolvePoolId,
  savePoolId,
} from '@/services/deno-push'

interface Props {
  settings: DenoPushSettings
  /** 选中的池(含 nodeCount)。列表没拉到时是 null */
  onPoolChange?: (pool: PoolView | null) => void
  /** 变了就重新拉池列表 */
  refreshToken?: number
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ok'; pools: PoolView[] }
  | { kind: 'error'; error: PoolsError }

const P = 'layout.components.denoPushPools'

function formatTime(s: string): string {
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s || '-' : d.toLocaleString()
}

const PoolSelector = ({ settings, onPoolChange, refreshToken = 0 }: Props) => {
  const { t } = useTranslation()
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [selected, setSelected] = useState(settings.poolId || DEFAULT_POOL_ID)
  /** 记忆的池不在列表里时,记下原来那个 id,给一句提示 */
  const [missing, setMissing] = useState<string | null>(null)
  const [saveError, setSaveError] = useState('')
  /**
   * 「记住的」池。不能直接读 settings.poolId:那是父组件进页面时读的一份,
   * 这里选过之后它不会变,点「刷新」就会被旧值拉回去。
   */
  const savedRef = useRef(settings.poolId || DEFAULT_POOL_ID)

  const load = useCallback(async () => {
    setState({ kind: 'loading' })
    try {
      const pools = await fetchPools(settings)
      const saved = savedRef.current
      const id = resolvePoolId(pools, saved)
      setSelected(id)
      setMissing(pools.length > 0 && id !== saved ? saved : null)
      setState({ kind: 'ok', pools })
    } catch (e) {
      const err =
        e instanceof PoolsError ? e : new PoolsError('network', String(e))
      setState({ kind: 'error', error: err })
    }
  }, [settings])

  useEffect(() => {
    void load()
  }, [load, refreshToken])

  const choose = async (id: string) => {
    if (id === selected) return
    setSelected(id)
    savedRef.current = id
    setMissing(null)
    setSaveError('')
    try {
      await savePoolId(id)
    } catch (e) {
      setSaveError(String(e))
    }
  }

  const errorText = (err: PoolsError) => {
    switch (err.code) {
      case 'not_configured':
        return t(`${P}.errors.not_configured`)
      case 'insecure':
        return t(`${P}.errors.insecure`)
      case 'unauthorized':
        return t(`${P}.errors.unauthorized`)
      case 'no_database':
        return t(`${P}.errors.no_database`)
      case 'outdated':
        return t(`${P}.errors.outdated`)
      case 'network':
        return t(`${P}.errors.network`, { detail: err.message })
      default:
        return t(`${P}.errors.http`, { detail: err.message })
    }
  }

  const yesNo = (v: boolean) => (v ? t(`${P}.yes`) : t(`${P}.no`))
  const current =
    state.kind === 'ok' ? state.pools.find((p) => p.id === selected) : undefined

  useEffect(() => {
    onPoolChange?.(current ?? null)
  }, [current, onPoolChange])

  return (
    <Card sx={{ p: 2, mb: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 0.5 }}>
        <Typography sx={{ fontWeight: 700 }}>{t(`${P}.title`)}</Typography>
        {current && (
          <Typography variant="body2" color="text.secondary">
            {t(`${P}.selected`, { name: current.name, id: current.id })}
          </Typography>
        )}
        <Box sx={{ flex: 1 }} />
        <Button
          size="small"
          variant="outlined"
          disabled={state.kind === 'loading'}
          startIcon={
            state.kind === 'loading' ? (
              <CircularProgress size={14} />
            ) : (
              <RefreshRounded fontSize="small" />
            )
          }
          onClick={() => void load()}
        >
          {t(`${P}.refresh`)}
        </Button>
      </Box>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', mb: 1 }}
      >
        {t(`${P}.hint`)}
      </Typography>

      {state.kind === 'loading' && (
        <Typography variant="body2" color="text.secondary">
          {t(`${P}.loading`)}
        </Typography>
      )}

      {state.kind === 'error' && (
        <Box sx={{ p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="body2" color="error">
            {errorText(state.error)}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t(`${P}.failedNote`)}
          </Typography>
        </Box>
      )}

      {state.kind === 'ok' && state.pools.length === 0 && (
        <Typography variant="body2" color="text.secondary">
          {t(`${P}.empty`)}
        </Typography>
      )}

      {state.kind === 'ok' && state.pools.length > 0 && (
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell padding="checkbox" />
              <TableCell>{t(`${P}.columns.name`)}</TableCell>
              <TableCell>{t(`${P}.columns.id`)}</TableCell>
              <TableCell>{t(`${P}.columns.role`)}</TableCell>
              <TableCell align="right">{t(`${P}.columns.priority`)}</TableCell>
              <TableCell align="right">{t(`${P}.columns.nodeCount`)}</TableCell>
              <TableCell>{t(`${P}.columns.enabled`)}</TableCell>
              <TableCell>{t(`${P}.columns.subscribeEnabled`)}</TableCell>
              <TableCell>{t(`${P}.columns.updatedAt`)}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {state.pools.map((p) => (
              <TableRow
                key={p.id}
                hover
                selected={p.id === selected}
                sx={{ cursor: 'pointer', opacity: p.enabled ? 1 : 0.55 }}
                onClick={() => void choose(p.id)}
              >
                <TableCell padding="checkbox">
                  <Radio
                    size="small"
                    checked={p.id === selected}
                    value={p.id}
                  />
                </TableCell>
                <TableCell>{p.name}</TableCell>
                <TableCell sx={{ fontFamily: 'monospace' }}>{p.id}</TableCell>
                <TableCell>{p.role}</TableCell>
                <TableCell align="right">{p.priority}</TableCell>
                <TableCell align="right">{p.nodeCount}</TableCell>
                <TableCell>{yesNo(p.enabled)}</TableCell>
                <TableCell>{yesNo(p.subscribeEnabled)}</TableCell>
                <TableCell>{formatTime(p.updatedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {missing && (
        <Typography
          variant="caption"
          color="warning.main"
          sx={{ display: 'block', mt: 1 }}
        >
          {t(`${P}.fallback`, { id: missing, fallback: selected })}
        </Typography>
      )}
      {saveError && (
        <Typography
          variant="caption"
          color="error"
          sx={{ display: 'block', mt: 1 }}
        >
          {t(`${P}.saveFailed`, { error: saveError })}
        </Typography>
      )}
    </Card>
  )
}

export default PoolSelector
