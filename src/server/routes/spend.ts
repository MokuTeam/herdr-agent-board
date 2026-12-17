// GET /api/spend?[day=<d>|month=<YYYY-MM>|from=<d>&to=<d>][&lane=<id>][&zone=<tz>][&local=1]
import { t } from '../../core/lang.ts'
import { addDays, dateIn, knownZone, MAX_SPEND_DAYS, resolveSpendRange, spendMonth } from '../../core/spend.ts'
import type { Config, Item } from '../../core/types.ts'
import { collectBoardSpend, type SpendDeps, type SpendNodesSource, spendZone } from '../../services/spend.ts'
import { json, type Route } from '../http.ts'

export function spendRoutes({
  cfg,
  deps,
  items,
  nodes,
}: {
  cfg: Config
  deps: SpendDeps
  items: () => Item[]
  nodes?: () => SpendNodesSource | null
}): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/spend',
      async handle(req, ctx) {
        const url = ctx.url
        const rawZone = url.searchParams.get('zone')?.trim() || ''
        if (rawZone && !knownZone(rawZone)) {
          return json(400, { ok: false, error: t('spend.err.usage') })
        }
        const zone = rawZone || spendZone(cfg)
        const today = dateIn(Date.now(), zone)
        const day = url.searchParams.get('day')
        const month = url.searchParams.get('month')
        const from = url.searchParams.get('from')
        const to = url.searchParams.get('to')
        const lane = url.searchParams.get('lane')?.trim() || null
        const localOnlyReq = url.searchParams.get('local') === '1'
        const includeMoved = localOnlyReq && url.searchParams.get('moved') === '1'

        let rangeFrom = from ?? (to === null ? today : '')
        let rangeTo = to ?? today
        if (month !== null) {
          const bounds = spendMonth(month, today)
          if (!bounds || day !== null || from !== null || to !== null) {
            return json(400, { ok: false, error: t('spend.err.usage') })
          }
          rangeFrom = bounds.from
          rangeTo = bounds.to
        } else if (day !== null) {
          if (from !== null || to !== null) {
            return json(400, { ok: false, error: t('spend.err.usage') })
          }
          rangeFrom = day === 'today' ? today : day === 'yesterday' ? addDays(today, -1) : day
          rangeTo = rangeFrom
        }
        const range = resolveSpendRange(rangeFrom, rangeTo, today)
        if (typeof range === 'string') {
          return json(400, { ok: false, error: t(range, { n: MAX_SPEND_DAYS }) })
        }

        const report = await collectBoardSpend({
          cfg,
          deps,
          items: items(),
          ...range,
          lane,
          zone,
          includeMoved,
          nodes: localOnlyReq ? null : (nodes?.() ?? null),
          signal: req.signal,
        })
        return json(200, report)
      },
    },
  ]
}
