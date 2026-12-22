// Votes on a checklist's items, in shared workspaces only: everyone gives each
// item 1 to 5 stars. The desktop UI has no accounts, so the web build inserts
// these (swaps.ts).
import { Star, Vote } from 'lucide-react'
import { createContext, type ReactNode, useContext, useState, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'
import { average, type Ballot, onItems } from './stars'
import { current, save, subscribe } from './vote-store'

type Item = { id: string; text: string }
type Checklist = { id: string; items: Item[] }
const useVotes = () => useSyncExternalStore(subscribe, current)

/** On a card: how many people voted on what's in it, and who on hover. Nothing without votes. */
export function VoteCount({ card }: { card: { checklists: Checklist[] } }) {
  const votes = useVotes()
  const voters = new Set(
    card.checklists.flatMap((c) => onItems(c.items.map((i) => i.id), votes?.checklists[c.id] ?? []).map((b) => b.by))
  )
  if (voters.size === 0) return null
  return (
    <span className="flex items-center gap-0.5 text-xs text-muted-foreground" title={`Voted: ${[...voters].join(', ')}`}>
      <Vote className="size-3.5" aria-hidden />
      {voters.size}
      <span className="sr-only"> voted</span>
    </span>
  )
}

type Voting = { ballots: Ballot[]; best: number; quiet: string; mine: Ballot['stars']; rate?: (itemId: string, stars: number) => void }
const Voting = createContext<Voting | null>(null)

// The two columns, the same on every item and in the heading over them.
const COLUMNS = 'flex items-center justify-end gap-3'
const TEAM = 'w-12 shrink-0'
const YOU = 'flex w-30 shrink-0 justify-center pointer-coarse:w-35'

/** Around a checklist's items: a heading over the votes, and under them who voted. */
export function ChecklistVotes({ checklist, children }: { checklist: Checklist; children: ReactNode }) {
  const votes = useVotes()
  const ids = checklist.items.map((i) => i.id)
  const ballots = onItems(ids, votes?.checklists[checklist.id] ?? [])
  if (!votes || ids.length === 0 || (!votes.canVote && ballots.length === 0)) return children
  const mine = ballots.find((b) => b.by === votes.me)?.stars ?? {}
  const rate = (itemId: string, stars: number): void => {
    const { [itemId]: _old, ...others } = mine
    void save(checklist.id, stars ? { ...others, [itemId]: stars } : others)
  }
  // A plain to-do list stays plain until someone votes: with a mouse, the stars show on hover.
  const quiet = ballots.length
    ? ''
    : 'transition-opacity pointer-fine:opacity-0 group-hover/votes:opacity-100 group-has-focus-visible/votes:opacity-100'
  return (
    <Voting.Provider
      value={{ ballots, best: Math.max(...ids.map((id) => average(id, ballots))), quiet, mine, rate: votes.canVote ? rate : undefined }}
    >
      <div className="group/votes flex flex-col">
        <div className={cn(COLUMNS, 'px-1 text-xs text-muted-foreground', quiet)} aria-hidden>
          {ballots.length > 0 && <span className={TEAM}>Team</span>}
          {votes.canVote && <span className={YOU}>You</span>}
        </div>
        {children}
        {ballots.length > 0 && (
          <details className="px-1 pt-1 text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer hover:text-foreground">
              {ballots.length} of {votes.voters.length} voted
            </summary>
            {ballots.map(({ by, stars }) => (
              <p key={by} className="pt-1 wrap-anywhere">
                <span className="font-medium text-foreground">{by}</span>:{' '}
                {checklist.items
                  .filter((i) => stars[i.id])
                  .sort((a, b) => stars[b.id]! - stars[a.id]!)
                  .map((i) => `${i.text} ${stars[i.id]}`)
                  .join(', ')}
              </p>
            ))}
          </details>
        )}
      </div>
    </Voting.Provider>
  )
}

/** On one item: the team's average, and your own stars to set. */
export function ItemVotes({ item }: { item: Item }) {
  const voting = useContext(Voting)
  const [hovered, setHovered] = useState(0)
  if (!voting) return null
  const { ballots, best, quiet, mine, rate } = voting
  const team = average(item.id, ballots)
  const yours = mine[item.id] ?? 0
  return (
    <div className={cn(COLUMNS, 'min-h-6 w-full sm:-my-0.5 sm:w-auto', quiet)}>
      {ballots.length > 0 && (
        <span className={TEAM} title={team ? `${team} of 5 stars` : 'No stars yet'} data-leads={team > 0 && team === best ? '' : undefined}>
          <svg className="block h-1.5 w-full rounded-full bg-foreground/15" aria-hidden>
            <rect width={`${team * 20}%`} height="100%" className={team === best ? 'fill-foreground' : 'fill-muted-foreground'} />
          </svg>
          <span className="sr-only">{team ? `Team: ${team} of 5 stars` : 'Team: no stars yet'}</span>
        </span>
      )}
      {rate && (
        <span role="radiogroup" aria-label={`Your stars for ${item.text}`} className={YOU} onPointerLeave={() => setHovered(0)}>
          {[1, 2, 3, 4, 5].map((n) => (
            <label
              key={n}
              title={n === yours ? 'Click again to clear' : undefined}
              className="relative cursor-pointer rounded p-1 has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-default pointer-coarse:p-1.5"
              onPointerEnter={(e) => e.pointerType === 'mouse' && setHovered(n)}
            >
              <input
                type="radio"
                name={`stars-${item.id}`}
                className="sr-only"
                aria-label={`${n} of 5`}
                checked={n === yours}
                disabled={item.id.startsWith('tmp-')} // just typed, not on the server yet
                onChange={() => rate(item.id, n)}
                onClick={() => {
                  setHovered(0) // or the preview would hide what the click did
                  if (n === yours) rate(item.id, 0)
                }}
                onKeyUp={(e) => {
                  if (e.key !== ' ' || n !== yours) return
                  e.preventDefault() // browsers don't click a chosen radio button for Space
                  rate(item.id, 0)
                }}
              />
              <Star className={cn('size-4', n <= (hovered || yours) ? 'fill-primary text-primary' : 'text-muted-foreground')} aria-hidden />
            </label>
          ))}
        </span>
      )}
    </div>
  )
}
