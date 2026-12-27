// The button under a question that names a grant of an owner service (#1668). Every word on it is
// this board's own: the service's name from its list, the grant's from its texts, never the asker's.
import { type AskGrant, grantHref, grantService } from '../../../src/core/owner-grants.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { onNodePage } from '../models/master-owned.ts'
import { remotePage } from '../models/remote-page.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'

export function GrantButton({ grant }: { grant: AskGrant }) {
  const t = useT()
  const { data } = useBoardContext()
  // Another device's page has no owner services: it says where they are.
  if (remotePage()) return <p className="grant-note">{t('ownerServices.atComputer')}</p>
  const service = onNodePage(data) ? null : grantService(data?.ownerServices ?? [], grant.service)
  const given = !!service?.[grant.kind]
  const label = onNodePage(data)
    ? t('ownerServices.openOnMain')
    : !service
      ? t('ownerServices.open')
      : given
        ? t(grant.kind === 'answers' ? 'ownerServices.answersGiven' : 'ownerServices.confirmsGiven', {
            name: service.name,
          })
        : `${service.name}: ${t(grant.kind === 'answers' ? 'ownerServices.answersAllow' : 'ownerServices.confirmsAllow')}`
  return (
    <a className={given ? 'ask-link grant-link given' : 'ask-link grant-link'} href={grantHref(grant)}>
      {label} →
    </a>
  )
}
