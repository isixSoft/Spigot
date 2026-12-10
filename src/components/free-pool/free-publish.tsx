/**
 * free-publish.tsx —— 免费池页的「发布到 free-published」区域(Issue #30)。
 *
 * 把页面上勾选的免费节点发布到 free-published 池(services/free-pool.ts 的 publishFreeNodes,
 * 内部是 deno-push.ts 的 publishToPool,走 HTTPS 检查)。模式 append(默认)/ replace,
 * replace 前二次确认。成功后显示服务端返回的计数。
 *
 * **不改本地列表**:不刷新免费池、不清勾选;结果和错误只显示在这一块。
 * 规格见 docs/FREE_POOL.md「发布到 free-published」。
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
  loadSettings,
  PublishError,
  type PublishMode,
  type PublishResult,
} from '@/services/deno-push'
import {
  DEFAULT_FREE_PUBLISH_MODE,
  FREE_PUBLISHED_POOL_ID,
  type FreePoolRow,
  freePublishConfirmOf,
  freePublishDisabled,
  publishFreeNodes,
  toFreePublishNodes,
} from '@/services/free-pool'

interface Props {
  /** 页面上当前勾选的行 */
  rows: FreePoolRow[]
}

const F = 'layout.freePool.publish'
/** 结果和错误文案跟 Deno Push 页的「发布到池」共用 */
const P = 'layout.components.denoPushPublish'

const FreePublish = ({ rows }: Props) => {
  const { t } = useTranslation()
  const [mode, setMode] = useState<PublishMode>(DEFAULT_FREE_PUBLISH_MODE)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PublishResult | null>(null)
  const [error, setError] = useState<PublishError | null>(null)

  const count = toFreePublishNodes(rows).length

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
        return t(`${P}.errors.pool_not_found`, { id: FREE_PUBLISHED_POOL_ID })
      case 'network':
        return t(`${P}.errors.network`, { detail })
      default:
        return t(`${P}.errors.http`, { detail })
    }
  }

  const publish = async () => {
    if (freePublishDisabled(count, busy)) return
    const ask = freePublishConfirmOf(mode, count)
    if (ask && !confirm(t(`${F}.confirmReplace`, ask))) return
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      const settings = await loadSettings()
      setResult(await publishFreeNodes(settings, rows, mode))
    } catch (e) {
      setError(e instanceof PublishError ? e : new PublishError('network', String(e)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card variant="outlined" sx={{ p: 1.5, mb: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography sx={{ fontWeight: 700 }}>{t(`${F}.title`)}</Typography>
        <Typography variant="body2" color="text.secondary">
          {t(`${F}.target`, { id: FREE_PUBLISHED_POOL_ID })}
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
          <MenuItem value="append">{t(`${P}.modes.append`)}</MenuItem>
          <MenuItem value="replace">{t(`${P}.modes.replace`)}</MenuItem>
        </TextField>
        <Button
          size="small"
          variant="contained"
          color={mode === 'replace' ? 'warning' : 'primary'}
          disabled={freePublishDisabled(count, busy)}
          startIcon={
            busy ? <CircularProgress size={14} color="inherit" /> : <PublishRounded />
          }
          onClick={() => void publish()}
        >
          {t(`${F}.button`, { count })}
        </Button>
      </Box>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', mt: 1 }}
      >
        {t(`${F}.hint`)}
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

export default FreePublish
