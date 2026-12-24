import { memo, type PointerEventHandler, type ReactNode, type RefObject, useEffect } from 'react'
import { frogHere, openTree } from '../state/tree.ts'
import { seasonAnchor, seasonSheet } from './season-engine.ts'

export const FROG_W = 68
export const FROG_H = 48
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
  onClick: () => void
}

type FrogPart =
  | 'augerRef'
  | 'wheelFrontRef'
  | 'wheelBackRef'
  | 'beanieRef'
  | 'armDriveRef'
  | 'armWaveRef'
  | 'sparkleRef'
type FrogFigureProps = { [K in FrogPart]?: SnowFrogProps[K] | undefined }

/** The frog on her snowblower; without what is marked as the machine, the frog alone (components/TreeWindow.tsx). */
export function FrogFigure({
  augerRef,
  wheelFrontRef,
  wheelBackRef,
  beanieRef,
  armDriveRef,
  armWaveRef,
  sparkleRef,
}: FrogFigureProps) {
  return (
    <svg viewBox="0 0 72 50" width={FROG_W} height={FROG_H} aria-hidden="true">
      <ellipse cx="37" cy="46.5" rx="27" ry="2.5" fill="var(--snow-frog-shadow)" />

      <g className="snow-frog-machine">
        {/* Snowblower discharge chute */}
        <path
          d="M12.5 24 L13.5 11 Q14 7.5 18 7.5 L21.5 8.2 L20.2 12.6 L17.5 12.2 L17.5 24 Z"
          fill="var(--snow-frog-chute)"
        />
        <path d="M12 10 Q14.8 4.4 23.2 6.2 L21.6 9.8 Q16.2 8.6 14.4 11.2 Z" fill="var(--snow-frog-accent)" />

        {/* Snowblower engine housing & rear seat frame */}
        <path d="M37 28 Q47 26.5 54 31.5 L53 37.5 L37 37.5 Z" fill="var(--snow-frog-frame)" />
        <rect x="20" y="25" width="22" height="13" rx="5" fill="var(--snow-frog-accent)" />
        <rect x="23" y="27" width="14" height="2.2" rx="1.1" fill="var(--snow-frog-shine)" />
        <circle cx="21.2" cy="28.5" r="2.1" fill="var(--snow-frog-lamp)" />

        {/* Front intake scoop & rotating auger */}
        <path
          d="M7 22.5 L19 22.5 Q21 22.5 21 25 L21 40.5 Q21 43 18 43 L8 43 Q5 43 5 39 L5 26 Q5 22.5 7 22.5 Z"
          fill="var(--snow-frog-scoop)"
        />
        <rect x="6.6" y="25" width="12.4" height="15.5" rx="4" fill="var(--snow-frog-cavity)" />
        <g ref={augerRef} className="snow-frog-spin">
          <circle cx="12.8" cy="32.8" r="1.9" fill="var(--snow-frog-metal)" />
          <path
            d="M12.8 27.2 L14.4 31.4 M17.6 35.6 L13.4 34.1 M8.2 35.6 L11.4 32.5"
            stroke="var(--snow-frog-metal)"
            strokeWidth="1.8"
            strokeLinecap="round"
            fill="none"
          />
        </g>

        {/* Handlebar */}
        <path
          d="M34 29.5 L38.5 19.5"
          stroke="var(--snow-frog-frame)"
          strokeWidth="2.5"
          strokeLinecap="round"
          fill="none"
        />
      </g>

      {/* Frog back leg & body */}
      <path d="M46 33 Q52.5 38 43.5 40.2 Q40.5 40.2 40.5 37.6 Q44.2 36.6 45 33 Z" fill="var(--snow-frog-skin-dark)" />
      <ellipse cx="51" cy="27" rx="9.2" ry="10.2" transform="rotate(10 51 27)" fill="var(--snow-frog-skin)" />
      <ellipse cx="47.4" cy="28.4" rx="5.3" ry="7" transform="rotate(10 47.4 28.4)" fill="var(--snow-frog-belly)" />

      {/* Cozy scarf */}
      <path d="M55 20.6 Q62.5 21.2 64.5 25.2 Q60.2 25.8 54.4 23 Z" fill="var(--snow-frog-scarf)" />
      <path d="M42.6 19.4 Q49 21.4 56 19.4 Q57 22 55 23.2 Q49 24.4 43 22.4 Z" fill="var(--snow-frog-scarf)" />

      {/* Frog head & eyes */}
      <ellipse cx="47.5" cy="14.5" rx="9" ry="7" fill="var(--snow-frog-skin)" />
      {/* Cozy winter beanie (under eyes so both eyes remain crisp) */}
      <g ref={beanieRef} className="snow-frog-beanie" style={{ display: 'none' }}>
        <circle
          cx="47.5"
          cy="-0.8"
          r="2.4"
          fill="var(--snow-frog-hat-cuff)"
          stroke="var(--snow-snowman-rim)"
          strokeWidth="0.8"
        />
        <path d="M39.8 10.6 Q40.6 1.8 47.5 1.4 Q54.4 1.8 55.2 10.6 Z" fill="var(--snow-frog-scarf)" />
        <path
          d="M42.2 6.8 Q44.2 3.4 48.2 3.2"
          stroke="var(--snow-frog-shine)"
          strokeWidth="1.2"
          strokeLinecap="round"
          fill="none"
        />
        <rect
          x="39"
          y="8.8"
          width="17"
          height="3.4"
          rx="1.7"
          fill="var(--snow-frog-hat-cuff)"
          stroke="var(--snow-snowman-rim)"
          strokeWidth="0.8"
        />
        <path
          d="M42 9.4 L42 11.6 M45 9.4 L45 11.6 M48 9.4 L48 11.6 M51 9.4 L51 11.6 M54 9.4 L54 11.6"
          stroke="var(--snow-frog-shadow)"
          strokeWidth="0.7"
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <circle cx="50.2" cy="8.8" r="3.7" fill="var(--snow-frog-skin)" />
      <circle cx="50.2" cy="8.8" r="2.4" fill="var(--snow-frog-eye)" />
      <circle cx="49.5" cy="8.8" r="1.35" fill="var(--snow-frog-ink)" />
      <circle cx="49" cy="8.2" r="0.5" fill="#ffffff" />

      <circle cx="42.4" cy="9.2" r="3.7" fill="var(--snow-frog-skin)" />
      <circle cx="42.4" cy="9.2" r="2.4" fill="var(--snow-frog-eye)" />
      <circle cx="41.7" cy="9.2" r="1.35" fill="var(--snow-frog-ink)" />
      <circle cx="41.2" cy="8.6" r="0.5" fill="#ffffff" />
      {/* Half closed while she takes offence (#1414) */}
      <path
        className="snow-frog-lids"
        d="M47 9.8 Q47.4 5.4 50.4 5.2 Q53.4 5.4 53.6 7.4 Z M39 7.8 Q39.4 5.6 42.4 5.6 Q45.4 5.8 45.8 10.2 Z"
        fill="var(--snow-frog-skin-dark)"
      />

      <ellipse cx="46" cy="16.4" rx="2.1" ry="1.15" fill="var(--snow-frog-cheek)" />
      <path
        d="M39.8 15.2 Q42.5 17.4 45.2 16"
        stroke="var(--snow-frog-ink)"
        strokeWidth="1.2"
        strokeLinecap="round"
        fill="none"
      />

      {/* Frog arm gripping handlebar */}
      <g ref={armDriveRef}>
        <path
          d="M46.5 23.4 Q42.5 22.4 39 19.8"
          stroke="var(--snow-frog-skin)"
          strokeWidth="3.5"
          strokeLinecap="round"
          fill="none"
        />
        <circle cx="38.5" cy="19.5" r="2.1" fill="var(--snow-frog-skin)" />
      </g>

      {/* Waving arm & sparkle easter egg */}
      <g ref={armWaveRef} className="snow-frog-arm-wave" style={{ display: 'none' }}>
        <path
          d="M46.5 23.4 Q40.5 18.8 36.5 12.5"
          stroke="var(--snow-frog-skin)"
          strokeWidth="3.4"
          strokeLinecap="round"
          fill="none"
        />
        <circle cx="36.2" cy="12.2" r="2.2" fill="var(--snow-frog-skin)" />
        <path
          d="M34.6 10.6 L33.8 8.8 M36.2 10.2 L36.1 8.2 M37.8 10.8 L38.5 9"
          stroke="var(--snow-frog-skin)"
          strokeWidth="1.2"
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <g ref={sparkleRef} className="snow-frog-sparkle" style={{ display: 'none' }}>
        <path
          d="M31 4.5 L31.6 6.4 L33.5 7 L31.6 7.6 L31 9.5 L30.4 7.6 L28.5 7 L30.4 6.4 Z"
          fill="var(--snow-frog-lamp)"
        />
        <path
          d="M35.5 2.5 L35.9 3.7 L37.1 4.1 L35.9 4.5 L35.5 5.7 L35.1 4.5 L33.9 4.1 L35.1 3.7 Z"
          fill="var(--snow-frog-lamp)"
        />
      </g>

      <g className="snow-frog-machine">
        {/* Front & rear wheels */}
        <circle cx="24" cy="40.8" r="5" fill="var(--snow-frog-wheel)" />
        <circle cx="24" cy="40.8" r="2.5" fill="var(--snow-frog-metal)" />
        <g ref={wheelFrontRef} className="snow-frog-spin">
          <path
            d="M24 38.6 L24 43 M21.8 40.8 L26.2 40.8"
            stroke="var(--snow-frog-wheel)"
            strokeWidth="1.1"
            strokeLinecap="round"
            fill="none"
          />
        </g>

        <circle cx="46" cy="40.6" r="5.3" fill="var(--snow-frog-wheel)" />
        <circle cx="46" cy="40.6" r="2.6" fill="var(--snow-frog-metal)" />
        <g ref={wheelBackRef} className="snow-frog-spin">
          <path
            d="M46 38.3 L46 42.9 M43.7 40.6 L48.3 40.6"
            stroke="var(--snow-frog-wheel)"
            strokeWidth="1.1"
            strokeLinecap="round"
            fill="none"
          />
        </g>
      </g>
    </svg>
  )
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
