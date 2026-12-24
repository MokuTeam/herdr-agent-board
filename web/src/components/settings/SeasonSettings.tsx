import { SEASONS, type SeasonChoice } from '../../../../src/core/seasons.ts'
import { dateIn } from '../../../../src/core/time.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { forecastKey, weatherLabel } from '../../models/seasons.ts'
import { changeSeasons, useSeasonSettings, useSeasons } from '../../state/SeasonProvider.tsx'
import {
  setIciclesEnabled,
  setSnowEnabled,
  setSnowFull,
  useIciclesEnabled,
  useReducedMotion,
  useSnowEnabled,
  useSnowQuality,
} from '../../state/snow.ts'
import { setTreeStands, useTreeStands } from '../../state/tree.ts'
import { PlaceEditor } from '../PlaceEditor.tsx'
import { Switch } from './Switch.tsx'

export function SeasonSettings() {
  const t = useT()
  const { choice, weather, holidays, home } = useSeasonSettings()
  const { now, forecasts, daysOff } = useSeasons()
  const reduced = useReducedMotion()
  const enabled = useSnowEnabled(true)
  const snowOn = enabled && choice !== 'off'
  const iciclesOn = useIciclesEnabled()
  const { light: snowLight, auto, byPace } = useSnowQuality()
  const treeOn = useTreeStands(now) && choice !== 'off'
  const select = (next: SeasonChoice) => {
    if (next === 'winter' || (choice === 'off' && next !== 'off')) setSnowEnabled(true)
    changeSeasons({ choice: next })
  }
  function toggleSnow() {
    // Keep the old Snow shortcut useful, including after migrating a browser with snow=0.
    changeSeasons({ choice: choice === 'off' ? 'winter' : choice === 'winter' && snowOn ? 'off' : choice })
    setSnowEnabled(!snowOn)
  }
  const current = weather && forecasts.get(forecastKey(home))
  const choiceNote = reduced
    ? t('season.reduced')
    : current && choice !== 'off'
      ? t('season.current', { sky: weatherLabel(t, current) })
      : t('season.note')
  const weatherHint = !home?.point ? 'season.needsCity' : current === null ? 'season.offline' : ''
  const holidayHint = !home?.country
    ? 'season.needsCountry'
    : daysOff.get(`${home.country}/${dateIn(now, home.zone).slice(0, 4)}`) === null
      ? 'season.datesUnavailable'
      : ''
  return (
    <>
      <div className="set-sec-head">
        <h3>{t('season.title')}</h3>
        <span className="set-scope">{t('set.scope.browser')}</span>
      </div>
      <div className="set-group set-seasons">
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('season.choice')}</b>
            <small>{choiceNote}</small>
          </div>
          <select
            className="set-select"
            aria-label={t('season.choice')}
            value={choice}
            onChange={e => select(e.currentTarget.value as SeasonChoice)}
          >
            {['off', 'auto', ...SEASONS].map(id => (
              <option key={id} value={id}>
                {t(`season.${id}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('season.weather')}</b>
            <small>{t('season.weatherNote')}</small>
            {weather && weatherHint && <small role="status">{t(weatherHint)}</small>}
          </div>
          <Switch checked={weather} label={t('season.weather')} onToggle={() => changeSeasons({ weather: !weather })} />
        </div>
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('season.holidays')}</b>
            <small>{t('season.holidayNote')}</small>
            {holidays && holidayHint && <small role="status">{t(holidayHint)}</small>}
          </div>
          <Switch
            checked={holidays}
            label={t('season.holidays')}
            onToggle={() => changeSeasons({ holidays: !holidays })}
          />
        </div>
        <div className="set-row">
          <PlaceEditor home value={home} onChange={home => changeSeasons({ home })} />
        </div>
      </div>
      <div className="set-sec-head">
        <h3>{t('season.winter')}</h3>
      </div>
      <div className="set-group set-seasons">
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('set.snow')}</b>
            <small>{t('set.snow.note')}</small>
          </div>
          <Switch checked={snowOn} label={t('set.snow')} onToggle={toggleSnow} />
        </div>
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('set.icicles')}</b>
            <small>{t('set.icicles.note')}</small>
          </div>
          <Switch
            checked={snowOn && iciclesOn}
            disabled={!snowOn}
            label={t('set.icicles')}
            onToggle={() => setIciclesEnabled(!iciclesOn)}
          />
        </div>
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('set.snowFull')}</b>
            <small>{t('set.snowFull.note')}</small>
            {snowOn && byPace && <small>{t('set.snowFull.slow')}</small>}
            {!auto && (
              <button type="button" className="set-reset" onClick={() => setSnowFull(null)}>
                {t('season.autoQuality')}
              </button>
            )}
          </div>
          <Switch
            checked={snowOn && !snowLight}
            disabled={!snowOn}
            label={t('set.snowFull')}
            onToggle={() => setSnowFull(snowLight)}
          />
        </div>
        <div className="set-row">
          <div className="set-lbl">
            <b>{t('set.tree')}</b>
            <small>{t('set.tree.note')}</small>
          </div>
          <Switch
            checked={treeOn}
            disabled={choice === 'off'}
            label={t('set.tree')}
            onToggle={() => setTreeStands(!treeOn, now)}
          />
        </div>
      </div>
    </>
  )
}
