// How votes on a checklist's items add up. Pure and import-free: the page
// (checklist-votes.tsx) and the gateway (votes.ts, for an AI) both count with it.

/** One person's vote: item ids, best first. One id is a plain vote, more are a ranking. */
export type Ballot = { by: string; ranking: string[] }
export type Standing = { place: number; points: number }

/** Counts the ballots over the items the checklist has now. A ballot gives an
 *  item a point for every item it puts below it; items it leaves out are below
 *  all the ones it ranks. Equal points share a place. */
export function tally(items: string[], ballots: Ballot[]): { ballots: Ballot[]; standings: Map<string, Standing> } {
  // Without the items deleted since, and the votes for nothing else.
  const counted = ballots
    .map(({ by, ranking }) => ({ by, ranking: ranking.filter((id) => items.includes(id)) }))
    .filter((b) => b.ranking.length > 0)
  // Only items somebody ranked count, or adding one nobody wants could change who leads.
  const best = Math.max(1, new Set(counted.flatMap((b) => b.ranking)).size - 1)
  const points = items.map((id) =>
    counted.reduce((sum, { ranking }) => sum + (ranking.includes(id) ? best - ranking.indexOf(id) : 0), 0)
  )
  return {
    ballots: counted,
    standings: new Map(items.map((id, i) => [id, { place: 1 + points.filter((p) => p > points[i]!).length, points: points[i]! }]))
  }
}
