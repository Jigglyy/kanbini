import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Space, User } from './accounts'
import { average, onItems } from './stars'

// accounts.ts reads <KANBINI_DATA>/accounts.json when it loads (see accounts.test.ts).
const dataDir = mkdtempSync(join(tmpdir(), 'kanbini-votes-'))
let a: typeof import('./accounts')
let v: typeof import('./votes')
let ann: User, bob: User, vera: User, team: Space
const id = (n: number) => `019b4a5e-7c11-7a3e-9d52-0f6c1e2b3a4${n}`
const POLL = id(0)
const [A, B, C, D] = [id(1), id(2), id(3), id(4)] as [string, string, string, string]

beforeAll(async () => {
  process.env['KANBINI_DATA'] = dataDir
  a = await import('./accounts')
  v = await import('./votes')
  const user = (name: string) => ({ id: name, username: name, salt: '', hash: '', totpSecret: null, admin: false, created: 0 })
  ;[ann, bob, vera] = [user('ann'), user('bob'), user('vera')] as [User, User, User]
  a.store.users.push(ann, bob, vera)
  const workspace = a.createWorkspace(ann, 'Team')
  if (typeof workspace === 'string') throw new Error(workspace)
  workspace.members.push(bob.id, vera.id)
  workspace.roles = { vera: 'viewer' }
  team = a.spaceFor(ann, workspace.id)!
})
afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

describe('stars', () => {
  const ballots = [{ by: 'ann', stars: { [A]: 5, [C]: 2 } }, { by: 'bob', stars: { [A]: 4 } }, { by: 'cleo', stars: { [A]: 4 } }]

  it('averages over the people who rated an item, not over everyone', () => {
    expect([A, B, C].map((item) => average(item, ballots))).toEqual([4.33, 0, 2])
  })

  it('leaves out items deleted since, and people with nothing left', () => {
    expect(onItems([B, C], ballots)).toEqual([{ by: 'ann', stars: { [C]: 2 } }])
  })
})

describe('votes', () => {
  it('keeps one ballot per member, and shows everyone who made it', () => {
    expect(v.votesFor(team, ann)).toEqual({ me: 'ann', canVote: true, voters: ['ann', 'bob'], checklists: {} })
    expect(v.setVote(team, ann, POLL, { [A]: 1 })).toBe(true)
    expect(v.setVote(team, ann, POLL, { [A]: 2, [B]: 5 })).toBe(true)
    expect(v.setVote(team, bob, POLL, { [B]: 4 })).toBe(true)
    const checklists = { [POLL]: [{ by: 'ann', stars: { [A]: 2, [B]: 5 } }, { by: 'bob', stars: { [B]: 4 } }] }
    expect(v.votesFor(team, ann)!.checklists).toEqual(checklists)
    expect(v.votesFor(team, vera)).toEqual({ me: 'vera', canVote: false, voters: ['ann', 'bob'], checklists })
  })

  it('gives an AI the votes on each item', () => {
    const card = (items: object[], extra = {}) => ({
      id: 'card', labels: [null], checklists: [{ id: POLL, name: 'Logo', items, ...extra }, { id: 'other', items: [{ id: A, text: 'x' }] }]
    })
    const plain = card([{ id: A, text: 'round' }, { id: B, text: 'square' }, { id: C, text: 'text' }])
    const answer = JSON.stringify(plain)
    const all = { ...v.votesFor(team, ann)!, voters: ['ann', 'bob', 'cleo'] }
    expect(JSON.parse(v.addVotes(answer, all))).toEqual(
      card(
        [{ id: A, text: 'round', stars: 2, votes: { ann: 2 } }, { id: B, text: 'square', stars: 4.5, votes: { ann: 5, bob: 4 } }, { id: C, text: 'text' }],
        { notVoted: ['cleo'] }
      )
    )
    const gone = { voters: ['bob'], checklists: { [POLL]: [{ by: 'bob', stars: { [D]: 5 } }] } }
    expect(JSON.parse(v.addVotes(answer, gone)), 'nothing when every rated item is gone').toEqual(plain)
    expect(v.addVotes('not JSON', { voters: ['ann'], checklists: {} }), 'untouched without votes').toBe('not JSON')
  })

  it('takes a ballot back, and stops counting someone who can’t vote anymore', () => {
    v.setVote(team, ann, POLL, {})
    expect(v.votesFor(team, ann)!.checklists[POLL]).toEqual([{ by: 'bob', stars: { [B]: 4 } }])
    const { roles } = team.workspace!
    team.workspace!.roles = { ...roles, bob: 'viewer' }
    expect(v.votesFor(team, ann), 'a viewer now').toMatchObject({ voters: ['ann'], checklists: {} })
    expect(v.setVote(team, bob, POLL, { [A]: 1 })).toBe(false)
    team.workspace!.roles = roles
    expect(v.votesFor(team, ann)!.checklists[POLL]).toHaveLength(1)
    a.removeMember(team.workspace!, bob.id)
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
    expect(v.setVote(team, bob, POLL, { [A]: 1 })).toBe(false)
  })

  it('has none on an account’s own boards', () => {
    const own = a.spaceFor(ann, ann.id)!
    expect(v.votesFor(own, ann)).toBeNull()
    expect(v.setVote(own, ann, POLL, { [A]: 1 })).toBe(false)
  })

  it('refuses anything but a checklist id and 1 to 5 stars by item id', () => {
    for (const bad of ['__proto__', '', undefined, [POLL], `${POLL}\n`]) expect(v.setVote(team, ann, bad, { [A]: 1 })).toBe(false)
    for (const bad of [{ [A]: 0 }, { [A]: 6 }, { [A]: 2.5 }, { [A]: '5' }, { A: 5 }, [A], A, null, undefined]) {
      expect(v.setVote(team, ann, POLL, bad)).toBe(false)
    }
  })

  it('ignores the votes on whole cards that 0.22.0 saved, and keeps them', () => {
    const file = join(team.dir, 'votes.json')
    writeFileSync(file, JSON.stringify({ [id(9)]: ['ann'] }))
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
    v.setVote(team, ann, POLL, { [A]: 3 })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [id(9)]: ['ann'], [POLL]: { ann: { [A]: 3 } } })
  })

  it('shows a ranking that 0.23 saved as stars', () => {
    const ranking = [A, B, C, D, id(5), id(6)]
    writeFileSync(join(team.dir, 'votes.json'), JSON.stringify({ [POLL]: { ann: ranking } }))
    expect(v.votesFor(team, ann)!.checklists[POLL]).toEqual([{ by: 'ann', stars: Object.fromEntries(ranking.map((item, i) => [item, [5, 4, 3, 2, 1, 1][i]])) }])
  })

  it('stops at 1 MB, but still lets people take votes back', () => {
    const file = join(team.dir, 'votes.json')
    writeFileSync(file, JSON.stringify({ [id(9)]: ['x'.repeat(1024 * 1024)], [POLL]: { ann: { [A]: 5 } } }))
    expect(v.setVote(team, ann, POLL, { [A]: 5, [B]: 1 })).toBe(false)
    expect(v.votesFor(team, ann)!.checklists[POLL]).toEqual([{ by: 'ann', stars: { [A]: 5 } }])
    expect(v.setVote(team, ann, POLL, {})).toBe(true)
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
  })

  it('never overwrites a votes file it can’t read', () => {
    writeFileSync(join(team.dir, 'votes.json'), '{broken')
    expect(() => v.setVote(team, ann, POLL, { [A]: 1 })).toThrow()
  })
})
