import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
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
