// The votes this tab shows: the server's last answer, with your own clicks on
// top until they're saved.
import { call, events } from './bridge'
import type { Ballot } from './stars'
import type { Votes } from './votes'

let saved: Votes | null = null // null: your own boards, where nobody else votes
let shown: Votes | null = null
const unsaved = new Map<string, Ballot['stars']>() // your newest ballot by checklist
let saving = false
let asked = 0
let answered = 0
const listeners = new Set<() => void>()

export const current = (): Votes | null => shown
export function subscribe(changed: () => void): () => void {
  listeners.add(changed)
  return () => listeners.delete(changed)
}

function withMine(votes: Votes, checklistId: string, stars: Ballot['stars']): Votes {
  const ballots = votes.checklists[checklistId] ?? []
  const mine = { by: votes.me, stars }
  const next = ballots.some((b) => b.by === votes.me) ? ballots.map((b) => (b.by === votes.me ? mine : b)) : [...ballots, mine]
  return { ...votes, checklists: { ...votes.checklists, [checklistId]: next } }
}
function show(): void {
  shown = saved && [...unsaved].reduce((votes, [id, stars]) => withMine(votes, id, stars), saved)
  listeners.forEach((changed) => changed())
}

async function load(): Promise<void> {
  const mine = ++asked
  const next = await call('votes:get').catch(() => undefined)
  if (next === undefined || mine < answered) return // failed, or something newer is known by now
  answered = mine
  saved = next
  show()
}
events.addEventListener('open', load) // the first connection, and after a dropped one
events.addEventListener('votes:changed', load)

/** Shows your ballot at once and saves it. While one is being saved only the
 *  newest waits, so quick clicks neither pile up nor arrive out of order. */
export async function save(checklistId: string, stars: Ballot['stars']): Promise<void> {
  unsaved.set(checklistId, stars)
  show()
  if (saving) return // the loop below gets to it
  saving = true
  while (unsaved.size > 0) {
    const [id, newest] = [...unsaved][0]!
    try {
      await call('votes:set', { checklistId: id, stars: newest })
      saved = saved && withMine(saved, id, newest)
      answered = ++asked // answers still on their way don't have this ballot
      if (unsaved.get(id) === newest) unsaved.delete(id)
    } catch (err) {
      unsaved.delete(id) // back to what the server has
      show()
      alert((err as Error).message)
    }
    show()
  }
  saving = false
  void load()
}
