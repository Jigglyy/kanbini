import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const POLL = 'poll'
type Call = { channel: string; arg?: { stars: Record<string, number> }; answer: (value: unknown) => void; fail: (err: Error) => void }
let calls: Call[]
let events: EventTarget
let store: typeof import('./vote-store')
const votes = (...ballots: [by: string, stars: Record<string, number>][]) => ({
  me: 'ann', canVote: true, voters: ['ann', 'bob'], checklists: { [POLL]: ballots.map(([by, stars]) => ({ by, stars })) }
})
const shown = () => store.current()!.checklists[POLL]!.map((b) => `${b.by}:${Object.entries(b.stars).join()}`)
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
  next('votes:get').answer(votes(['bob', { B: 5 }]))
  await settle()
})
afterEach(() => vi.unstubAllGlobals())

it('shows every click at once, and sends the first and then only the newest', async () => {
  for (const stars of [{ A: 1 }, { A: 2 }, { A: 3 }]) void store.save(POLL, stars)
  expect(shown()).toEqual(['bob:B,5', 'ann:A,3'])
  expect(calls.map((c) => c.arg?.stars)).toEqual([{ A: 1 }])
  next('votes:set').answer(null)
  await settle()
  expect(calls.map((c) => c.arg?.stars)).toEqual([{ A: 3 }])
  expect(shown()).toEqual(['bob:B,5', 'ann:A,3'])
})

it('goes back to the saved votes when a save fails, with one message', async () => {
  void store.save(POLL, { A: 1 })
  void store.save(POLL, { A: 2 })
  next('votes:set').fail(new Error('offline'))
  await settle()
  expect(alert).toHaveBeenCalledOnce()
  expect(shown()).toEqual(['bob:B,5'])
  expect(calls.map((c) => c.channel)).toEqual(['votes:get'])
})

it('never shows an older answer over a newer one, or over a ballot saved since', async () => {
  events.dispatchEvent(new Event('votes:changed'))
  events.dispatchEvent(new Event('votes:changed'))
  const [older, newer] = [next('votes:get'), next('votes:get')]
  newer.answer(votes(['bob', { C: 5 }]))
  await settle()
  older.answer(votes(['bob', { B: 5 }]))
  await settle()
  expect(shown()).toEqual(['bob:C,5'])

  events.dispatchEvent(new Event('votes:changed'))
  const before = next('votes:get')
  void store.save(POLL, { A: 1 })
  next('votes:set').answer(null)
  await settle()
  before.answer(votes(['bob', { C: 5 }]))
  await settle()
  expect(shown()).toEqual(['bob:C,5', 'ann:A,1'])
})
