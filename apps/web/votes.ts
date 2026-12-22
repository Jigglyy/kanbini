// Votes on the items of a shared workspace's checklists, in <workspace
// folder>/votes.json. The gateway keeps them: Kanbini's own database has no
// accounts to count a vote for.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canEdit, store, type Space, type User } from './accounts'
import { average, type Ballot, onItems } from './stars'

/** What one member sees: who can vote, and everyone's ballots by checklist id. */
export type Votes = { me: string; canVote: boolean; voters: string[]; checklists: Record<string, Ballot[]> }

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)
const fileOf = (space: Space) => join(space.dir, 'votes.json')
const MAX_FILE = 1024 * 1024
const canVote = (space: Space, user: User) => !!space.workspace?.members.includes(user.id) && canEdit(space, user.id)

type Stars = Ballot['stars']
/** Stars by checklist id and account id. 0.23 saved a ranking instead (item ids,
 *  best first), and 0.22.0 votes on whole cards (lists of account ids; nothing matches those). */
function read(space: Space): Record<string, Record<string, Stars | string[]>> {
  try {
    return JSON.parse(readFileSync(fileOf(space), 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // never overwrite votes we couldn't read
    return {}
  }
}

/** A ranking from 0.23 as stars: 5 for the first, 4 for the second, down to 1. */
const asStars = (saved: Stars | string[]): Stars =>
  Array.isArray(saved) ? Object.fromEntries(saved.map((id, i) => [id, Math.max(1, 5 - i)])) : saved

/** The workspace's votes as `user` sees them; null on an account's own boards,
 *  where there's nobody to vote with. Only people who can vote now count. */
export function votesFor(space: Space, user: User): Votes | null {
  if (!space.workspace) return null
  const voters = store.users.filter((u) => canVote(space, u))
  const checklists: Votes['checklists'] = {}
  for (const [id, saved] of Object.entries(read(space))) {
    const ballots = voters.flatMap((u) => (saved[u.id] ? [{ by: u.username, stars: asStars(saved[u.id]!) }] : []))
    if (ballots.length) checklists[id] = ballots
  }
  return { me: user.username, canVote: canVote(space, user), voters: voters.map((u) => u.username), checklists }
}

/** Saves the account's ballot on a checklist (an empty one takes it back);
 *  false when they can't vote, the request makes no sense or the file is full. */
export function setVote(space: Space, user: User, checklistId: unknown, stars: unknown): boolean {
  if (!canVote(space, user) || !isId(checklistId) || typeof stars !== 'object' || !stars || Array.isArray(stars)) return false
  const given = Object.entries(stars)
  if (!given.every(([id, n]) => isId(id) && [1, 2, 3, 4, 5].includes(n))) return false
  const saved = read(space)
  const { [user.id]: _old, ...others } = saved[checklistId] ?? {}
  const ballots = given.length ? { ...others, [user.id]: stars as Stars } : others
  if (Object.keys(ballots).length) saved[checklistId] = ballots
  else delete saved[checklistId]
  // shortcut: 1 MB of votes per workspace, about 5,000 ballots, and a deleted checklist's stay (undo brings it back with them); prune those when a team gets there.
  const json = JSON.stringify(saved)
  if (given.length > 0 && json.length > MAX_FILE) return false
  const file = fileOf(space)
  mkdirSync(space.dir, { recursive: true })
  writeFileSync(`${file}.tmp`, json, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  return true
}

/** Added to these MCP tools' descriptions in a shared workspace. */
export const VOTE_HINTS: Record<string, string> = {
  kanbini_get_card:
    " Members of this workspace can vote on a checklist's items in the app (you can't), giving each 1 to 5 stars. An item with " +
    'votes has `stars` (the average: the highest is ahead so far, equal ones are ties) and `votes` (stars by user name), and its ' +
    'checklist has `notVoted` (who has rated none of it yet: voting never closes). No `stars` means nobody rated that item.',
  kanbini_get_board:
    " People's votes on checklist items show only with `detail: \"full\"` (add `listId` to keep that small) and in kanbini_get_card.",
  kanbini_manage_checklist: ' To let people vote on options, make a checklist with one item per option: members can rate them in the app.'
}

/** What an MCP read answered, with the votes on each checklist in it. */
export function addVotes(answer: string, { voters, checklists }: Pick<Votes, 'voters' | 'checklists'>): string {
  if (Object.keys(checklists).length === 0) return answer
  return JSON.stringify(JSON.parse(answer), (_key, value) => {
    if (!Array.isArray(value?.items) || !checklists[value.id]) return value
    const items: { id: string }[] = value.items
    const ballots = onItems(items.map((i) => i.id), checklists[value.id]!)
    if (ballots.length === 0) return value
    return {
      ...value,
      items: items.map((i) => {
        const votes = Object.fromEntries(ballots.flatMap((b) => (b.stars[i.id] ? [[b.by, b.stars[i.id]]] : [])))
        return Object.keys(votes).length ? { ...i, stars: average(i.id, ballots), votes } : i
      }),
      notVoted: voters.filter((name) => !ballots.some((b) => b.by === name))
    }
  })
}
