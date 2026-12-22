import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const POLL = 'poll'
type Call = { channel: string; arg?: { ranking: string[] }; answer: (value: unknown) => void; fail: (err: Error) => void }
let calls: Call[]
let events: EventTarget
let store: typeof import('./vote-store')
const votes = (...ballots: [by: string, ...ranking: string[]][]) => ({
  me: 'ann', canVote: true, voters: ['ann', 'bob'], checklists: { [POLL]: ballots.map(([by, ...ranking]) => ({ by, ranking })) }
})
const shown = () => store.current()!.checklists[POLL]!.map((b) => `${b.by}:${b.ranking.join('')}`)
const settle = () => new Promise((done) => setTimeout(done))
const next = (channel: string) => calls.splice(calls.findIndex((c) => c.channel === channel), 1)[0]!

beforeEach(async () => {
  calls = []
  events = new EventTarget()
  vi.resetModules()
  vi.doMock('./bridge', () => ({
    events,
    call: (channel: string, arg: Call['arg']) => new Promise((answer, fail) => calls.push({ channel, arg, answer, fail }))
  }))
  vi.stubGlobal('alert', vi.fn())
  store = await import('./vote-store')
  events.dispatchEvent(new Event('open'))
  next('votes:get').answer(votes(['bob', 'B']))
  await settle()
})
afterEach(() => vi.unstubAllGlobals())

it('shows every click at once, and sends the first and then only the newest', async () => {
  for (const ranking of [['A'], ['A', 'B'], ['A', 'B', 'C']]) void store.save(POLL, ranking)
  expect(shown()).toEqual(['bob:B', 'ann:ABC'])
  expect(calls.map((c) => c.arg?.ranking)).toEqual([['A']])
  next('votes:set').answer(null)
  await settle()
  expect(calls.map((c) => c.arg?.ranking)).toEqual([['A', 'B', 'C']])
  expect(shown()).toEqual(['bob:B', 'ann:ABC'])
})

it('goes back to the saved votes when a save fails, with one message', async () => {
  void store.save(POLL, ['A'])
  void store.save(POLL, ['A', 'B'])
  next('votes:set').fail(new Error('offline'))
  await settle()
  expect(alert).toHaveBeenCalledOnce()
  expect(shown()).toEqual(['bob:B'])
  expect(calls.map((c) => c.channel)).toEqual(['votes:get'])
})

it('never shows an older answer over a newer one, or over a ballot saved since', async () => {
  events.dispatchEvent(new Event('votes:changed'))
  events.dispatchEvent(new Event('votes:changed'))
  const [older, newer] = [next('votes:get'), next('votes:get')]
  newer.answer(votes(['bob', 'C']))
  await settle()
  older.answer(votes(['bob', 'B']))
  await settle()
  expect(shown()).toEqual(['bob:C'])

  events.dispatchEvent(new Event('votes:changed'))
  const before = next('votes:get')
  void store.save(POLL, ['A'])
  next('votes:set').answer(null)
  await settle()
  before.answer(votes(['bob', 'C']))
  await settle()
  expect(shown()).toEqual(['bob:C', 'ann:A'])
})
