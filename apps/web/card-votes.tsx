// Votes on cards, in shared workspaces only: a count on the card and a Vote
// button in its detail. The desktop UI has no accounts, so the web build
// inserts these (swaps.ts), built from the app's own components.
import { ThumbsUp } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { call, events } from './bridge'
import type { Votes } from './votes'

let votes: Votes | null = null // null: your own boards, where nobody else votes
let latest = 0
const listeners = new Set<() => void>()

/** Shows the votes a call answers with, unless a newer call was made meanwhile. */
async function show(answer: Promise<Votes | null>): Promise<void> {
  const mine = ++latest
  const next = await answer
  if (mine !== latest) return
  votes = next
  listeners.forEach((changed) => changed())
}
const load = (): void => void show(call('votes:get')).catch(() => {})
events.addEventListener('open', load) // the first connection, and after a dropped one
events.addEventListener('votes:changed', load)

const useVotes = () =>
  useSyncExternalStore(
    (changed) => {
      listeners.add(changed)
      return () => listeners.delete(changed)
    },
    () => votes
  )

/** How many people voted for the card, and who on hover. Nothing without votes. */
export function VoteCount({ cardId }: { cardId: string }) {
  const card = useVotes()?.cards[cardId]
  if (!card) return null
  return (
    <span className="flex items-center gap-0.5 text-xs text-muted-foreground" title={`Voted: ${card.voters.join(', ')}`}>
      <ThumbsUp className="size-3.5" aria-hidden />
      {card.voters.length}
      <span className="sr-only">{card.voters.length === 1 ? ' vote' : ' votes'}</span>
    </span>
  )
}

/** Adds or takes back your vote. Viewers get the count alone: they can't change anything. */
export function VoteButton({ cardId }: { cardId: string }) {
  const all = useVotes()
  if (!all?.canVote) return <VoteCount cardId={cardId} />
  const { voters, mine } = all.cards[cardId] ?? { voters: [], mine: false }
  return (
    <Button
      variant={mine ? 'default' : 'outline'}
      size="sm"
      aria-pressed={mine}
      title={voters.length ? `Voted: ${voters.join(', ')}` : 'Vote for this card'}
      onClick={() => void show(call('votes:set', { cardId, vote: !mine })).catch((err: Error) => alert(err.message))}
    >
      <ThumbsUp className="size-3.5" aria-hidden />
      Vote
      {voters.length > 0 && <span className="tabular-nums">{voters.length}</span>}
    </Button>
  )
}
