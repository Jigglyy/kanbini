// Votes on a shared workspace's cards, in <workspace folder>/votes.json. The
// gateway keeps them: Kanbini's own database has no accounts to count a vote for.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canEdit, store, type Space, type User } from './accounts'

/** What one member sees: per card with votes, who voted and whether they did. */
export type Votes = { canVote: boolean; cards: Record<string, { voters: string[]; mine: boolean }> }

const CARD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const fileOf = (space: Space) => join(space.dir, 'votes.json')

/** Account ids by card id. */
function read(space: Space): Record<string, string[]> {
  try {
    return JSON.parse(readFileSync(fileOf(space), 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // never overwrite votes we couldn't read
    return {}
  }
}

/** The workspace's votes as `user` sees them; null on an account's own boards,
 *  where there's nobody to vote with. Only current members count. */
export function votesFor(space: Space, user: User): Votes | null {
  const { workspace } = space
  if (!workspace) return null
  const members = store.users.filter((u) => workspace.members.includes(u.id))
  const cards: Votes['cards'] = {}
  for (const [cardId, ids] of Object.entries(read(space))) {
    const voters = members.filter((u) => ids.includes(u.id)).map((u) => u.username)
    if (voters.length) cards[cardId] = { voters, mine: ids.includes(user.id) }
  }
  return { canVote: canEdit(space, user.id), cards }
}

/** Adds or takes back the account's one vote on a card; false when the request makes no sense. */
export function setVote(space: Space, user: User, cardId: unknown, vote: unknown): boolean {
  if (!space.workspace || typeof cardId !== 'string' || !CARD_ID.test(cardId) || typeof vote !== 'boolean') return false
  // shortcut: a deleted card's votes stay (undo brings the card back with them); prune them if the file grows.
  const saved = read(space)
  const ids = (saved[cardId] ?? []).filter((id) => id !== user.id)
  if (vote) ids.push(user.id)
  if (ids.length) saved[cardId] = ids
  else delete saved[cardId]
  const file = fileOf(space)
  mkdirSync(space.dir, { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  return true
}
