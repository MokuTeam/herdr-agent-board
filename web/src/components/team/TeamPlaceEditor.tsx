import { useT } from '../../i18n/I18nProvider.tsx'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { changeSeasons, useSeasons } from '../../state/SeasonProvider.tsx'
import { PlaceEditor } from '../PlaceEditor.tsx'

/** A session belongs to an agent, not necessarily a teammate. Only show an association the
 * viewer explicitly made. Names and card keys stay in this browser, including on a paired phone. */
export function TeamPlaceEditor({ peer, name }: { peer: string; name: string }) {
  const { people } = useSeasons().settings
  const person = people.find(p => p.peer === peer)
  const other = people.filter(p => p.peer !== peer)
  const changeCards = (cards: string[]) => {
    if (person) changeSeasons({ people: [...other, { ...person, name, cards }] })
  }
  return (
    <PlaceEditor
      value={person?.place ?? null}
      onChange={place =>
        changeSeasons({ people: place ? [...other, { peer, name, place, cards: person?.cards ?? [] }] : other })
      }
    >
      {person && <SessionLinks cards={person.cards} changeCards={changeCards} />}
    </PlaceEditor>
  )
}

// A long board need only build the list of sessions for a picker that's actually open.
function SessionLinks({ cards, changeCards }: { cards: string[]; changeCards: (next: string[]) => void }) {
  const t = useT()
  const items = useBoardContext().data?.items ?? []
  return (
    <>
      <label>
        {t('season.addCard')}
        <select className="set-select" value="" onChange={e => changeCards([...cards, e.currentTarget.value])}>
          <option value="" disabled>
            {t('season.session')}
          </option>
          {items
            .filter(i => !cards.includes(i.key))
            .map(i => (
              <option key={i.key} value={i.key}>
                {i.name || i.key}
              </option>
            ))}
        </select>
      </label>
      {cards.map(key => (
        <button className="mini" type="button" key={key} onClick={() => changeCards(cards.filter(k => k !== key))}>
          {t('season.unlink', { name: items.find(i => i.key === key)?.name || key })}
        </button>
      ))}
    </>
  )
}
