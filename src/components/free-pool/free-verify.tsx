/**
 * free-verify.tsx —— 免费池页的「实测一轮」卡片(Issue #57)。
 *
 * 拉池 → 探针测 → 上报 /free/verify → 显示通过数和中位延迟。流程和状态机在
 * services/free-verify-round.ts(runVerifyRound),这里只做展示:按钮、进度、汇总。
 * 错误只显示在这张卡片里,不弹通知、不影响页面其它部分。
 * 离开页面时自动取消(调用 probe_stop)。规格见 docs/FREE_VERIFY.md「界面行为」。
 */

import { PlayArrowRounded, StopRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Card,
  CircularProgress,
  LinearProgress,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  canCancel,
  DEFAULT_VERIFY_LIMIT,
  defaultVerifyDeps,
  IDLE_STATE,
  isRunning,
  runVerifyRound,
  VERIFY_LIMITS,
  type VerifyRoundState,
} from '@/services/free-verify-round'

const F = 'layout.freePool.verify'

const FreeVerify = () => {
  const { t } = useTranslation()
  const [limit, setLimit] = useState<number>(DEFAULT_VERIFY_LIMIT)
  const [state, setState] = useState<VerifyRoundState>(IDLE_STATE)
  const abortRef = useRef<AbortController | null>(null)

  // 离开页面时取消正在跑的一轮(探针进程不留着)
  useEffect(() => () => abortRef.current?.abort(), [])

  const running = isRunning(state.phase)
  const { summary: s, error } = state

  const start = async () => {
    if (running) return
    const ac = new AbortController()
    abortRef.current = ac
    try {
      await runVerifyRound(defaultVerifyDeps(limit), setState, ac.signal)
    } finally {
      if (abortRef.current === ac) abortRef.current = null
    }
  }

  const showSummary =
    state.phase === 'done' || (state.phase === 'error' && s.parsed > 0)

  return (
    <Card variant="outlined" sx={{ p: 1.5, mb: 1.5 }}>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          flexWrap: 'wrap',
        }}
      >
        <Typography sx={{ fontWeight: 700 }}>{t(`${F}.title`)}</Typography>
        <Box sx={{ flex: 1 }} />
        <TextField
          size="small"
          select
          label={t(`${F}.limit`)}
          sx={{ width: 120 }}
          value={limit}
          disabled={running}
          onChange={(e) => setLimit(Number(e.target.value))}
        >
          {VERIFY_LIMITS.map((n) => (
            <MenuItem key={n} value={n}>
              {t(`${F}.limitOption`, { count: n })}
            </MenuItem>
          ))}
        </TextField>
        {running ? (
          <Button
            size="small"
            variant="outlined"
            color="warning"
            disabled={!canCancel(state.phase)}
            startIcon={<StopRounded />}
            onClick={() => abortRef.current?.abort()}
          >
            {t(`${F}.cancel`)}
          </Button>
        ) : (
          <Button
            size="small"
            variant="contained"
            startIcon={<PlayArrowRounded />}
            onClick={() => void start()}
          >
            {t(`${F}.start`)}
          </Button>
        )}
      </Box>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', mt: 1 }}
      >
        {t(`${F}.hint`)}
      </Typography>

      {running && (
        <Box sx={{ mt: 1.5 }}>
          <LinearProgress />
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 0.5 }}
          >
            <CircularProgress size={10} color="inherit" />
            {t(
              `${F}.phases.${state.phase as 'fetching' | 'probing' | 'reporting'}`,
              {
                count: s.parsed,
              },
            )}
          </Typography>
        </Box>
      )}

      {showSummary && (
        <Box
          sx={{
            mt: 1.5,
            p: 1.5,
            bgcolor: 'action.hover',
            borderRadius: 1,
            fontSize: 13,
          }}
        >
          {s.total === 0 ? (
            t(`${F}.emptyPool`)
          ) : (
            <>
              <div>
                {t(`${F}.result`, {
                  total: s.total,
                  parsed: s.parsed,
                  skipped: s.skipped,
                  ok: s.ok,
                  failed: s.failed,
                })}
              </div>
              {s.ok > 0 && (
                <div>
                  {s.medianMs == null
                    ? t(`${F}.medianNone`)
                    : t(`${F}.median`, { ms: s.medianMs })}
                </div>
              )}
              {s.rounds.length > 0 && (
                <div>
                  {t(`${F}.server`, {
                    rounds: s.rounds.join(', '),
                    saved: s.saved,
                    skipped: s.serverSkipped,
                  })}
                </div>
              )}
            </>
          )}
        </Box>
      )}

      {state.phase === 'cancelled' && (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
          {t(`${F}.cancelled`)}
        </Typography>
      )}

      {error && (
        <Box sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="body2" color="error" sx={{ fontWeight: 600 }}>
            {t(`${F}.stage.${error.stage}`)}
          </Typography>
          <Typography variant="body2" color="error">
            {t(error.key)}
          </Typography>
          {error.detail && (
            <Typography
              variant="caption"
              sx={{ opacity: 0.75, wordBreak: 'break-all' }}
            >
              {t('layout.freePool.errors.detail', { detail: error.detail })}
            </Typography>
          )}
        </Box>
      )}
    </Card>
  )
}

export default FreeVerify
