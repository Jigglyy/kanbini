import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Space, User } from './accounts'

// accounts.ts reads <KANBINI_DATA>/accounts.json when it loads (see accounts.test.ts).
const dataDir = mkdtempSync(join(tmpdir(), 'kanbini-votes-'))
let a: typeof import('./accounts')
let v: typeof import('./votes')
let ann: User, bob: User, vera: User, team: Space
const CARD = '019b4a5e-7c11-7a3e-9d52-0f6c1e2b3a4d'

beforeAll(async () => {
  process.env['KANBINI_DATA'] = dataDir
  a = await import('./accounts')
  v = await import('./votes')
  const user = (id: string) => ({ id, username: id, salt: '', hash: '', totpSecret: null, admin: false, created: 0 })
  ;[ann, bob, vera] = [user('ann'), user('bob'), user('vera')] as [User, User, User]
  a.store.users.push(ann, bob, vera)
  const workspace = a.createWorkspace(ann, 'Team')
  if (typeof workspace === 'string') throw new Error(workspace)
  workspace.members.push(bob.id, vera.id)
  workspace.roles = { vera: 'viewer' }
  team = a.spaceFor(ann, workspace.id)!
})
afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

describe('votes', () => {
  it('counts each member once and shows each their own vote', () => {
    expect(v.votesFor(team, ann)).toEqual({ canVote: true, cards: {} })
    for (const user of [ann, ann, bob]) expect(v.setVote(team, user, CARD, true)).toBe(true)
    expect(v.votesFor(team, ann)!.cards[CARD]).toEqual({ voters: ['ann', 'bob'], mine: true })
    expect(v.votesFor(team, vera)).toEqual({ canVote: false, cards: { [CARD]: { voters: ['ann', 'bob'], mine: false } } })
  })

  it('takes a vote back, and drops a card nobody votes for', () => {
    v.setVote(team, ann, CARD, false)
    expect(v.votesFor(team, ann)!.cards[CARD]).toEqual({ voters: ['bob'], mine: false })
    v.setVote(team, bob, CARD, false)
    expect(v.votesFor(team, ann)!.cards).toEqual({})
  })

  it('stops counting someone who left the workspace', () => {
    v.setVote(team, bob, CARD, true)
    a.removeMember(team.workspace!, bob.id)
    expect(v.votesFor(team, ann)!.cards).toEqual({})
  })

  it('has none on an account’s own boards', () => {
    const own = a.spaceFor(ann, ann.id)!
    expect(v.votesFor(own, ann)).toBeNull()
    expect(v.setVote(own, ann, CARD, true)).toBe(false)
  })

  it('refuses anything but a card id and a yes or no', () => {
    for (const id of ['__proto__', '', undefined, [CARD], `${CARD}\n`]) expect(v.setVote(team, ann, id, true)).toBe(false)
    expect(v.setVote(team, ann, CARD, 'yes')).toBe(false)
  })

  it('never overwrites a votes file it can’t read', () => {
    writeFileSync(join(team.dir, 'votes.json'), '{broken')
    expect(() => v.setVote(team, ann, CARD, true)).toThrow()
  })
})
