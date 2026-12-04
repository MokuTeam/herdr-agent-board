import type { PointerEventHandler, RefObject } from 'react'

export const FROG_W = 68
export const FROG_H = 48
export const FROG_MARGIN = 16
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
  onPointerDown: PointerEventHandler<HTMLButtonElement>
  onPointerUp: PointerEventHandler<HTMLButtonElement>
  onPointerCancel: PointerEventHandler<HTMLButtonElement>
  onClick: () => void
}

/**
 * Original frog-on-a-snowblower control sitting over the bottom-right floor corner.
 * Uses CSS tokens so it stays crisp in both light and dark themes.
 */
export function SnowFrog({
  label,
  stageRef,
  trackRef,
  buttonRef,
  augerRef,
  wheelFrontRef,
  wheelBackRef,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onClick,
}: SnowFrogProps) {
  return (
    <div ref={stageRef} className="snow-frog-stage">
      <div ref={trackRef} className="snow-frog-track">
        <button
          ref={buttonRef}
          type="button"
          className="snow-frog"
          aria-label={label}
          title={label}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={onClick}
        >
          <svg viewBox="0 0 72 50" width={FROG_W} height={FROG_H} aria-hidden="true">
            <ellipse cx="37" cy="46.5" rx="27" ry="2.5" fill="var(--snow-frog-shadow)" />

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

            {/* Frog back leg & body */}
            <path
              d="M46 33 Q52.5 38 43.5 40.2 Q40.5 40.2 40.5 37.6 Q44.2 36.6 45 33 Z"
              fill="var(--snow-frog-skin-dark)"
            />
            <ellipse cx="51" cy="27" rx="9.2" ry="10.2" transform="rotate(10 51 27)" fill="var(--snow-frog-skin)" />
            <ellipse
              cx="47.4"
              cy="28.4"
              rx="5.3"
              ry="7"
              transform="rotate(10 47.4 28.4)"
              fill="var(--snow-frog-belly)"
            />

            {/* Cozy scarf */}
            <path d="M55 20.6 Q62.5 21.2 64.5 25.2 Q60.2 25.8 54.4 23 Z" fill="var(--snow-frog-scarf)" />
            <path d="M42.6 19.4 Q49 21.4 56 19.4 Q57 22 55 23.2 Q49 24.4 43 22.4 Z" fill="var(--snow-frog-scarf)" />

            {/* Frog head & eyes */}
            <ellipse cx="47.5" cy="14.5" rx="9" ry="7" fill="var(--snow-frog-skin)" />
            <circle cx="50.2" cy="8.8" r="3.7" fill="var(--snow-frog-skin)" />
            <circle cx="50.2" cy="8.8" r="2.4" fill="var(--snow-frog-eye)" />
            <circle cx="49.5" cy="8.8" r="1.35" fill="var(--snow-frog-ink)" />
            <circle cx="49" cy="8.2" r="0.5" fill="#ffffff" />

            <circle cx="42.4" cy="9.2" r="3.7" fill="var(--snow-frog-skin)" />
            <circle cx="42.4" cy="9.2" r="2.4" fill="var(--snow-frog-eye)" />
            <circle cx="41.7" cy="9.2" r="1.35" fill="var(--snow-frog-ink)" />
            <circle cx="41.2" cy="8.6" r="0.5" fill="#ffffff" />

            <ellipse cx="46" cy="16.4" rx="2.1" ry="1.15" fill="var(--snow-frog-cheek)" />
            <path
              d="M39.8 15.2 Q42.5 17.4 45.2 16"
              stroke="var(--snow-frog-ink)"
              strokeWidth="1.2"
              strokeLinecap="round"
              fill="none"
            />

            {/* Frog arm gripping handlebar */}
            <path
              d="M46.5 23.4 Q42.5 22.4 39 19.8"
              stroke="var(--snow-frog-skin)"
              strokeWidth="3.5"
              strokeLinecap="round"
              fill="none"
            />
            <circle cx="38.5" cy="19.5" r="2.1" fill="var(--snow-frog-skin)" />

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
          </svg>
        </button>
      </div>
    </div>
  )
}
