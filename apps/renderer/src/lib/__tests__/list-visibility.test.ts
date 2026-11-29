import { describe, expect, it } from 'vitest'
import {
  effectiveCardLimit,
  isCardHidden,
  limitCardCount,
  limitsById,
  listFooterState,
  listsWithNewLimit,
  resolveTruncatedDrop,
  visibleCards,
  VISIBLE_LIMIT_OPTIONS,
  arrivalLandsBefore,
  repinList,
  withoutIds
} from '../list-visibility'

// "Show first N" rules. The limit only decides what's mounted; these pin
// that a hidden card is never unreachable and that a drop never makes
// some other card vanish from view.

const cards = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}` }))
const ids = (xs: Array<{ id: string }>) => xs.map((c) => c.id)
const NONE: ReadonlySet<string> = new Set()

describe('visibleCards', () => {
  it('shows everything with no limit, when revealed, or when under the limit', () => {
    expect(visibleCards(cards(5), null, false, NONE)).toEqual({
      shown: cards(5),
      hiddenCount: 0
    })
    expect(visibleCards(cards(30), 10, true, NONE).hiddenCount).toBe(0)
    expect(visibleCards(cards(10), 10, false, NONE).hiddenCount).toBe(0)
  })

  it('shows the first N and counts the rest', () => {
    const v = visibleCards(cards(30), 10, false, NONE)
    expect(ids(v.shown)).toEqual(ids(cards(10)))
    expect(v.hiddenCount).toBe(20)
  })

  it('a moved-in card stays visible and takes one of the N places (board card #14)', () => {
    // c15 was just moved in: it shows, and the list still shows 10 - the
    // 10th card folds into "Show N more" instead of the list growing.
    const v = visibleCards(cards(30), 10, false, new Set(['c15']))
    expect(ids(v.shown)).toEqual([...ids(cards(9)), 'c15'])
    expect(v.hiddenCount).toBe(20)
  })

  it('a moved-in card inside the first N needs no extra room', () => {
    const v = visibleCards(cards(30), 10, false, new Set(['c3']))
    expect(ids(v.shown)).toEqual(ids(cards(10)))
    expect(v.hiddenCount).toBe(20)
  })

  it('shows the card being dragged in on top of the N while it is in the air', () => {
    const v = visibleCards(cards(30), 10, false, NONE, 'c20')
    expect(ids(v.shown)).toContain('c20')
    expect(v.shown).toHaveLength(11)
  })
})

describe('isCardHidden', () => {
  it('is true only for a card past the limit that nothing pins', () => {
    expect(isCardHidden(cards(30), 'c11', 10, false, NONE)).toBe(true)
    expect(isCardHidden(cards(30), 'c10', 10, false, NONE)).toBe(false)
    expect(isCardHidden(cards(30), 'c11', 10, true, NONE)).toBe(false)
    expect(isCardHidden(cards(30), 'c11', 10, false, new Set(['c11']))).toBe(false)
    expect(isCardHidden(cards(30), 'c11', null, false, NONE)).toBe(false)
  })

  it('is false for a card that is not in the list at all', () => {
    expect(isCardHidden(cards(30), 'nope', 10, false, NONE)).toBe(false)
  })
})

describe('resolveTruncatedDrop', () => {
  const shownOf = (listId: string) =>
    listId === 'long' ? ['c1', 'c2', 'c3'] : null

  it('aims a drop on a truncated list just below its last visible card', () => {
    expect(resolveTruncatedDrop('list:long', 'before', 'x', shownOf)).toEqual({
      overId: 'c3',
      position: 'after'
    })
  })

  it('skips the dragged card itself when it is the last one shown', () => {
    expect(resolveTruncatedDrop('list:long', 'after', 'c3', shownOf)).toEqual({
      overId: 'c2',
      position: 'after'
    })
  })

  it('passes a card target, or a list that hides nothing, through', () => {
    expect(resolveTruncatedDrop('c2', 'before', 'x', shownOf)).toEqual({
      overId: 'c2',
      position: 'before'
    })
    expect(resolveTruncatedDrop('list:short', 'after', 'x', shownOf)).toEqual({
      overId: 'list:short',
      position: 'after'
    })
  })
})

describe('VISIBLE_LIMIT_OPTIONS', () => {
  it('offers automatic, 10, 20, 50, and always-all', () => {
    expect(VISIBLE_LIMIT_OPTIONS).toEqual([null, 10, 20, 50, 0])
  })
})

describe('effectiveCardLimit', () => {
  it('shortens a list of more than 30 cards to 20 when it has no limit of its own', () => {
    expect(effectiveCardLimit(null, 30, true)).toBeNull()
    expect(effectiveCardLimit(null, 31, true)).toBe(20)
    expect(effectiveCardLimit(null, 252, true)).toBe(20)
  })

  it("leaves long lists alone when the setting is off", () => {
    expect(effectiveCardLimit(null, 252, false)).toBeNull()
  })

  it("a list's own choice always wins", () => {
    expect(effectiveCardLimit(10, 5, true)).toBe(10)
    expect(effectiveCardLimit(50, 252, true)).toBe(50)
    expect(effectiveCardLimit(10, 252, false)).toBe(10)
    // "All" (0) keeps even a long list fully open.
    expect(effectiveCardLimit(0, 252, true)).toBeNull()
  })
})

describe('limitCardCount', () => {
  const list = cards(5)
  it('is the plain count with no drag in flight', () => {
    expect(limitCardCount(list, 'L', null, null)).toBe(5)
  })

  it('counts each list as it was at pickup while a card crosses lists', () => {
    // The card has left the source (live reorder) - still counted there.
    expect(limitCardCount(list, 'src', 'gone', 'src')).toBe(6)
    // It sits in the destination already - not counted there yet.
    expect(limitCardCount(list, 'dest', 'c3', 'src')).toBe(4)
    // A drag within one list changes nothing.
    expect(limitCardCount(list, 'src', 'c3', 'src')).toBe(5)
    // Lists the drag never touched.
    expect(limitCardCount(list, 'other', 'x', 'src')).toBe(5)
  })

  it('so a list on the threshold neither folds nor unfolds mid-drag', () => {
    const thirty = cards(30)
    const thirtyOne = [...thirty, { id: 'dragged' }]
    // Destination at 30 receiving the dragged card stays unshortened...
    expect(effectiveCardLimit(null, limitCardCount(thirtyOne, 'dest', 'dragged', 'src'), true)).toBeNull()
    // ...and a source at 31 losing it stays shortened.
    expect(effectiveCardLimit(null, limitCardCount(thirty, 'src', 'dragged', 'src'), true)).toBe(20)
  })
})

describe('listFooterState', () => {
  it('offers Show N more while cards are hidden', () => {
    expect(listFooterState(cards(30), 10, false, NONE)).toEqual({ kind: 'more', count: 20 })
  })

  it('offers Show fewer on a revealed list that would hide something', () => {
    expect(listFooterState(cards(30), 10, true, NONE)).toEqual({ kind: 'fewer' })
  })

  it('a moved-in card past the N hides another, so the footer offers it', () => {
    // Limit 10, 11 cards, the 11th moved in: it takes a place, c10 folds.
    expect(listFooterState(cards(11), 10, false, new Set(['c11']))).toEqual({
      kind: 'more',
      count: 1
    })
    expect(listFooterState(cards(11), 10, true, new Set(['c11']))).toEqual({ kind: 'fewer' })
  })

  it('offers nothing without a limit or under it', () => {
    expect(listFooterState(cards(30), null, false, NONE)).toBeNull()
    expect(listFooterState(cards(5), 10, true, NONE)).toBeNull()
  })
})

describe('a card dragged within its own list', () => {
  it('keeps its slot, so picking it up reveals nothing (activeId only for incoming cards)', () => {
    // Board passes activeId ONLY to lists the card is entering. Within its
    // own list the call is the plain one - the same 10 cards as at rest.
    const atRest = visibleCards(cards(30), 10, false, NONE)
    expect(ids(atRest.shown)).toEqual(ids(cards(10)))
    // Had the card been treated as pinned here, c11 would have popped in.
    const wrongly = visibleCards(cards(30), 10, false, NONE, 'c1')
    expect(ids(wrongly.shown)).toContain('c11')
  })
})

describe('a new limit starts the list fresh (board card #1)', () => {
  const lists = (a: number | null, b: number | null) => [
    { id: 'a', visibleCardLimit: a },
    { id: 'b', visibleCardLimit: b }
  ]

  it('names only the lists whose own limit changed', () => {
    const prev = limitsById(lists(10, null))
    expect(listsWithNewLimit(prev, lists(10, null))).toEqual([])
    expect(listsWithNewLimit(prev, lists(20, null))).toEqual(['a'])
    expect(listsWithNewLimit(prev, lists(10, 0))).toEqual(['b'])
    expect(listsWithNewLimit(prev, lists(null, 20))).toEqual(['a', 'b'])
  })

  it('a list added since the last render is not a change', () => {
    const prev = limitsById([{ id: 'a', visibleCardLimit: 10 }])
    expect(listsWithNewLimit(prev, lists(10, 20))).toEqual([])
  })

  it('withoutIds drops ids and keeps the Set when none were in it', () => {
    const s: ReadonlySet<string> = new Set(['a', 'b'])
    expect([...withoutIds(s, ['a', 'z'])]).toEqual(['b'])
    expect(withoutIds(s, ['z'])).toBe(s)
    expect(withoutIds(s, [])).toBe(s)
  })

  it('a revealed list folds again once its reveal is dropped', () => {
    // The bug: Board kept the reveal, so the new limit showed every card.
    expect(visibleCards(cards(30), 20, true, NONE).hiddenCount).toBe(0)
    const revealed = withoutIds(new Set(['a']), listsWithNewLimit(
      limitsById(lists(10, null)),
      lists(20, null)
    ))
    expect(visibleCards(cards(30), 20, revealed.has('a'), NONE).hiddenCount).toBe(10)
  })
})

describe('repinList: only the latest move into a list stays pinned (board card #14)', () => {
  it('replaces the pins already in that list, keeps pins elsewhere', () => {
    const pins = new Set(['a1', 'a2', 'b1'])
    const next = repinList(pins, ['a1', 'a2', 'a3', 'x'], ['x'])
    expect([...next].sort()).toEqual(['b1', 'x'])
  })

  it('keeps the Set when nothing changes', () => {
    const pins: ReadonlySet<string> = new Set(['x', 'b1'])
    expect(repinList(pins, ['a1', 'x'], ['x'])).toBe(pins)
  })

  it('so moving cards in one by one never grows the list past N', () => {
    let pins: ReadonlySet<string> = new Set()
    const list = cards(30).map((c) => c.id)
    for (const moved of ['m1', 'm2', 'm3']) {
      list.push(moved)
      pins = repinList(pins, list, [moved])
    }
    const v = visibleCards(list.map((id) => ({ id })), 10, false, pins)
    expect(v.shown).toHaveLength(10)
    expect(ids(v.shown)).toContain('m3')
  })
})

describe('arrivalLandsBefore (board card #14)', () => {
  it('moves an arrival from just below the cut to the last place on screen', () => {
    // c1..c10 visible, the arrival landed 11th: put it in front of c10,
    // which folds away below it instead of above it.
    const list = [...ids(cards(10)), 'new', ...ids(cards(20)).slice(10)]
    expect(arrivalLandsBefore(list.map((id) => ({ id })), 'new', 10)).toBe('c10')
  })

  it('leaves an arrival inside the first N, or far below, where it is', () => {
    const inside = ['c1', 'new', ...ids(cards(20)).slice(1)].map((id) => ({ id }))
    expect(arrivalLandsBefore(inside, 'new', 10)).toBeNull()
    const end = [...ids(cards(20)), 'new'].map((id) => ({ id }))
    expect(arrivalLandsBefore(end, 'new', 10)).toBeNull()
  })

  it('does nothing without a limit or when the list fits', () => {
    const list = [...ids(cards(10)), 'new'].map((id) => ({ id }))
    expect(arrivalLandsBefore(list, 'new', null)).toBeNull()
    expect(arrivalLandsBefore(list, 'new', 20)).toBeNull()
  })
})
