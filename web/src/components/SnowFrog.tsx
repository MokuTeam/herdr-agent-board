import {
  type KeyboardEventHandler,
  memo,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
  useEffect,
} from 'react'
import { frogHere, openTree } from '../state/tree.ts'
import { FrogFigure } from './FrogFigure.tsx'
import { seasonAnchor, seasonSheet } from './season-engine.ts'

export const FROG_MARGIN = 16
export const SNOWMAN_W = 36
export const SNOWMAN_H = 42
export const SNOWMAN_GAP = 6
/** Discharge chute mouth inside the 68x48 frog button box (px from left and top). */
export const CHUTE_OFFSET_X = 16
export const CHUTE_OFFSET_Y = 8

export interface SnowFrogProps {
  label: string
  stageRef: RefObject<HTMLDivElement | null>
  trackRef: RefObject<HTMLDivElement | null>
  buttonRef: RefObject<HTMLButtonElement | null>
  augerRef: RefObject<SVGGElement | null>
  wheelFrontRef: RefObject<SVGGElement | null>
  wheelBackRef: RefObject<SVGGElement | null>
  beanieRef?: RefObject<SVGGElement | null>
  armDriveRef?: RefObject<SVGGElement | null>
  armWaveRef?: RefObject<SVGGElement | null>
  sparkleRef?: RefObject<SVGGElement | null>
  snowmanRef?: RefObject<HTMLDivElement | null>
  /** Who stands on the floor she drives over: drawn behind her, and what is drawn before her. */
  behind?: ReactNode
  before?: ReactNode
  onPointerDown?: PointerEventHandler<HTMLButtonElement>
  onPointerUp?: PointerEventHandler<HTMLButtonElement>
  onPointerCancel?: PointerEventHandler<HTMLButtonElement>
  onPointerMove?: PointerEventHandler<HTMLButtonElement>
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>
  onClick: () => void
}

/**
 * Original frog-on-a-snowblower control sitting over the bottom-right floor corner.
 * Uses CSS tokens so it stays crisp in both light and dark themes.
 */
export const SnowFrog = memo(function SnowFrog({
  label,
  stageRef,
  trackRef,
  buttonRef,
  augerRef,
  wheelFrontRef,
  wheelBackRef,
  beanieRef,
  armDriveRef,
  armWaveRef,
  sparkleRef,
  snowmanRef,
  behind,
  before,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onPointerMove,
  onKeyDown,
  onClick,
}: SnowFrogProps) {
  useEffect(() => {
    frogHere.set(true)
    return () => frogHere.set(false)
  }, [])
  return (
    <div ref={stageRef} className="snow-frog-stage" style={seasonAnchor}>
      <div ref={trackRef} className="snow-frog-track" style={seasonSheet}>
        {behind}
        {snowmanRef && (
          <div ref={snowmanRef} className="snow-frog-snowman" aria-hidden="true" hidden>
            <svg viewBox="0 0 36 42" width={SNOWMAN_W} height={SNOWMAN_H} aria-hidden="true">
              <ellipse cx="18" cy="39.5" rx="11.5" ry="2.2" fill="var(--snow-frog-shadow)" />
              {/* Twig arms */}
              <path
                d="M9.5 22 L3.5 16.5 M5.5 18.4 L4.2 15.2 M26.5 22 L32.5 16.5 M30.5 18.4 L31.8 15.2"
                stroke="var(--snow-snowman-twig)"
                strokeWidth="1.6"
                strokeLinecap="round"
                fill="none"
              />
              {/* Lower snowball */}
              <circle
                cx="18"
                cy="30"
                r="9.2"
                fill="var(--snow-snowman-body)"
                stroke="var(--snow-snowman-rim)"
                strokeWidth="0.9"
              />
              <path d="M23.5 23.2 A8.5 8.5 0 0 1 18.5 38.6 A7 7 0 0 0 23.5 23.2 Z" fill="var(--snow-snowman-shade)" />
              {/* Upper snowball */}
              <circle
                cx="18"
                cy="17.2"
                r="6.6"
                fill="var(--snow-snowman-body)"
                stroke="var(--snow-snowman-rim)"
                strokeWidth="0.9"
              />
              <path d="M22.2 12.6 A6.2 6.2 0 0 1 18.4 23.4 A5 5 0 0 0 22.2 12.6 Z" fill="var(--snow-snowman-shade)" />
              {/* Scarf */}
              <path
                d="M12.2 21.8 Q18 23.8 23.8 21.8 Q24.4 23.8 23 24.6 Q18 26 13 24.6 Z"
                fill="var(--snow-frog-scarf)"
              />
              <path d="M21 23.4 L23.4 29.8 L20.6 30.4 L19.2 24 Z" fill="var(--snow-frog-scarf)" />
              {/* Buttons & face */}
              <circle cx="18" cy="28.2" r="1.05" fill="var(--snow-frog-ink)" />
              <circle cx="18" cy="32.4" r="1.05" fill="var(--snow-frog-ink)" />
              <circle cx="15.8" cy="15.6" r="1.0" fill="var(--snow-frog-ink)" />
              <circle cx="20.2" cy="15.6" r="1.0" fill="var(--snow-frog-ink)" />
              <path d="M17.8 16.9 L22.8 18.1 L17.8 18.9 Z" fill="var(--snow-snowman-carrot)" />
              {/* Tiny winter top hat */}
              <rect x="11.2" y="10.2" width="13.6" height="2" rx="1" fill="var(--snow-frog-wheel)" />
              <rect x="13.5" y="4.2" width="9" height="6.4" rx="1.4" fill="var(--snow-frog-wheel)" />
              <rect x="13.5" y="8.4" width="9" height="1.8" fill="var(--snow-frog-scarf)" />
            </svg>
          </div>
        )}
        <button
          ref={buttonRef}
          type="button"
          className="snow-frog"
          style={{ position: 'absolute', bottom: 0, left: 0 }}
          aria-label={label}
          title={label}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerMove={onPointerMove}
          onKeyDown={onKeyDown}
          onClick={onClick}
        >
          <FrogFigure
            augerRef={augerRef}
            wheelFrontRef={wheelFrontRef}
            wheelBackRef={wheelBackRef}
            beanieRef={beanieRef}
            armDriveRef={armDriveRef}
            armWaveRef={armWaveRef}
            sparkleRef={sparkleRef}
          />
          {/* What she has for you when there is something new at the tree (#1415, snow.css) */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: a shortcut for the hand, the tree itself is the button for all */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: as above */}
          <span
            className="snow-frog-gift"
            onClick={e => {
              e.stopPropagation()
              openTree(e.currentTarget)
            }}
          />
        </button>
        {before}
      </div>
    </div>
  )
})
