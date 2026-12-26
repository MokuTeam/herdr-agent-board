// The web board in React: the language, the live board, the side panels' place and the page,
// mounted on #root. In a phone's browser (models/remote-page.ts) the board waits behind pairing. The
// live signs loop at a pace of their own (models/pace.ts). A part that fails to draw shows what went
// wrong instead of an empty page (ErrorBoundary.tsx). On http://localhost:<port>/?confirm=<id> the
// page is the owner's confirmation window instead (#224, team/ConfirmScreen.tsx), and nothing of
// the board starts there.
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { RemoteGate } from './components/remote/RemoteGate.tsx'
import { ThreadsProvider } from './hooks/useThreads.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'
import { startPace } from './models/pace.ts'
import { keptLanguage, remotePage } from './models/remote-page.ts'
import { confirmPage, confirmScope } from './models/team-confirm.ts'
import { type PartMissing, panelsPart, usePart } from './parts.ts'
import { startPhoneApp } from './phone-app.ts'
import { BoardProvider } from './state/BoardProvider.tsx'
import { PanelProvider } from './state/PanelProvider.tsx'
import { SeasonProvider } from './state/SeasonProvider.tsx'

/** The confirmation window, which is in the part with Team; without it the page says so (ErrorBoundary). */
function ConfirmPage({ id }: { id: string }) {
  const [missing, setMissing] = useState<PartMissing | null>(null)
  const panels = usePart(panelsPart, true, setMissing)
  if (missing) throw new Error(`the page's files did not load (${missing})`)
  return panels && <panels.ConfirmScreen id={id} scope={confirmScope()} />
}

const root = document.getElementById('root')
const confirming = confirmPage()
const board = (
  <BoardProvider>
    <ThreadsProvider>
      <PanelProvider>
        <SeasonProvider>
          <App />
        </SeasonProvider>
      </PanelProvider>
    </ThreadsProvider>
  </BoardProvider>
)
if (root && confirming)
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary scope="page">
        <I18nProvider lang={document.documentElement.lang}>
          <ConfirmPage id={confirming} />
        </I18nProvider>
      </ErrorBoundary>
    </StrictMode>,
  )
else if (root)
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary scope="page">
        <I18nProvider lang={(remotePage() && keptLanguage()) || document.documentElement.lang}>
          {remotePage() ? <RemoteGate>{board}</RemoteGate> : board}
        </I18nProvider>
      </ErrorBoundary>
    </StrictMode>,
  )
if (!confirming) {
  if (remotePage()) startPhoneApp()
  startPace()
}
