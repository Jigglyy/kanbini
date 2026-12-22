// How the stars on a checklist's items add up. Pure and import-free: the page
// (checklist-votes.tsx) and the gateway (votes.ts, for an AI) both count with it.

/** One person's vote: 1 to 5 stars by item id, for the items they rated. */
export type Ballot = { by: string; stars: Record<string, number> }

/** The ballots over the items a checklist has now: without the stars on items
 *  deleted since, and without the people who rated nothing else. */
export const onItems = (items: string[], ballots: Ballot[]): Ballot[] =>
  ballots
    .map(({ by, stars }) => ({ by, stars: Object.fromEntries(Object.entries(stars).filter(([id]) => items.includes(id))) }))
    .filter((b) => Object.keys(b.stars).length > 0)

/** An item's average over the people who rated it, to two decimals; 0 when nobody did. */
export function average(itemId: string, ballots: Ballot[]): number {
  const given = ballots.flatMap((b) => b.stars[itemId] ?? [])
  return given.length && Math.round((given.reduce((sum, n) => sum + n) / given.length) * 100) / 100
}
