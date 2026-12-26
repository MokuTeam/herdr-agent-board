import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { liveCall } from '../../src/core/mokupilot-live.ts'
import { LiveText } from '../../web/src/components/mokupilot/MokupilotPanel.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'

test('owner sees escaped text and both partials', () => {
  const html = renderToStaticMarkup(
    <I18nProvider lang="en">
      <LiveText
        value={{
          phase: 'recording',
          fault: false,
          quiet: {},
          partials: { mic: '<script>', system: 'other' },
          lines: [{ id: '1', rev: 1, start: 0, source: 'system', text: '<img onerror=x>', voice: 'v1' }],
        }}
      />
    </I18nProvider>,
  )
  expect(html).toContain('&lt;script&gt;')
  expect(html).toContain('&lt;img')
  expect(html).toContain('other')
  expect(html).toContain('v1')
})

for (const [lang, mic, system, denied, gone, silent] of [
  ['en', 'You', 'Other side', 'Permission denied', 'Audio device disconnected', 'No sound detected'],
  ['ru', 'Вы', 'Собеседник', 'Нет разрешения на запись', 'Аудиоустройство отключено', 'Звук не обнаружен'],
] as const) {
  test(`immediate source warnings and recovery in ${lang}`, () => {
    const v = liveCall()
    const render = () =>
      renderToStaticMarkup(
        <I18nProvider lang={lang}>
          <LiveText value={v.snapshot()} />
        </I18nProvider>,
      )
    v.apply({
      type: 'state',
      instance: 'i',
      seq: 0,
      call: { id: 'c', phase: 'recording' },
      lines: [],
      inputs: { mic: { health: 'no_right' }, system: { health: 'device_gone' } },
    })
    expect(render()).toContain(`${mic} · ${denied}`)
    expect(render()).toContain(`${system} · ${gone}`)
    v.apply({ type: 'input', seq: 1, source: 'system', health: 'no_right' })
    v.apply({ type: 'input', seq: 2, source: 'mic', health: 'device_gone' })
    expect(render()).toContain(`${mic} · ${gone}`)
    expect(render()).toContain(`${system} · ${denied}`)
    v.apply({ type: 'input', seq: 3, source: 'mic', health: 'ok' })
    v.apply({ type: 'input', seq: 4, source: 'system', health: 'silent' })
    expect(render()).not.toContain(gone)
    expect(render()).not.toContain(denied)
    expect(render()).not.toContain(silent)
    expect(
      renderToStaticMarkup(
        <I18nProvider lang={lang}>
          <LiveText value={{ ...v.snapshot(), quiet: { system: 0 } }} />
        </I18nProvider>,
      ),
    ).toContain(`${system} · ${silent}`)
  })
}
