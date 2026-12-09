/**
 * pool-publish.tsx — Deno Push 页上的「发布到池」卡片(P-010)。
 *
 * 把节点表里当前勾选的节点发布到池卡片里选中的池:`POST /pools/{poolId}/publish`
 * (services/deno-push.ts 的 publishToPool,走 authedFetch 的 HTTPS 检查)。
 * 模式 replace / append,默认 replace;replace 前二次确认,写明将被替换的现有条数
 * (池列表里的 nodeCount)。成功后显示服务端返回的五个计数,并通知页面刷新池列表。
 *
 * 失败只在这张卡片里显示,不影响原来的「推送选中」(/push)。
 * 客户端约定见 docs/AGENT-SPEC.md P-010。
 */

import { PublishRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Card,
  CircularProgress,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  type DenoPushSettings,
  type NodeRow,
  publishToPool,
  PublishError,
  type PublishMode,
  type PublishResult,
  type PoolView,
  toPublishNodes,
} from '@/services/deno-push'

interface Props {
  settings: DenoPushSettings
  /** 池卡片里选中的池;列表没拉到时是 null,不能发布 */
  pool: PoolView | null
  /** 节点表里当前勾选的行 */
  rows: NodeRow[]
  /** 页面上别的操作进行中时禁用 */
  disabled?: boolean
  /** 发布成功后调用(页面用它刷新池列表) */
  onPublished?: () => void
}

const P = 'layout.components.denoPushPublish'

const PoolPublish = ({ settings, pool, rows, disabled, onPublished }: Props) => {
  const { t } = useTranslation()
  const [mode, setMode] = useState<PublishMode>('replace')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PublishResult | null>(null)
  const [error, setError] = useState<PublishError | null>(null)

  const nodes = toPublishNodes(rows)

  const errorText = (err: PublishError) => {
    const detail = err.detail || err.message
    switch (err.code) {
      case 'not_configured':
      case 'invalid_pool':
      case 'insecure':
      case 'unauthorized':
      case 'outdated':
      case 'no_database':
      case 'bad_response':
        return t(`${P}.errors.${err.code}`)
      case 'bad_request':
        return t(`${P}.errors.bad_request`, { detail })
      case 'pool_not_found':
        return t(`${P}.errors.pool_not_found`, { id: pool?.id ?? '' })
      case 'network':
        return t(`${P}.errors.network`, { detail })
      default:
        return t(`${P}.errors.http`, { detail })
    }
  }

  const publish = async () => {
    if (busy || !pool || nodes.length === 0) return
    if (
      mode === 'replace' &&
      !confirm(
        t(`${P}.confirmReplace`, {
          name: pool.name,
          id: pool.id,
          existing: pool.nodeCount,
          count: nodes.length,
        }),
      )
    ) {
      return
    }
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      setResult(await publishToPool(settings, pool.id, nodes, mode))
      onPublished?.()
    } catch (e) {
      setError(e instanceof PublishError ? e : new PublishError('network', String(e)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card sx={{ p: 2, mb: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography sx={{ fontWeight: 700 }}>{t(`${P}.title`)}</Typography>
        <Typography variant="body2" color="text.secondary">
          {pool
            ? t(`${P}.target`, { name: pool.name, id: pool.id, existing: pool.nodeCount })
            : t(`${P}.noPool`)}
        </Typography>
        <Box sx={{ flex: 1 }} />
        <TextField
          size="small"
          select
          label={t(`${P}.mode`)}
          sx={{ width: 150 }}
          value={mode}
          onChange={(e) => setMode(e.target.value as PublishMode)}
        >
          <MenuItem value="replace">{t(`${P}.modes.replace`)}</MenuItem>
          <MenuItem value="append">{t(`${P}.modes.append`)}</MenuItem>
        </TextField>
        <Button
          variant="contained"
          color={mode === 'replace' ? 'warning' : 'primary'}
          disabled={busy || !!disabled || !pool || nodes.length === 0}
          startIcon={
            busy ? <CircularProgress size={16} color="inherit" /> : <PublishRounded />
          }
          onClick={() => void publish()}
        >
          {t(`${P}.publish`, { count: nodes.length })}
        </Button>
      </Box>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', mt: 1 }}
      >
        {t(`${P}.hint`)}
      </Typography>

      {result && (
        <Box
          sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1, fontSize: 13 }}
        >
          {t(`${P}.result`, {
            id: result.poolId,
            mode: t(`${P}.modes.${result.mode}`),
            received: result.received,
            published: result.published,
            skipped: result.skipped,
            deduped: result.deduped,
            filtered: result.filtered,
          })}
        </Box>
      )}

      {error && (
        <Box sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="body2" color="error">
            {errorText(error)}
          </Typography>
        </Box>
      )}
    </Card>
  )
}

export default PoolPublish
