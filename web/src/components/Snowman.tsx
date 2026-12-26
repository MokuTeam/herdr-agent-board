// A snowman on the floor of the board (#1414). Drawn once from what the board keeps of him; what
// changes later (the thaw, a knock) is a transform of the whole. His things are put on one by one
// when he was built just now, each by a short animation of its own that ends.
import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef } from 'react'
import type { Snowman } from '../../../src/core/winter.ts'
import { type Figure, type Hat, type Held, type Look, lookOf, poseOf, randOf } from '../models/snowman.ts'
import { BALL_BOX, drawGrains, grainCanvas } from './SnowYard.ts'

const INK = 'var(--snow-frog-ink)'
const DARK = 'var(--snow-frog-wheel)'
const TWIG = 'var(--snow-snowman-twig)'
const RED = 'var(--snow-frog-scarf)'
const LINE = { fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/** Seconds after he was built at which each thing is put on; the hat waits for who brings it. */
const ORDER = { arms: 0.1, buttons: 0.45, eyes: 0.8, nose: 1.2, mouth: 1.5, scarf: 1.9, held: 2.3 }

function Thing({ at, children }: { at: keyof typeof ORDER; children: React.ReactNode }) {
  return (
    <g className="snowman-thing" data-thing={at} style={{ '--at': `${ORDER[at]}s` } as CSSProperties}>
      {children}
    </g>
  )
}

function SnowBall({ r, y, seed, clean }: { r: number; y: number; seed: string; clean?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = ref.current
    const ctx = canvas && grainCanvas(canvas)
    if (ctx) drawGrains(ctx, r, randOf(seed), clean)
    return () => {
      if (canvas) canvas.width = canvas.height = 0
    }
  }, [r, seed, clean])
  const size = `scale(${((r * 2) / BALL_BOX).toFixed(4)})`
  return (
    <div className="snow-ball" style={{ transform: `translate(0, ${-y}px)` }}>
      <i className="snow-ball-body" style={{ transform: size }} />
      <canvas ref={ref} />
      <i className="snow-ball-light" style={{ transform: size }} />
    </div>
  )
}

// What he wears is drawn for a head of 15 px and scaled to his.
function Face({ look }: { look: Look }) {
  return (
    <>
      <Thing at="eyes">
        {look.eyes === 'coal' && (
          <g fill={INK}>
            <circle cx="-5" cy="-3.6" r="1.8" />
            <circle cx="4.6" cy="-3.6" r="1.8" />
            <circle cx="-5.6" cy="-4.2" r="0.5" fill="#fff" />
            <circle cx="4" cy="-4.2" r="0.5" fill="#fff" />
          </g>
        )}
        {look.eyes === 'wide' && (
          <g>
            <circle cx="-5.2" cy="-3.8" r="3.3" fill="#fff" stroke={INK} strokeWidth="1" />
            <circle cx="4.6" cy="-3.8" r="2.7" fill="#fff" stroke={INK} strokeWidth="1" />
            <circle cx="-4.6" cy="-3.5" r="1.2" fill={INK} />
            <circle cx="5" cy="-3.5" r="1" fill={INK} />
          </g>
        )}
        {look.eyes === 'glasses' && (
          <g>
            <circle cx="-5.2" cy="-3.6" r="1.4" fill={INK} />
            <circle cx="4.8" cy="-3.6" r="1.4" fill={INK} />
            <g stroke={DARK} strokeWidth="1.2" fill="rgba(255,255,255,0.28)">
              <circle cx="-5.2" cy="-3.6" r="4" />
              <circle cx="4.8" cy="-3.6" r="4" />
              <path d="M-1.2 -4 Q-0.2 -5 0.8 -4 M-9.2 -4.2 L-13.6 -5.4 M8.8 -4.2 L13.4 -5.4" {...LINE} />
            </g>
          </g>
        )}
        {look.eyes === 'sleepy' && (
          <path d="M-7.6 -3.8 q2.5 2.2 5 0 M2.4 -3.8 q2.5 2.2 5 0" stroke={INK} strokeWidth="1.5" {...LINE} />
        )}
      </Thing>
      <Thing at="mouth">
        {look.mouth === 'smile' && (
          <g fill={INK}>
            <circle cx="-6" cy="4.6" r="1" />
            <circle cx="-3.6" cy="6.8" r="1" />
            <circle cx="-0.4" cy="7.8" r="1" />
            <circle cx="2.8" cy="7.2" r="1" />
            <circle cx="5.6" cy="5.6" r="1" />
          </g>
        )}
        {look.mouth === 'flat' && <path d="M-4.4 6.8 L4.2 6.8" stroke={INK} strokeWidth="1.5" {...LINE} />}
        {look.mouth === 'oh' && <ellipse cx="-0.4" cy="7" rx="1.9" ry="2.3" fill={INK} />}
        {look.mouth === 'crooked' && (
          <path d="M-5 7.4 q2.4 -2.4 4.8 -0.6 t5 -1.8" stroke={INK} strokeWidth="1.5" {...LINE} />
        )}
      </Thing>
      <Thing at="nose">
        <path d="M0 -1.4 L14.6 2 Q7 4.4 -0.2 3.4 Q-2 1 0 -1.4 Z" fill="var(--snow-snowman-carrot)" />
        <path d="M3.4 -0.2 l0.4 1.7 M6.8 1 l0.3 1.4" stroke="rgba(120, 50, 0, 0.35)" strokeWidth="0.7" {...LINE} />
      </Thing>
    </>
  )
}

function ScarfOf({ look }: { look: Look }) {
  const band = 'M-11.4 9.4 Q0 16 11.4 9.4 L12.4 13.6 Q0 20.6 -12.4 13.6 Z'
  const tail = 'M4.6 15 L9.6 13.4 L13 26.4 L7.8 27.8 Z'
  if (look.scarf === 'cable')
    return (
      <Thing at="scarf">
        <path d="M-11.6 10.6 Q0 17.4 11.6 10.6" stroke="#2f7fd6" strokeWidth="3" {...LINE} />
        <path d="M-12 14 Q0 20.8 12 14 Q14.6 19 11 24.6" stroke="#2468b4" strokeWidth="3" {...LINE} />
        <rect x="7.6" y="23.6" width="6" height="6.4" rx="1" fill="#d5dde8" stroke="#8796aa" strokeWidth="0.6" />
        <path d="M9 28 v1.6 M10.6 28 v1.6 M12.2 28 v1.6" stroke="#d3a326" strokeWidth="0.8" />
      </Thing>
    )
  const plain = look.scarf === 'red' ? RED : look.scarf === 'blue' ? '#4a7fcb' : '#2f9e6b'
  return (
    <Thing at="scarf">
      {look.scarf === 'diff' && (
        <>
          <path d="M-4 16 L0.4 16.8 L-1.4 27.4 L-6.6 26.4 Z" fill="#d9483b" />
          <path d={tail} fill="#2e9b58" />
          <path d={band} fill="#2e9b58" />
          <path d="M-11.4 9.4 Q-6 12.6 0 12.7 L0 17.2 Q-6.4 17 -12.4 13.6 Z" fill="#d9483b" />
          <path
            d="M-8 13.4 h3 M4.6 13.6 h3.2 M6.2 12 v3.2 M-4.8 22.6 h2.6 M8.6 21 h3 M10.1 19.5 v3"
            stroke="#fff"
            strokeWidth="1"
            {...LINE}
          />
        </>
      )}
      {look.scarf !== 'diff' && (
        <>
          <path d={tail} fill={plain} />
          <path d="M6.6 21 L12 19.6 M7.2 24 L12.7 22.6" stroke="rgba(255,255,255,0.7)" strokeWidth="1.3" />
          <path d={band} fill={plain} />
          <path d="M-7 12.4 l-0.9 4 M0 13.4 v4 M7 12.4 l0.9 4" stroke="rgba(255,255,255,0.55)" strokeWidth="1.3" />
        </>
      )}
    </Thing>
  )
}

function HatOf({ hat }: { hat: Hat }) {
  switch (hat) {
    case 'bucket':
      return (
        <g transform="rotate(-8 0 -12)">
          <path d="M-10.6 -10.6 L-7.8 -26 L7.8 -26 L10.6 -10.6 Z" fill="#93a4ba" />
          <path d="M3 -26 L7.8 -26 L10.6 -10.6 L4.4 -10.6 Z" fill="#74869e" />
          <path d="M-9.6 -16 L9.6 -16 M-8.8 -21 L8.8 -21" stroke="rgba(255,255,255,0.35)" strokeWidth="1" />
          <rect x="-11.6" y="-12" width="23.2" height="2.8" rx="1.4" fill="#b7c4d5" />
          <path d="M-10.4 -11 Q-15.6 -2 -11 2.6" stroke="#74869e" strokeWidth="1.2" {...LINE} />
        </g>
      )
    case 'headset':
      return (
        <g>
          <path d="M-14.6 -2 A15.6 15.6 0 0 1 14.6 -2" stroke={DARK} strokeWidth="2.8" {...LINE} />
          <path d="M-13 -7.4 A15 15 0 0 1 -4 -14.8" stroke="rgba(255,255,255,0.35)" strokeWidth="1" {...LINE} />
          <rect x="-18" y="-5.6" width="5.4" height="10.4" rx="2.6" fill={RED} />
          <rect x="12.6" y="-5.6" width="5.4" height="10.4" rx="2.6" fill={RED} />
          <path d="M-15.6 4.4 Q-14.4 11 -8 10.4" stroke={DARK} strokeWidth="1.4" {...LINE} />
          <ellipse cx="-7" cy="10.2" rx="2.1" ry="1.5" fill={DARK} />
        </g>
      )
    case 'tophat':
      return (
        <g transform="rotate(5 0 -12)">
          <path d="M-8.6 -13 L-9.4 -31 Q0 -33 9.4 -31 L8.6 -13 Z" fill={DARK} />
          <path d="M-7 -29.6 L-6.4 -19" stroke="rgba(255,255,255,0.22)" strokeWidth="1.6" {...LINE} />
          <path d="M-8.8 -17.8 L8.8 -17.8 L8.6 -13 L-8.6 -13 Z" fill={RED} />
          <rect x="-14" y="-14" width="28" height="3.2" rx="1.6" fill={DARK} />
        </g>
      )
    case 'propeller':
      return (
        <g>
          <path d="M-12 -8.6 Q-11.6 -20.6 0 -20.6 Q-5 -16 -5.4 -8.6 Z" fill="#e5533f" />
          <path d="M-5.4 -8.6 Q-5 -16 0 -20.6 Q5 -16 5.4 -8.6 Z" fill="#f4c33f" />
          <path d="M5.4 -8.6 Q5 -16 0 -20.6 Q11.6 -20.6 12 -8.6 Z" fill="#3f82d6" />
          <path d="M-13 -8.4 Q0 -5.4 13 -8.4 L12.6 -10.8 Q0 -8 -12.6 -10.8 Z" fill="#2f9e6b" />
          <path d="M0 -20.6 V-24.4" stroke={DARK} strokeWidth="1.4" />
          <ellipse cx="-5" cy="-24.8" rx="5.2" ry="1.8" fill="#e5533f" transform="rotate(-7 0 -24.8)" />
          <ellipse cx="5" cy="-24.8" rx="5.2" ry="1.8" fill="#3f82d6" transform="rotate(-7 0 -24.8)" />
          <circle cx="0" cy="-24.8" r="1.3" fill={DARK} />
        </g>
      )
    case 'cone':
      return (
        <g transform="rotate(7 0 -12)">
          <path d="M-2.6 -34 Q0 -36 2.6 -34 L9.2 -13 L-9.2 -13 Z" fill="#f2762e" />
          <path d="M-4.3 -28.4 L4.3 -28.4 L5.8 -23.6 L-5.8 -23.6 Z M-7 -20 L7 -20 L8.2 -16 L-8.2 -16 Z" fill="#fff" />
          <path d="M1.4 -35 L2.6 -34 L9.2 -13 L5 -13 Z" fill="rgba(120, 40, 0, 0.18)" />
          <rect x="-13.4" y="-13.8" width="26.8" height="3.6" rx="1.6" fill="#dd6420" />
        </g>
      )
    case 'container':
      return (
        <g transform="rotate(-4 0 -12)">
          <rect x="-14.4" y="-27" width="28.8" height="16.4" rx="1.2" fill="#2a8c9e" />
          <path
            d="M-11 -25 v12.4 M-7.4 -25 v12.4 M-3.8 -25 v12.4 M-0.2 -25 v12.4"
            stroke="rgba(0, 40, 50, 0.32)"
            strokeWidth="1.3"
          />
          <rect x="2.8" y="-25.2" width="10" height="12.8" fill="#237687" />
          <path d="M7.8 -25.2 v12.8 M6.2 -20 v3.6 M9.4 -20 v3.6" stroke="#bfe3ea" strokeWidth="0.8" />
          <path d="M-14.4 -26 h28.8" stroke="rgba(255,255,255,0.4)" strokeWidth="1.2" />
        </g>
      )
    case 'pompom':
      return (
        <g>
          <path d="M-12 -9.6 Q-12 -23.4 0 -23.8 Q12 -23.4 12 -9.6 Z" fill="#7a5bb8" />
          <path
            d="M-6 -21.6 L-7.4 -11 M0 -23.4 V-11 M6 -21.6 L7.4 -11"
            stroke="rgba(255,255,255,0.3)"
            strokeWidth="1.4"
          />
          <rect x="-13.2" y="-12.4" width="26.4" height="5" rx="2.5" fill="#ece6f7" />
          <circle cx="0" cy="-25.6" r="4" fill="#ece6f7" />
          <circle cx="1.2" cy="-24.8" r="2.4" fill="rgba(122, 91, 184, 0.22)" />
        </g>
      )
    case 'duck':
      return (
        <g transform="translate(0 1.4)">
          <path d="M8 -21 L14 -24.6 L11 -16 Z" fill="#f2bd2c" />
          <ellipse cx="1" cy="-19" rx="10.6" ry="6" fill="#f9cf3f" />
          <path d="M0 -21.6 Q7.6 -23 8.2 -18.2 Q3 -15 -0.6 -18 Z" fill="#eeb524" />
          <circle cx="-5.4" cy="-27" r="5.6" fill="#f9cf3f" />
          <path d="M-10.2 -27.8 Q-15.4 -28 -15.8 -25.8 Q-13 -24.2 -9.8 -25 Z" fill="#ee7d2b" />
          <circle cx="-7" cy="-28.4" r="1" fill={INK} />
        </g>
      )
  }
}

/** What he has in his right hand, drawn around the hand. */
function HeldBy({ held }: { held: Held }) {
  switch (held) {
    case 'broom':
      return (
        <g transform="rotate(6)">
          <path d="M1 27 L-0.6 -20" stroke="#a9794a" strokeWidth="2.2" {...LINE} />
          <path d="M-4.6 -19 L3.6 -19.4 L7.4 -35 Q0 -37 -7.6 -34.4 Z" fill="#dcae55" />
          <path
            d="M-3 -21 L-4.8 -33.6 M-0.4 -21 V-34.6 M2 -21 L4.4 -34"
            stroke="rgba(120, 80, 20, 0.45)"
            strokeWidth="0.8"
          />
          <path d="M-5 -21.4 L4 -21.8" stroke={RED} strokeWidth="1.8" {...LINE} />
        </g>
      )
    case 'mug':
      return (
        <g>
          <path d="M5 -7.4 q5.6 -0.4 5 3.4 q-0.6 3 -5 2.8" stroke="#e9eef5" strokeWidth="1.8" {...LINE} />
          <path
            d="M-6 -10 H5.4 V-0.6 Q5.4 1.8 3 1.8 H-3.6 Q-6 1.8 -6 -0.6 Z"
            fill="#e9eef5"
            stroke="#a9b6c8"
            strokeWidth="0.7"
          />
          <ellipse cx="-0.3" cy="-9.8" rx="5" ry="1.3" fill="#5b3b27" />
          <path
            d="M-2.6 -13 q-1.6 -2 0 -4 t0 -4 M2 -13 q-1.6 -2 0 -4 t0 -4"
            stroke="rgba(140, 160, 190, 0.6)"
            strokeWidth="1.1"
            {...LINE}
          />
        </g>
      )
    case 'sign':
      return (
        <g transform="rotate(5)">
          <path d="M0.6 14 V-14" stroke="#a9794a" strokeWidth="2" {...LINE} />
          <rect x="-13.4" y="-29" width="28" height="15.6" rx="2" fill="#fff6dc" stroke="#c89b52" strokeWidth="1.2" />
          <text
            x="0.6"
            y="-18"
            textAnchor="middle"
            fontSize="9.4"
            fontWeight="800"
            fill="#7a4b12"
            fontFamily="ui-monospace, monospace"
          >
            WIP
          </text>
        </g>
      )
    case 'logs':
      return (
        <g transform="translate(1 2)">
          {[
            [-4.4, 0],
            [3.6, 0.6],
            [-0.4, -6],
          ].map(([x, y]) => (
            <g key={`${x}`} transform={`translate(${x} ${y})`}>
              <path d="M0 -4 L15 -7.4 A4 4 0 0 1 15 0.4 L0 4 Z" fill="#efe9df" />
              <path
                d="M4.4 -3.4 l2.4 -0.5 M8 1 l2.6 -0.6 M10.6 -4.6 l2 -0.4"
                stroke="#3b3530"
                strokeWidth="1"
                {...LINE}
              />
              <circle r="4" fill="#d9b178" stroke="#8b6a43" strokeWidth="0.8" />
              <circle r="1.9" fill="none" stroke="#a9814f" strokeWidth="0.7" />
            </g>
          ))}
        </g>
      )
    case 'none':
      return null
  }
}

export type HatState = 'on' | 'wait' | 'frog' | 'sky'

export const SnowmanFigure = memo(function SnowmanFigure({
  man,
  x,
  figure,
  fresh,
  hat,
  onShown,
}: {
  man: Snowman
  x: number
  figure: Figure
  /** Built just now on this page: his things are put on one after another. */
  fresh: boolean
  hat: HatState
  onShown: () => void
}) {
  const look = lookOf(man.look)
  const pose = poseOf(man.id, man.melt)
  const [low, mid, top] = figure.at
  const [r0, r1, r2] = man.r
  // Before the first paint with him on the page the balls he was made of are taken off it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when he comes.
  useLayoutEffect(onShown, [])
  const knock = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = knock.current
    const done = () => el?.removeAttribute('data-knock')
    el?.addEventListener('animationend', done)
    return () => el?.removeEventListener('animationend', done)
  }, [])
  const reach = r1 * 0.55 + 9
  const hand = { x: r1 * 0.88 + reach, y: -mid - reach * 0.42 }
  const head = r2 / 15
  const held = Math.max(0.55, Math.min(1.15, r1 / 21))
  const wet = pose.puddle
  return (
    <div
      className="snowman"
      data-man={man.id}
      data-look={look.id}
      data-fresh={fresh ? '1' : undefined}
      data-hat={hat}
      style={{ transform: `translate(${x.toFixed(1)}px, 0) scale(${figure.scale.toFixed(4)})` }}
    >
      <i className="snowman-foot" style={{ width: r0 * 2.3, marginLeft: -r0 * 1.15, opacity: 1 - wet }} />
      <svg className="snowman-ground" viewBox="0 0 1 1" aria-hidden="true">
        {wet > 0.06 && (
          <g className="snowman-puddle">
            <ellipse cy="-1.4" rx={r0 * (0.8 + 0.85 * wet)} ry={2.4 + 3.4 * wet} />
            <ellipse cx={-r0 * 0.4} cy={-2.4 - wet} rx={r0 * 0.34 * wet} ry={0.9} className="snowman-glint" />
          </g>
        )}
        {pose.gone && (
          <g transform={`translate(${r0 * 0.16} -4.4) rotate(9) scale(${Math.max(0.8, head)})`}>
            <path d="M-7 -2.6 L9.6 0.4 Q2 3.4 -7 2.6 Q-8.6 0 -7 -2.6 Z" fill="var(--snow-snowman-carrot)" />
            <path d="M-7.4 -1 q-3.4 -2.4 -5 -1 M-7.6 0.2 q-3.4 0 -5 1.6" stroke="#4f9a4d" strokeWidth="1.2" {...LINE} />
          </g>
        )}
      </svg>
      {!pose.gone && (
        <div
          className="snowman-lean"
          style={{
            transform: `rotate(${pose.lean.toFixed(2)}deg) scale(${pose.wide.toFixed(4)}, ${pose.tall.toFixed(4)})`,
          }}
        >
          <div className="snowman-knock" ref={knock}>
            <svg className="snowman-back" viewBox="0 0 1 1" aria-hidden="true">
              <Thing at="arms">
                <g stroke={TWIG} strokeWidth={Math.max(1.6, r1 * 0.11)} {...LINE}>
                  <path
                    d={`M${-r1 * 0.7} ${-mid} l${-reach} ${-reach * 0.62} m${reach * 0.42} ${reach * 0.26} l${-reach * 0.12} ${-reach * 0.42} m${reach * -0.1} ${reach * 0.26} l${-reach * 0.36} ${reach * 0.06}`}
                  />
                  <path
                    d={`M${r1 * 0.7} ${-mid} L${hand.x} ${hand.y} m${-reach * 0.34} ${reach * 0.14} l${reach * 0.1} ${-reach * 0.4}`}
                  />
                </g>
              </Thing>
            </svg>
            <SnowBall r={r0} y={low} seed={`${man.id}0`} />
            <SnowBall r={r1} y={mid} seed={`${man.id}1`} clean />
            <SnowBall r={r2} y={top} seed={`${man.id}2`} clean />
            <svg className="snowman-front" viewBox="0 0 1 1" aria-hidden="true">
              <Thing at="buttons">
                <g fill={INK}>
                  <circle cy={-mid - r1 * 0.12} r={Math.max(1, r1 * 0.085)} />
                  <circle cy={-mid + r1 * 0.34} r={Math.max(1, r1 * 0.085)} />
                </g>
              </Thing>
              <g transform={`translate(${hand.x} ${hand.y}) scale(${held})`}>
                <Thing at="held">
                  <HeldBy held={look.held} />
                </Thing>
              </g>
              <g transform={`translate(0 ${-top}) scale(${head})`}>
                <ScarfOf look={look} />
                <Face look={look} />
                <g className="snowman-hat">
                  <HatOf hat={look.hat} />
                </g>
              </g>
            </svg>
          </div>
        </div>
      )}
    </div>
  )
})
