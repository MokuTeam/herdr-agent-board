// Which scene the board has (#1223): by the settings, the date and the weather. This much of the seasons
// is on every page. The scenes themselves are parts of the page (parts.ts, #1460), asked for once the
// board is drawn and only where one is on; each fades in when it is there, over cards that stay where
// they are. A dry winter keeps a still sky behind the frost.
import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n/I18nProvider.tsx'
import { moonPercent } from '../models/moon.ts'
import { crosswind, forecastKey, previewMoon, previewWeather, sceneAt, skyScene } from '../models/seasons.ts'
import { type Part, sayMissing, seasonsPart, usePart, winterPart } from '../parts.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useSeasons } from '../state/SeasonProvider.tsx'
import { useSnowEnabled } from '../state/snow.ts'
import { frogHere } from '../state/tree.ts'
import { useThaw } from '../state/winter.ts'

/**
 * The cards come in first (hooks/useFlip.ts): a scene's start takes the page for a moment, and would stop
 * them half way.
 */
const BOARD_IN_MS = 500
/** A scene that did not come though the board is there is asked for again after so long. */
const AGAIN_MS = 30_000

/**
 * A scene's part, asked for while `on`: the part once it is here, and whether it is on its way. Nobody
 * clicked for it, so one that does not come says nothing: the board is whole without it, and it is asked
 * for again, at once when a lost connection is back. `onOld` hears that the board has another build than
 * the page, where asking again is of no use.
 */
function useScene<M>(part: Part<M>, on: boolean, boardIn: boolean, onOld: () => void): [M | null, boolean] {
  const { data, connected } = useBoardContext()
  const [missing, setMissing] = useState(false)
  const wanted = on && !!data && connected && !missing
  const module = usePart(part, wanted && boardIn, why => (why === 'updated' ? onOld() : setMissing(true)))
  useEffect(() => {
    if (!missing) return
    const timer = setTimeout(() => setMissing(false), connected ? AGAIN_MS : 0)
    return () => clearTimeout(timer)
  }, [missing, connected])
  return [module, wanted && !module]
}

export function SeasonLayer() {
  const { settings, forecasts, now } = useSeasons()
  const t = useT()
  const { data, toast } = useBoardContext()
  const drawn = !!data
  const [boardIn, setBoardIn] = useState(false)
  useEffect(() => {
    if (!drawn) return
    const timer = setTimeout(() => setBoardIn(true), BOARD_IN_MS)
    return () => clearTimeout(timer)
  }, [drawn])
  // A page from before an update reloads by itself when a board of another version comes (api/useBoard.ts).
  // One whose first board is already the new one never does: it says so, once for both scenes.
  const [old, setOld] = useState(false)
  const said = useRef(false)
  const onOld = () => {
    if (!said.current) sayMissing('updated', t, toast)
    said.current = true
    setOld(true)
  }
  const snows = useSnowEnabled(true)
  const [preview] = useState(() => (typeof window === 'undefined' ? undefined : previewWeather(window.location)))
  const [moonTime] = useState(() => (typeof window === 'undefined' ? undefined : previewMoon(window.location)))
  const [perf] = useState(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('perf') === '1',
  )
  const key = settings.weather ? forecastKey(settings.home) : ''
  const weather = preview ?? (key ? forecasts.get(key) : undefined) ?? undefined
  const scene = sceneAt(preview ? { ...settings, weather: true } : settings, now, weather)
  // Only the real weather melts a snowman, never one looked at through ?weather=, and only while he is
  // on the page.
  useThaw(scene === 'winter' && !preview ? weather : undefined)
  // Wait for the forecast before asking for a scene and allocating the page-size winter buffers.
  // A failed lookup has a null result and falls through to the seasonal fallback.
  const sky = !preview && key && !forecasts.has(key) ? null : scene
  const backdrop = sky === 'winter' && weather ? skyScene(weather) : null
  const outdoors = (!!sky && (sky !== 'winter' || !!backdrop)) || perf
  const [Winter, snowComes] = useScene(winterPart, !old && sky === 'winter' && snows, boardIn, onOld)
  const [Seasons] = useScene(seasonsPart, !old && outdoors, boardIn, onOld)
  useEffect(() => Seasons?.seasonHud(), [Seasons])
  // The frog comes with the snow: the tree beside her need not hold for a moment what she will.
  useEffect(() => {
    if (!snowComes) return
    frogHere.set(true)
    return () => frogHere.set(false)
  }, [snowComes])
  if (!sky) return null
  const moon =
    weather && !weather.day && (weather.sky === 'clear' || weather.sky === 'partly')
      ? moonPercent(moonTime ?? now, settings.home?.point?.lat)
      : 0
  if (sky === 'winter')
    return (
      <>
        {Seasons && weather && backdrop && <Seasons.SkyCanvas scene={backdrop} weather={weather} moon={moon} still />}
        {/* Also with the snow off, once it was on: it fades out by itself. */}
        {Winter && (
          <Winter.SnowCanvas
            intensity={backdrop ? 0 : (weather?.intensity ?? 1)}
            snowDepthCm={weather?.snowDepthCm}
            crosswind={crosswind(weather?.wind)}
          />
        )}
      </>
    )
  if (!Seasons) return null
  if (sky === 'spring' || sky === 'summer' || sky === 'autumn' || sky === 'storm')
    return <Seasons.OutdoorCanvas sky={sky === 'storm' ? 'spring' : sky} weather={weather} />
  return weather ? <Seasons.SkyCanvas scene={sky} weather={weather} moon={moon} /> : null
}
