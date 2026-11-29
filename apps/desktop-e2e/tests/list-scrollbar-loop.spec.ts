import { expect, test } from '@playwright/test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchKanbini, type E2EHandle } from './_launch.js'
import { mutate, waitForDiscovery } from './_channel.js'

// A list whose cards only just overflow its column used to never stop
// moving (Zone 2 IFIT, reported with a GIF): hovering a card wrapped its
// title one more line, the list started to scroll, the scrollbar took
// width from every card, every title re-wrapped, the height tween moved
// the content back under the edge, the scrollbar went away, and round it
// went. Pinned here: a card's width doesn't depend on its list scrolling,
// and that list stays still under a resting pointer.

const TITLES = [
  'increase buy range for ascension hall boards (both zones)',
  'lower tp cooldown (both zones)',
  'skill tree node levels that cost gems should cost more gems (valid across both zones, present the new numbers to me to choose from)',
  'craving timers should be even lower or the upgrade that lowers its timer needs to be better and cheaper',
  'the first gate should give the player echoes, otherwise they have no idea why they just fed and completed the first 500m, then the helper msg should guide the player to upgrade something from strata',
  'still kinda late/delayed helper msgs',
  'zone 2 feels much better, but maybe we could improve it somehow? brainstorm'
]

let handle: E2EHandle
test.afterEach(async () => handle?.cleanup())

async function setup(height: number) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kanbini-e2e-gutter-'))
  handle = await launchKanbini({ userDataDir })
  const { page } = handle
  await page.setViewportSize({ width: 1100, height })
  const d = await waitForDiscovery(userDataDir)
  const boardId = await mutate(d, { type: 'board.create', name: 'Gutter' })
  const listId = await mutate(d, { type: 'list.create', boardId, name: 'Zone 2 IFIT' })
  return { page, d, listId }
}

test('a card keeps its width when its list starts to scroll', async () => {
  const { page, d, listId } = await setup(700)
  const first = await mutate(d, { type: 'card.create', listId, title: TITLES[0] })
  await page.getByText('Gutter', { exact: true }).click()
  const card = page.locator(`[data-card-id="${first}"]`)
  const body = page.locator(`[data-list-body="${listId}"]`)
  await expect(card).toBeVisible()
  const before = (await card.boundingBox())!.width
  for (const title of [...TITLES.slice(1), ...TITLES.slice(1)]) {
    await mutate(d, { type: 'card.create', listId, title })
  }
  await expect
    .poll(() => body.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true)
  expect((await card.boundingBox())!.width).toBe(before)
})

test('a list that just overflows stays still under a resting pointer', async () => {
  test.setTimeout(120_000)
  // 985 px puts this list in the band where it fits without a scrollbar
  // but not with one (measured on the dev machine; the width test above
  // is the portable half).
  const { page, d, listId } = await setup(985)
  for (const title of TITLES) await mutate(d, { type: 'card.create', listId, title })
  await page.getByText('Gutter', { exact: true }).click()
  const body = page.locator(`[data-list-body="${listId}"]`)
  await expect(body.locator('[data-card-id]')).toHaveCount(TITLES.length)
  const box = (await body.boundingBox())!
  for (const y of [8, 112, 120, 160, 312, 444, 728]) {
    if (y > box.height - 4) continue
    await page.mouse.move(box.x + box.width / 2, box.y + y)
    // Let the hover's own one-time grow (200 ms tween) finish.
    await page.waitForTimeout(450)
    const heights = await body.evaluate(async (el) => {
      const seen = new Set<number>()
      const t0 = performance.now()
      while (performance.now() - t0 < 500) {
        seen.add(el.scrollHeight)
        await new Promise((r) => requestAnimationFrame(r))
      }
      return [...seen]
    })
    expect(heights, `content kept moving with the pointer at y=${y}`).toHaveLength(1)
  }
})
