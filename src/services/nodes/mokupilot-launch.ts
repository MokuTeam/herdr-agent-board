// Routing Launch / Show MokuPilot (#956) across the local computer and connected nodes:
// picks the target device (viewer's device when it has MokuPilot, else the only device that has
// it, else device order) and launches locally or forwards POST /api/node/mokupilot/launch over
// the node link with the master token.
import { hostname } from 'node:os'
import { isRecord } from '../../adapters/json-store.ts'
import { knobMs } from '../../adapters/pacing.ts'
import { t } from '../../core/lang.ts'
import { type MokupilotDeviceCandidate, type MokupilotStatus, pickMokupilotTarget } from '../../core/mokupilot.ts'
import { isRoutableNodeAddress, plainAddress, type Viewer } from '../../core/mokupilot-mode.ts'
import { DEVICE_ID } from '../../core/node-key.ts'
import { type DeviceConfig, LOCAL, type NodeStatus, nodesConfig } from '../../core/nodes.ts'
import type { Config } from '../../core/types.ts'
import { type LaunchMokupilotResult, launchMokupilot } from '../mokupilot.ts'
import { ownAddresses } from '../tunnel.ts'
import type { NodeAggregate } from './aggregate.ts'
import type { NodeLinks } from './links.ts'

export interface MokupilotLaunchRouter {
  target(viewer: Viewer | null | undefined): MokupilotDeviceCandidate | null
  launch(
    viewer: Viewer | null | undefined,
    opts?: { device?: string },
  ): Promise<{ status: number; body: Record<string, unknown> }>
}

export interface NodeMokupilotLaunchDeps {
  cfg: Partial<Config>
  links?: () => Pick<NodeLinks, 'link' | 'view'> | null
  aggregate?: () => Pick<NodeAggregate, 'devicePart'> | null
  localStatus: () => MokupilotStatus
  launchLocal?: (cfg: Partial<Config>) => Promise<LaunchMokupilotResult>
  own?: () => readonly string[]
  hostName?: () => string
  timeoutMs?: number
  onLaunched?: () => void
  log?: (msg: string) => void
}

const DEFAULT_TIMEOUT_MS = 10_000

/** Collect routable non-private addresses from a device's link config and last reported status. */
function deviceAddresses(device: DeviceConfig, status: NodeStatus | null | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string | undefined): void => {
    if (!raw) return
    const plain = plainAddress(raw)
    if (!plain || !isRoutableNodeAddress(plain) || seen.has(plain)) return
    seen.add(plain)
    out.push(plain)
  }
  if (device.link?.kind === 'tailnet') push(device.link.address)
  else if (device.link?.kind === 'ssh') push(device.link.host)
  else if (device.link?.kind === 'direct') {
    try {
      push(new URL(device.link.url).hostname)
    } catch {}
  }
  for (const addr of status?.addresses ?? []) push(addr)
  return out
}

export function createNodeMokupilotLaunch(deps: NodeMokupilotLaunchDeps): MokupilotLaunchRouter {
  const own = deps.own ?? ownAddresses
  const hostName = deps.hostName ?? hostname
  const launchLocal = deps.launchLocal ?? (cfg => launchMokupilot(cfg))
  const timeoutMs = deps.timeoutMs ?? knobMs('BOARD_PILOT_CHECK_MS', DEFAULT_TIMEOUT_MS)

  function candidates(): MokupilotDeviceCandidate[] {
    const nodes = nodesConfig(deps.cfg.nodes, hostName())
    const links = deps.links?.()
    if (nodes && links) {
      const out: MokupilotDeviceCandidate[] = []
      for (const id of nodes.order) {
        const device = nodes.devices[id]
        if (!device || device.revoked) continue
        if (id === LOCAL) {
          out.push({
            id: LOCAL,
            title: device.title,
            local: true,
            online: true,
            status: deps.localStatus(),
          })
          continue
        }
        const link = links.link(id)
        const online = link?.state().state === 'online'
        const part = deps.aggregate?.()?.devicePart(id) ?? null
        out.push({
          id,
          title: device.title,
          local: false,
          online,
          status: part?.mokupilotStatus ?? null,
          addresses: deviceAddresses(device, link?.view().status),
        })
      }
      return out
    }
    return [
      {
        id: LOCAL,
        title: hostName() || t('mokupilot.thisDevice'),
        local: true,
        online: true,
        status: deps.localStatus(),
      },
    ]
  }

  return {
    target(viewer) {
      return pickMokupilotTarget(candidates(), viewer, own())?.candidate ?? null
    },

    async launch(viewer, opts = {}) {
      const list = candidates()
      let chosen: MokupilotDeviceCandidate | null = null
      if (opts.device !== undefined) {
        if (opts.device !== LOCAL && !DEVICE_ID.test(opts.device)) {
          return { status: 400, body: { ok: false, error: t('err.gone') } }
        }
        chosen = list.find(c => c.id === opts.device) ?? null
        if (!chosen) return { status: 404, body: { ok: false, error: t('err.gone') } }
      } else {
        chosen = pickMokupilotTarget(list, viewer, own())?.candidate ?? null
        if (!chosen) {
          const standaloneOff = deps.cfg.mokupilot === false && !nodesConfig(deps.cfg.nodes, hostName())
          return {
            status: 409,
            body: { ok: false, error: t(standaloneOff ? 'mokupilot.err.off' : 'mokupilot.err.notInstalled') },
          }
        }
      }

      if (chosen.local) {
        const r = await launchLocal(deps.cfg)
        if (r.ok) {
          deps.onLaunched?.()
          deps.log?.(`mokupilot-launch: ${r.state} on ${chosen.id}`)
          return { status: 200, body: { ...r, device: LOCAL, deviceTitle: chosen.title } }
        }
        return { status: 409, body: { ...r, device: LOCAL, deviceTitle: chosen.title } }
      }

      const link = deps.links?.()?.link(chosen.id)
      if (link?.state().state !== 'online') {
        return {
          status: 503,
          body: {
            ok: false,
            error: t('mokupilot.err.launchNodeOffline', { device: chosen.title }),
            device: chosen.id,
            deviceTitle: chosen.title,
          },
        }
      }

      try {
        const res = await link.fetch('/api/node/mokupilot/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (res.status === 404) {
          await res.body?.cancel()
          return {
            status: 409,
            body: {
              ok: false,
              error: t('mokupilot.err.launchNodeOld', { device: chosen.title }),
              device: chosen.id,
              deviceTitle: chosen.title,
            },
          }
        }
        const ans = (await res.json().catch(() => null)) as unknown
        if (res.ok && isRecord(ans) && ans.ok === true) {
          deps.log?.(`mokupilot-launch: ${String(ans.state ?? 'launched')} on node ${chosen.id}`)
          return { status: 200, body: { ...ans, device: chosen.id, deviceTitle: chosen.title } }
        }
        const errText = isRecord(ans) && typeof ans.error === 'string' && ans.error ? ans.error : `HTTP ${res.status}`
        return {
          status: res.status >= 400 ? res.status : 409,
          body: { ok: false, error: errText, device: chosen.id, deviceTitle: chosen.title },
        }
      } catch (err) {
        return {
          status: 503,
          body: {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            device: chosen.id,
            deviceTitle: chosen.title,
          },
        }
      }
    },
  }
}
