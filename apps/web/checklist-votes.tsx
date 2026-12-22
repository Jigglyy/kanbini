// Votes on a checklist's items, in shared workspaces only: pick the items in
// the order you like them. The desktop UI has no accounts, so the web build
// inserts these (swaps.ts), built from the app's own components.
import { ArrowUp, ListOrdered } from 'lucide-react'
import { createContext, type KeyboardEvent, type ReactNode, useContext, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { type Ballot, type Standing, tally } from './ranking'
import { current, save, subscribe } from './vote-store'
import type { Votes } from './votes'

type Checklist = { id: string; items: { id: string; text: string }[] }
const count = (checklist: Checklist, votes: Votes | null) =>
  tally(checklist.items.map((i) => i.id), votes?.checklists[checklist.id] ?? [])

const SUFFIX: Record<string, string> = { one: 'st', two: 'nd', few: 'rd' }
const rules = new Intl.PluralRules('en', { type: 'ordinal' })
const ordinal = (n: number) => `${n}${SUFFIX[rules.select(n)] ?? 'th'}`

// The board behind the card listens to every key: Delete on a vote button would delete the card.
const keepKeys = (e: KeyboardEvent): void => {
  if (['Enter', ' ', 'Delete', 'Backspace'].includes(e.key)) e.stopPropagation()
}

/** On a card: how many people voted on what's in it, and who on hover. Nothing without votes. */
export function VoteCount({ card }: { card: { checklists: Checklist[] } }) {
  const votes = useSyncExternalStore(subscribe, current)
  const voters = [...new Set(card.checklists.flatMap((c) => count(c, votes).ballots.map((b) => b.by)))]
  if (voters.length === 0) return null
  return (
    <span className="flex items-center gap-0.5 text-xs text-muted-foreground" title={`Voted: ${voters.join(', ')}`}>
      <ListOrdered className="size-3.5" aria-hidden />
      {voters.length}
      <span className="sr-only"> voted</span>
    </span>
  )
}

type Voting = { ballots: Ballot[]; standings: Map<string, Standing>; mine: string[]; vote?: (ranking: string[]) => void }
const Voting = createContext<Voting | null>(null)

/** Around a checklist's items: the Vote button, and while it's open, everyone's order. */
export function ChecklistVotes({ checklist, children }: { checklist: Checklist; children: ReactNode }) {
  const votes = useSyncExternalStore(subscribe, current)
  const [open, setOpen] = useState(false)
  const { ballots, standings } = count(checklist, votes)
  const mine = ballots.find((b) => b.by === votes?.me)?.ranking ?? []
  const canVote = votes?.canVote === true && checklist.items.length > 1
  const vote = (ranking: string[]): void => void save(checklist.id, ranking)
  const text = (id: string) => checklist.items.find((i) => i.id === id)?.text
  const label = canVote ? (open ? 'Done' : mine.length ? 'Change vote' : 'Vote') : open ? 'Hide votes' : 'Show votes'
  const shown = canVote || ballots.length > 0
  return (
    <Voting.Provider value={{ ballots, standings, mine, vote: open && canVote ? vote : undefined }}>
      {shown && (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground" onKeyDown={keepKeys}>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
              <ListOrdered className="size-3.5" aria-hidden />
              {label}
            </Button>
            {ballots.length > 0 && (
              <span className="tabular-nums">
                {ballots.length} of {votes?.voters.length} voted
              </span>
            )}
          </div>
          {open && canVote && (
            <p>Pick your favorite. To rank more, keep picking in order, best first. Pick one again to take it out. It saves as you go.</p>
          )}
        </div>
      )}
      {children}
      {shown && open && (
        <div aria-live="polite" className="flex flex-col gap-1 text-xs text-muted-foreground">
          {ballots.map(({ by, ranking }) => (
            <p key={by} className="wrap-anywhere">
              <span className="font-medium text-foreground">{by}</span>: {ranking.map(text).join(' > ')}
            </p>
          ))}
          {ballots.length > 0 && <p>An option gets a point for every other one someone put it above. Options nobody picked don't count.</p>}
        </div>
      )}
    </Voting.Provider>
  )
}

/** On one item: its result, or while voting, the buttons that place it in your order. */
export function ItemVotes({ item }: { item: Checklist['items'][number] }) {
  const voting = useContext(Voting)
  const standing = voting?.standings.get(item.id)
  if (!voting || !standing) return null
  const { ballots, mine, vote } = voting
  if (vote) {
    const at = mine.indexOf(item.id)
    const label = at < 0 ? 'Pick' : `Your ${ordinal(at + 1)}`
    const others = mine.filter((id) => id !== item.id)
    return (
      <span className="-mt-1 flex shrink-0 items-center gap-1" onKeyDown={keepKeys}>
        {/* Never `disabled` for the 1st: that would drop the keyboard focus it just moved up with. */}
        {at >= 0 && mine.length > 1 && (
          <button
            type="button"
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground aria-disabled:opacity-30"
            aria-disabled={at === 0}
            aria-label={`Move up: ${item.text}`}
            onClick={() => at > 0 && vote([...others.slice(0, at - 1), item.id, ...others.slice(at - 1)])}
          >
            <ArrowUp className="size-4" aria-hidden />
          </button>
        )}
        <Button
          variant={at < 0 ? 'outline' : 'default'}
          size="sm"
          disabled={item.id.startsWith('tmp-')} // just typed, not on the server yet
          aria-pressed={at >= 0}
          aria-label={`${label}: ${item.text}`}
          onClick={() => vote(at < 0 ? [...mine, item.id] : others)}
        >
          {label}
        </Button>
      </span>
    )
  }
  if (ballots.length === 0) return null
  const { place, points } = standing
  return (
    <span
      className={cn('shrink-0 text-xs leading-5 tabular-nums', place === 1 ? 'font-medium text-foreground' : 'text-muted-foreground')}
    >
      {points > 0 && `${ordinal(place)} · `}
      {points} {points === 1 ? 'pt' : 'pts'}
    </span>
  )
}
