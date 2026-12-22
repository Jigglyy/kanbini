import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Space, User } from './accounts'
import { tally } from './ranking'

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

describe('tally', () => {
  const count = (items: string[], ...rankings: string[][]) =>
    [...tally(items, rankings.map((ranking, i) => ({ by: `u${i}`, ranking }))).standings.values()].map((s) => `${s.place}:${s.points}`)

  it('gives an item a point for every item a voter put it above', () => {
    expect(count([A, B, C, D], [B, C, A, D])).toEqual(['3:1', '1:3', '2:2', '4:0'])
  })

  it('counts plain votes: the item most people picked wins, equal ones share a place', () => {
    expect(count([A, B, C], [A], [B], [A])).toEqual(['1:2', '2:1', '3:0'])
    expect(count([A, B, C], [A], [B])).toEqual(['1:1', '1:1', '3:0'])
    expect(count([A, B, C], [A])).toEqual(['1:1', '2:0', '2:0'])
  })

  it('doesn’t change who leads when an option nobody picked is added', () => {
    const cast = [[A], [B, A], [B, A], [C, A]]
    expect(count([A, B, C, D], ...cast).slice(0, 3)).toEqual(count([A, B, C], ...cast))
  })

  it('leaves out items deleted since, and ballots with nothing left', () => {
    expect(tally([A, B], [{ by: 'ann', ranking: [C, B, A] }, { by: 'bob', ranking: [C] }])).toEqual({
      ballots: [{ by: 'ann', ranking: [B, A] }],
      standings: new Map([[A, { place: 2, points: 0 }], [B, { place: 1, points: 1 }]])
    })
  })
})

describe('votes', () => {
  it('keeps one ballot per member, and shows everyone who made it', () => {
    expect(v.votesFor(team, ann)).toEqual({ me: 'ann', canVote: true, voters: ['ann', 'bob'], checklists: {} })
    expect(v.setVote(team, ann, POLL, [A])).toBe(true)
    expect(v.setVote(team, ann, POLL, [B, C, A, D])).toBe(true)
    expect(v.setVote(team, bob, POLL, [B])).toBe(true)
    const checklists = { [POLL]: [{ by: 'ann', ranking: [B, C, A, D] }, { by: 'bob', ranking: [B] }] }
    expect(v.votesFor(team, ann)!.checklists).toEqual(checklists)
    expect(v.votesFor(team, vera)).toEqual({ me: 'vera', canVote: false, voters: ['ann', 'bob'], checklists })
  })

  it('gives an AI the votes on the checklist, by item text', () => {
    const card = (items: object[], extra = {}) => ({
      id: 'card', labels: [null], checklists: [{ id: POLL, name: 'Logo', items, ...extra }, { id: 'other', items: [{ id: A, text: 'x' }] }]
    })
    const plain = card([{ id: A, text: 'round' }, { id: B, text: 'square' }])
    const answer = JSON.stringify(plain)
    const all = { ...v.votesFor(team, ann)!, voters: ['ann', 'bob', 'cleo'] }
    expect(JSON.parse(v.addVotes(answer, all))).toEqual(
      card([{ id: A, text: 'round', place: 2, points: 0 }, { id: B, text: 'square', place: 1, points: 2 }], {
        votes: [{ by: 'ann', ranking: ['square', 'round'] }, { by: 'bob', ranking: ['square'] }],
        notVoted: ['cleo']
      })
    )
    const gone = { voters: ['bob'], checklists: { [POLL]: [{ by: 'bob', ranking: [D] }] } }
    expect(JSON.parse(v.addVotes(answer, gone)), 'nothing when every picked item is gone').toEqual(plain)
    expect(v.addVotes('not JSON', { voters: ['ann'], checklists: {} }), 'untouched without votes').toBe('not JSON')
  })

  it('takes a ballot back, and stops counting someone who can’t vote anymore', () => {
    v.setVote(team, ann, POLL, [])
    expect(v.votesFor(team, ann)!.checklists[POLL]).toEqual([{ by: 'bob', ranking: [B] }])
    const { roles } = team.workspace!
    team.workspace!.roles = { ...roles, bob: 'viewer' }
    expect(v.votesFor(team, ann), 'a viewer now').toMatchObject({ voters: ['ann'], checklists: {} })
    expect(v.setVote(team, bob, POLL, [A])).toBe(false)
    team.workspace!.roles = roles
    expect(v.votesFor(team, ann)!.checklists[POLL]).toHaveLength(1)
    a.removeMember(team.workspace!, bob.id)
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
    expect(v.setVote(team, bob, POLL, [A])).toBe(false)
  })

  it('has none on an account’s own boards', () => {
    const own = a.spaceFor(ann, ann.id)!
    expect(v.votesFor(own, ann)).toBeNull()
    expect(v.setVote(own, ann, POLL, [A])).toBe(false)
  })

  it('refuses anything but a checklist id and different item ids', () => {
    for (const bad of ['__proto__', '', undefined, [POLL], `${POLL}\n`]) expect(v.setVote(team, ann, bad, [A])).toBe(false)
    for (const bad of [[A, A], ['A'], A, null, [null]]) expect(v.setVote(team, ann, POLL, bad)).toBe(false)
  })

  it('ignores the votes on whole cards that 0.22.0 saved, and keeps them', () => {
    const file = join(team.dir, 'votes.json')
    writeFileSync(file, JSON.stringify({ [id(9)]: ['ann'] }))
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
    v.setVote(team, ann, POLL, [A])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [id(9)]: ['ann'], [POLL]: { ann: [A] } })
  })

  it('stops at 1 MB, but still lets people take votes back', () => {
    const file = join(team.dir, 'votes.json')
    writeFileSync(file, JSON.stringify({ [id(9)]: ['x'.repeat(1024 * 1024)], [POLL]: { ann: [A] } }))
    expect(v.setVote(team, ann, POLL, [B, A])).toBe(false)
    expect(v.votesFor(team, ann)!.checklists[POLL]).toEqual([{ by: 'ann', ranking: [A] }])
    expect(v.setVote(team, ann, POLL, [])).toBe(true)
    expect(v.votesFor(team, ann)!.checklists).toEqual({})
  })

  it('never overwrites a votes file it can’t read', () => {
    writeFileSync(join(team.dir, 'votes.json'), '{broken')
    expect(() => v.setVote(team, ann, POLL, [A])).toThrow()
  })
})
