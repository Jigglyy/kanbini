// Votes on the items of a shared workspace's checklists, in <workspace
// folder>/votes.json. The gateway keeps them: Kanbini's own database has no
// accounts to count a vote for.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canEdit, store, type Space, type User } from './accounts'
import { type Ballot, tally } from './ranking'

/** What one member sees: who can vote, and everyone's ballots by checklist id. */
export type Votes = { me: string; canVote: boolean; voters: string[]; checklists: Record<string, Ballot[]> }

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)
const fileOf = (space: Space) => join(space.dir, 'votes.json')
const MAX_FILE = 1024 * 1024
const canVote = (space: Space, user: User) => !!space.workspace?.members.includes(user.id) && canEdit(space, user.id)

/** Item ids, best first, by checklist id and account id. A file from 0.22.0 also
 *  has votes on whole cards (lists of account ids); nothing matches those. */
function read(space: Space): Record<string, Record<string, string[]>> {
  try {
    return JSON.parse(readFileSync(fileOf(space), 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // never overwrite votes we couldn't read
    return {}
  }
}

/** The workspace's votes as `user` sees them; null on an account's own boards,
 *  where there's nobody to vote with. Only people who can vote now count. */
export function votesFor(space: Space, user: User): Votes | null {
  if (!space.workspace) return null
  const voters = store.users.filter((u) => canVote(space, u))
  const checklists: Votes['checklists'] = {}
  for (const [id, saved] of Object.entries(read(space))) {
    const ballots = voters.flatMap((u) => (saved[u.id] ? [{ by: u.username, ranking: saved[u.id]! }] : []))
    if (ballots.length) checklists[id] = ballots
  }
  return { me: user.username, canVote: canVote(space, user), voters: voters.map((u) => u.username), checklists }
}

/** Saves the account's ballot on a checklist (an empty one takes it back);
 *  false when they can't vote, the request makes no sense or the file is full. */
export function setVote(space: Space, user: User, checklistId: unknown, ranking: unknown): boolean {
  if (!canVote(space, user) || !isId(checklistId) || !Array.isArray(ranking)) return false
  if (!ranking.every(isId) || new Set(ranking).size !== ranking.length) return false
  const saved = read(space)
  const { [user.id]: _old, ...others } = saved[checklistId] ?? {}
  const ballots = ranking.length ? { ...others, [user.id]: ranking } : others
  if (Object.keys(ballots).length) saved[checklistId] = ballots
  else delete saved[checklistId]
  // shortcut: 1 MB of votes per workspace, about 5,000 ballots, and a deleted checklist's stay (undo brings it back with them); prune those when a team gets there.
  const json = JSON.stringify(saved)
  if (ranking.length > 0 && json.length > MAX_FILE) return false
  const file = fileOf(space)
  mkdirSync(space.dir, { recursive: true })
  writeFileSync(`${file}.tmp`, json, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  return true
}

/** Added to these MCP tools' descriptions in a shared workspace. */
export const VOTE_HINTS: Record<string, string> = {
  kanbini_get_card:
    " Members of this workspace can vote on a checklist's items in the app (you can't), ranking them best first. A checklist with " +
    'votes has `votes` (per voter, `by` is the user name and `ranking` the items in their order; items left out rank below the ' +
    'rest) and `notVoted` (who still can: voting never closes), and each of its items has `place` (1 = ahead so far, equal places ' +
    'are ties) and `points` (one for every item a voter put it above; items nobody ranked don\'t count). No `votes` means nobody ' +
    "voted for an item that's there now.",
  kanbini_get_board:
    " People's votes on checklist items show only with `detail: \"full\"` (add `listId` to keep that small) and in kanbini_get_card.",
  kanbini_manage_checklist: ' To let people vote on options, make a checklist with one item per option: members can rank them in the app.'
}

/** What an MCP read answered, with the votes on each checklist in it. */
export function addVotes(answer: string, { voters, checklists }: Pick<Votes, 'voters' | 'checklists'>): string {
  if (Object.keys(checklists).length === 0) return answer
  return JSON.stringify(JSON.parse(answer), (_key, value) => {
    const cast = Array.isArray(value?.items) ? checklists[value.id] : undefined
    if (!cast) return value
    const items: { id: string; text: string }[] = value.items
    const { ballots, standings } = tally(items.map((i) => i.id), cast)
    if (ballots.length === 0) return value
    const text = new Map(items.map((i) => [i.id, i.text]))
    return {
      ...value,
      items: items.map((i) => ({ ...i, ...standings.get(i.id) })),
      votes: ballots.map(({ by, ranking }) => ({ by, ranking: ranking.map((id) => text.get(id)) })),
      notVoted: voters.filter((name) => !ballots.some((b) => b.by === name))
    }
  })
}
