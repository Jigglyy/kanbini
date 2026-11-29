import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import {
  CARD_VIEW_FIELDS,
  LIST_VIEW_FIELDS,
  copyButtonChanges,
  parseCopyButtons,
  type Mutation,
  type MutationResult,
  newId,
  orderKeyBetween,
  orderKeysBetween
} from '@kanbini/shared'
import type { Db } from './client'
// ADR-0036 restore - applyMutation's `restore` arm delegates to the
// snapshot replayer in undo.ts. Circular-ish module shape (undo →
// crud → undo) but only for types + the applyRestore function; runtime
// import is fine since undo.ts only depends on applyMutation INSIDE
// applyMutationRecorded.
import { applyRestore, type RestorePayload } from './undo'
import { addBlocker, cardTitle, removeBlocker } from './dependencies'
import { spawnNextOccurrence, unspawnNextOccurrence } from './repeat'
import { copyCard, labelsOnBoard } from './card-copy'
import { cardOrdering, parseListSortMode } from './data'
import {
  activity,
  attachment,
  board,
  card,
  cardLabel,
  checklist,
  checklistItem,
  comment,
  label,
  list,
  project
} from './schema'

// Data-access for the mutation union. Returns the affected board id so
// main can scope the change event / renderer refetch. Ordering stays
// server-authoritative: positions are minted here via fractional keys.

const now = (): number => Date.now()

/** Append one row to the activity log. No-op without a boardId, so the
 *  feed never holds dangling cross-board events. Safe to call inside a
 *  transaction (uses the passed `db`, which can be a tx). */
export function logActivity(
  db: Db,
  params: {
    boardId: string | null
    cardId: string | null
    type: string
    data?: Record<string, unknown> | null
  }
): void {
  if (!params.boardId) return
  db.insert(activity)
    .values({
      id: newId(),
      boardId: params.boardId,
      cardId: params.cardId,
      type: params.type,
      data: params.data ?? null
    })
    .run()
}

/** Coalesce window for a continuous description-editing session. The
 *  card-detail editor live-saves the description every ~500ms while you
 *  type (crash safety), so a single edit fires many card.update
 *  mutations. Logging one 'description' activity per save would spam the
 *  card's history with entries for an unfinished edit. */
const DESCRIPTION_ACTIVITY_COALESCE_MS = 5 * 60 * 1000

/** Log a description edit, coalescing a continuous writing session into
 *  ONE feed entry: if the card's most recent activity is already a
 *  description edit within the window, bump its timestamp instead of
 *  inserting a new row. A description edit after some OTHER activity (the
 *  most recent isn't a description), or after the window has lapsed,
 *  still logs a fresh entry. The lookup tiebreaks createdAt with the
 *  UUIDv7 id (monotonic in-process) so it's deterministic even when
 *  saves land in the same millisecond. */
function logDescriptionActivity(
  db: Db,
  boardId: string | null,
  cardId: string
): void {
  if (!boardId) return
  const last = db
    .select({
      id: activity.id,
      type: activity.type,
      createdAt: activity.createdAt
    })
    .from(activity)
    .where(eq(activity.cardId, cardId))
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(1)
    .get()
  const ts = now()
  if (
    last &&
    last.type === 'description' &&
    ts - last.createdAt < DESCRIPTION_ACTIVITY_COALESCE_MS
  ) {
    db.update(activity)
      .set({ createdAt: ts })
      .where(eq(activity.id, last.id))
      .run()
    return
  }
  logActivity(db, { boardId, cardId, type: 'description' })
}

/** Append position: a key after the last sibling (by position). */
/** Resolve the projectId for a hidden-projects `board.create` (M4-G):
 *  reuse the lone existing project; if none exist, create a "Default"
 *  one. Idempotent. The renderer never invents projectIds. */
export function ensureDefaultProjectId(db: Db): string {
  const existing = db.select({ id: project.id }).from(project).limit(1).get()
  if (existing) return existing.id
  const id = newId()
  db.insert(project).values({ id, name: 'Default' }).run()
  return id
}

function appendListKey(db: Db, boardId: string): string {
  const last = db
    .select({ p: list.position })
    .from(list)
    .where(eq(list.boardId, boardId))
    .orderBy(desc(list.position))
    .limit(1)
    .get()
  return orderKeyBetween(last?.p ?? null, null)
}

export function appendCardKey(db: Db, listId: string): string {
  const last = db
    .select({ p: card.position })
    .from(card)
    .where(eq(card.listId, listId))
    .orderBy(desc(card.position))
    .limit(1)
    .get()
  return orderKeyBetween(last?.p ?? null, null)
}

/** Position key for an item moved between the neighbours whose keys are
 *  `above` and `below` (null when not given or not in the container).
 *  `siblings` returns the container's other keys (the moved item left
 *  out); it only runs when a side is missing. The renderer always names
 *  both neighbours, but MCP / HTTP callers often name one or none, and
 *  orderKeyBetween with a missing side can mint a key an existing item
 *  already holds (no neighbours at all gave 'a0' every time). So the
 *  missing side is filled in from the current order: no neighbours = the
 *  end, only the item above = right after it, only the item below =
 *  right before it. Strict < / > also steps past items that already
 *  share a key, which containers moved into by the old code can hold.
 *  Shared by card / list / board / checklist-item moves. */
export function slotKey(
  siblings: () => string[],
  above: string | null,
  below: string | null
): string {
  if (above !== null && below !== null) return orderKeyBetween(above, below)
  // Default sort = UTF-16 code-unit order, the same as SQLite's BINARY
  // ORDER BY on these ASCII keys.
  const keys = siblings().sort()
  if (above !== null) return orderKeyBetween(above, keys.find((k) => k > above) ?? null)
  if (below !== null) return orderKeyBetween(keys.filter((k) => k < below).at(-1) ?? null, below)
  return orderKeyBetween(keys.at(-1) ?? null, null)
}

/** Position key for a card arriving in `listId` (a move or a copy)
 *  between `beforeId` (the card that ends up above) and `afterId`
 *  (below). Neighbours that aren't in the list are ignored. A sorted
 *  list (ADR-0032) ignores manual order - the read view re-sorts by
 *  sort_mode, and its stored fractional keys are in a DIFFERENT order
 *  than what's shown, so the dropped neighbours (taken from the visible
 *  order) can be two keys in reverse order, which makes orderKeyBetween
 *  throw (the old "drop into the middle of a sorted list does nothing"
 *  bug). A sorted target gets an appended key instead and the ORDER BY
 *  resolves the real slot on the next read. `movingId` is the card
 *  being moved, left out of the siblings. */
export function cardArrivalKey(
  db: Db,
  listId: string,
  beforeId: string | null | undefined,
  afterId: string | null | undefined,
  movingId?: string
): string {
  const sorted = db
    .select({ s: list.sortMode })
    .from(list)
    .where(eq(list.id, listId))
    .get()?.s
  if (sorted) return appendCardKey(db, listId)
  const keyOf = (cardId: string | null | undefined): string | null =>
    cardId
      ? (db
          .select({ p: card.position })
          .from(card)
          .where(and(eq(card.id, cardId), eq(card.listId, listId)))
          .get()?.p ?? null)
      : null
  return slotKey(
    () =>
      db
        .select({ p: card.position })
        .from(card)
        .where(
          movingId
            ? and(eq(card.listId, listId), ne(card.id, movingId))
            : eq(card.listId, listId)
        )
        .all()
        .map((r) => r.p),
    keyOf(beforeId),
    keyOf(afterId)
  )
}

export function listBoardId(db: Db, listId: string): string | null {
  return (
    db
      .select({ b: list.boardId })
      .from(list)
      .where(eq(list.id, listId))
      .get()?.b ?? null
  )
}

/** Hand out `boardId`'s next card number, for a card arriving from
 *  another board. Inserts get theirs from the DB triggers instead
 *  (migration 0017). */
export function nextCardNumber(db: Db, boardId: string): number {
  return db
    .update(board)
    .set({ cardNumberLast: sql`${board.cardNumberLast} + 1` })
    .where(eq(board.id, boardId))
    .returning({ last: board.cardNumberLast })
    .get()!.last
}

export function cardBoardId(db: Db, cardId: string): string | null {
  const c = db
    .select({ listId: card.listId })
    .from(card)
    .where(eq(card.id, cardId))
    .get()
  return c ? listBoardId(db, c.listId) : null
}

/** Throw unless every id in `labelIds` is a label of `boardId`. */
function assertBoardLabels(
  db: Db,
  labelIds: string[],
  boardId: string,
  cardId: string
): void {
  if (labelIds.length === 0) return
  const owned = db
    .select({ id: label.id, boardId: label.boardId })
    .from(label)
    .where(inArray(label.id, labelIds))
    .all()
  const ownerById = new Map(owned.map((r) => [r.id, r.boardId]))
  for (const id of labelIds) {
    const owner = ownerById.get(id)
    if (owner === undefined) throw new Error(`label ${id} not found`)
    if (owner !== boardId) {
      throw new Error(`label ${id} belongs to a different board than card ${cardId}`)
    }
  }
}

export function boardName(db: Db, boardId: string): string | null {
  return db.select({ n: board.name }).from(board).where(eq(board.id, boardId)).get()?.n ?? null
}

/** Display-only fields (CARD_VIEW_FIELDS / LIST_VIEW_FIELDS, kept in
 *  @kanbini/shared read-only.ts so the read-only lock lets the same ones
 *  through): changing how a card or list is DRAWN isn't an edit, so a
 *  patch made only of these leaves `updatedAt` alone (it feeds search
 *  tiebreaks and the archived-items "recently touched" order). They're
 *  also excluded from the undo log - see inverseBefore. */
function isViewOnlyPatch(
  patch: Record<string, unknown>,
  viewFields: ReadonlySet<string>
): boolean {
  const keys = Object.keys(patch)
  return keys.length > 0 && keys.every((k) => viewFields.has(k))
}

/** Apply a validated mutation; returns the affected entity + board. */
export function applyMutation(db: Db, m: Mutation): MutationResult {
  switch (m.type) {
    case 'project.create': {
      const id = newId()
      db.insert(project)
        .values({ id, name: m.name, description: m.description, color: m.color })
        .run()
      return { id, boardId: null }
    }
    case 'project.update': {
      db.update(project)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(project.id, m.id))
        .run()
      return { id: m.id, boardId: null }
    }
    case 'project.delete': {
      db.delete(project).where(eq(project.id, m.id)).run()
      return { id: m.id, boardId: null }
    }

    case 'board.create': {
      // ADR-0036 - `m.id` may be supplied by the undo recorder when
      // redoing a previously-applied forward, so the recreated board
      // keeps the original id and downstream undo entries that
      // reference it still resolve.
      const id = m.id ?? newId()
      const projectId = m.projectId ?? ensureDefaultProjectId(db)
      const position = orderKeyBetween(
        db
          .select({ p: board.position })
          .from(board)
          .where(eq(board.projectId, projectId))
          .orderBy(desc(board.position))
          .limit(1)
          .get()?.p ?? null,
        null
      )
      db.insert(board)
        .values({
          id,
          projectId,
          name: m.name,
          description: m.description,
          position
        })
        .run()
      return { id, boardId: id }
    }
    case 'board.update': {
      db.update(board)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(board.id, m.id))
        .run()
      return { id: m.id, boardId: m.id }
    }
    case 'board.delete': {
      db.delete(board).where(eq(board.id, m.id)).run()
      return { id: m.id, boardId: m.id }
    }
    case 'board.move': {
      // Mirror card.move: read the two neighbour positions in a tx,
      // mint a fractional key between them, write. The renderer
      // guarantees beforeId/afterId are siblings of `id`'s project,
      // so we don't re-validate the project edge here.
      return db.transaction((tx) => {
        const projectIdRow = tx
          .select({ p: board.projectId })
          .from(board)
          .where(eq(board.id, m.id))
          .get()
        if (!projectIdRow) return { id: m.id, boardId: m.id }
        const keyOf = (id: string | null | undefined): string | null =>
          id
            ? (tx
                .select({ p: board.position })
                .from(board)
                .where(
                  and(eq(board.id, id), eq(board.projectId, projectIdRow.p))
                )
                .get()?.p ?? null)
            : null
        const position = slotKey(
          () =>
            tx
              .select({ p: board.position })
              .from(board)
              .where(and(eq(board.projectId, projectIdRow.p), ne(board.id, m.id)))
              .all()
              .map((r) => r.p),
          keyOf(m.beforeId),
          keyOf(m.afterId)
        )
        tx.update(board)
          .set({ position, updatedAt: now() })
          .where(eq(board.id, m.id))
          .run()
        return { id: m.id, boardId: m.id }
      })
    }
    case 'board.duplicate': {
      return db.transaction((tx) => {
        const src = tx.select().from(board).where(eq(board.id, m.id)).get()
        if (!src) return { id: m.id, boardId: null }
        // Honour a caller-supplied id so a redo recreates the SAME
        // duplicate board (ADR-0036 - the undo recorder backfills it).
        const newId_ = m.newId ?? newId()
        // Append to the end of the project's boards. We could slot
        // the duplicate right after the original, but the home
        // picker lets the user reorder freely and end-append keeps
        // this path identical to board.create.
        const after =
          tx
            .select({ p: board.position })
            .from(board)
            .where(eq(board.projectId, src.projectId))
            .orderBy(desc(board.position))
            .limit(1)
            .get()?.p ?? null
        // Carry color / gradient backgrounds across; drop image
        // backgrounds since the underlying file lives under the
        // source board's folder and we don't want a duplicate
        // pointing at a path that vanishes when the source goes.
        // (Renderer parses background defensively, so a bad pointer
        // would silently no-op anyway - this just keeps the duplicate
        // tidy.)
        const srcBg = src.background as
          | { kind: 'color' | 'gradient' | 'image' }
          | null
        const carriedBg = srcBg && srcBg.kind !== 'image' ? src.background : null
        tx.insert(board)
          .values({
            id: newId_,
            projectId: src.projectId,
            name: `${src.name} (copy)`,
            description: src.description,
            color: src.color,
            background: carriedBg,
            // Carry the swimlane grouping like the other view-ish
            // settings (color / gradient) - a duplicate of a
            // priority-grouped board should open priority-grouped.
            swimlaneMode: src.swimlaneMode,
            position: orderKeyBetween(after, null),
            archived: false,
            pinned: false
          })
          .run()

        // Clone lists (with same names/colors/positions) under the
        // new board. List ids change; nothing else points at them
        // yet because we're not cloning cards.
        const srcLists = tx
          .select()
          .from(list)
          .where(eq(list.boardId, src.id))
          .all()
        for (const l of srcLists) {
          tx.insert(list)
            .values({
              id: newId(),
              boardId: newId_,
              name: l.name,
              color: l.color,
              position: l.position,
              closed: l.closed
            })
            .run()
        }

        // Clone labels (board-scoped). New ids - cards on the source
        // board still reference the originals.
        const srcLabels = tx
          .select()
          .from(label)
          .where(eq(label.boardId, src.id))
          .all()
        for (const lb of srcLabels) {
          tx.insert(label)
            .values({
              id: newId(),
              boardId: newId_,
              name: lb.name,
              color: lb.color
            })
            .run()
        }

        return { id: newId_, boardId: newId_ }
      })
    }

    case 'list.create': {
      const id = m.id ?? newId()
      db.insert(list)
        .values({
          id,
          boardId: m.boardId,
          name: m.name,
          color: m.color,
          position: appendListKey(db, m.boardId)
        })
        .run()
      return { id, boardId: m.boardId }
    }
    case 'list.update': {
      const boardId = listBoardId(db, m.id)
      // ADR-0032 sortMode snapshot: when a sorted list goes back to
      // manual, the cards on screen are in the previous mode's computed
      // order - write those positions as fresh fractional keys so the
      // manual order matches what the user just saw. Uses the same
      // cardOrdering as the read side, so freezing works for every mode
      // (priority, due, title, ...), not just created. Atomic with the
      // column update so a crash mid-flip can't desync them.
      if ('sortMode' in m.patch && m.patch.sortMode === null) {
        const prev = db
          .select({ sortMode: list.sortMode })
          .from(list)
          .where(eq(list.id, m.id))
          .get()
        if (prev && prev.sortMode != null) {
          db.transaction((tx) => {
            const ordered = tx
              .select({ id: card.id })
              .from(card)
              .where(eq(card.listId, m.id))
              .orderBy(...cardOrdering(parseListSortMode(prev.sortMode)))
              .all()
            const keys = orderKeysBetween(null, null, ordered.length)
            ordered.forEach((c, i) => {
              tx.update(card)
                .set({ position: keys[i]!, updatedAt: now() })
                .where(eq(card.id, c.id))
                .run()
            })
            tx.update(list)
              .set({ ...m.patch, updatedAt: now() })
              .where(eq(list.id, m.id))
              .run()
          })
          return { id: m.id, boardId }
        }
      }
      db.update(list)
        .set(
          isViewOnlyPatch(m.patch, LIST_VIEW_FIELDS)
            ? { ...m.patch }
            : { ...m.patch, updatedAt: now() }
        )
        .where(eq(list.id, m.id))
        .run()
      return { id: m.id, boardId }
    }
    case 'list.delete': {
      const boardId = listBoardId(db, m.id)
      db.delete(list).where(eq(list.id, m.id)).run()
      return { id: m.id, boardId }
    }
    case 'list.move': {
      // Mirror board.move: read the two neighbour positions in a tx,
      // mint a fractional key between them, write. The renderer
      // reorders the visible lists, so beforeId/afterId are guaranteed
      // siblings on this list's board - we scope the neighbour lookup
      // to that board so a stray id from another board can't shift the
      // computed key.
      return db.transaction((tx) => {
        const boardIdRow = tx
          .select({ b: list.boardId })
          .from(list)
          .where(eq(list.id, m.id))
          .get()
        if (!boardIdRow) return { id: m.id, boardId: null }
        const keyOf = (id: string | null | undefined): string | null =>
          id
            ? (tx
                .select({ p: list.position })
                .from(list)
                .where(and(eq(list.id, id), eq(list.boardId, boardIdRow.b)))
                .get()?.p ?? null)
            : null
        const position = slotKey(
          () =>
            tx
              .select({ p: list.position })
              .from(list)
              .where(and(eq(list.boardId, boardIdRow.b), ne(list.id, m.id)))
              .all()
              .map((r) => r.p),
          keyOf(m.beforeId),
          keyOf(m.afterId)
        )
        tx.update(list)
          .set({ position, updatedAt: now() })
          .where(eq(list.id, m.id))
          .run()
        return { id: m.id, boardId: boardIdRow.b }
      })
    }

    case 'card.create': {
      const id = m.id ?? newId()
      const boardId = listBoardId(db, m.listId)
      db.insert(card)
        .values({
          id,
          // Undefined -> the column is omitted and the DB trigger hands
          // out the next number; a redo passes the original one back.
          number: m.number,
          listId: m.listId,
          title: m.title,
          position: appendCardKey(db, m.listId),
          // ADR-0037 slice 2: optional starting priority so the
          // renderer can create a card directly into a swimlane.
          // Drizzle skips undefined → the column's default (null)
          // applies for the common unprioritised case.
          priority: m.priority ?? undefined
        })
        .run()
      logActivity(db, {
        boardId,
        cardId: id,
        type: 'created',
        data: { title: m.title }
      })
      return { id, boardId }
    }
    case 'card.update': {
      const boardId = cardBoardId(db, m.id)
      // Guard the cover pointer: a non-null coverAttachmentId must
      // reference an attachment that belongs to THIS card. Otherwise an
      // MCP / control-channel caller (or a malformed renderer call)
      // could point a card's cover at another card's attachment - or a
      // non-existent id - surfacing a foreign image as the cover.
      // Clearing the cover (null) is always allowed. Restore bypasses
      // this (it writes coverAttachmentId directly, trusted).
      if (m.patch.coverAttachmentId != null) {
        const att = db
          .select({ cardId: attachment.cardId })
          .from(attachment)
          .where(eq(attachment.id, m.patch.coverAttachmentId))
          .get()
        if (!att || att.cardId !== m.id) {
          throw new Error(
            `coverAttachmentId ${m.patch.coverAttachmentId} does not belong to card ${m.id}`
          )
        }
      }
      // Same guard for copy buttons: a files button may never copy
      // another card's attachment. An id no attachment has any more is
      // let through (the read side hides it): a deleted attachment's id
      // stays in the stored list, and an undo puts that list back. An
      // empty list is stored as null (none).
      let copyButtonsBefore: ReturnType<typeof parseCopyButtons> | null = null
      let cardPatch = m.patch
      if (m.patch.copyButtons !== undefined) {
        const ids = (m.patch.copyButtons ?? []).flatMap((b) =>
          b.kind === 'files' ? b.attachmentIds : []
        )
        const foreign =
          ids.length === 0
            ? undefined
            : db
                .select({ id: attachment.id, cardId: attachment.cardId })
                .from(attachment)
                .where(inArray(attachment.id, ids))
                .all()
                .find((a) => a.cardId !== m.id)
        if (foreign) {
          throw new Error(`Copy buttons: attachment ${foreign.id} is not on card ${m.id}`)
        }
        copyButtonsBefore = parseCopyButtons(
          db.select({ v: card.copyButtons }).from(card).where(eq(card.id, m.id)).get()?.v
        )
        if (m.patch.copyButtons?.length === 0) cardPatch = { ...m.patch, copyButtons: null }
      }
      db.update(card)
        .set(
          isViewOnlyPatch(cardPatch, CARD_VIEW_FIELDS)
            ? { ...cardPatch }
            : { ...cardPatch, updatedAt: now() }
        )
        .where(eq(card.id, m.id))
        .run()
      // One activity row per field changed - keeps the feed terse and
      // makes each event independently filterable by `type`.
      if (m.patch.title !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: 'renamed',
          data: { to: m.patch.title }
        })
      }
      if (m.patch.completed !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.completed ? 'completed' : 'reopened'
        })
      }
      if (m.patch.dueAt !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.dueAt === null ? 'due-cleared' : 'due-set',
          data: m.patch.dueAt === null ? null : { dueAt: m.patch.dueAt }
        })
      }
      if (m.patch.description !== undefined) {
        logDescriptionActivity(db, boardId, m.id)
      }
      if (m.patch.coverAttachmentId !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.coverAttachmentId === null
            ? 'cover-cleared'
            : 'cover-set'
        })
      }
      if (m.patch.priority !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.priority === null ? 'priority-cleared' : 'priority-set',
          data: m.patch.priority === null ? null : { priority: m.patch.priority }
        })
      }
      if (m.patch.archived !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.archived ? 'archived' : 'unarchived'
        })
      }
      if (m.patch.repeat !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.repeat === null ? 'repeat-cleared' : 'repeat-set',
          data: m.patch.repeat === null ? null : { repeat: m.patch.repeat }
        })
      }
      if (copyButtonsBefore) {
        const change = copyButtonChanges(copyButtonsBefore, m.patch.copyButtons ?? [])
        if (change.added.length > 0 || change.removed.length > 0) {
          logActivity(db, { boardId, cardId: m.id, type: 'copy-buttons', data: change })
        }
      }
      return { id: m.id, boardId }
    }
    case 'card.copy':
      return db.transaction((tx) => copyCard(tx as unknown as Db, m))
    case 'card.spawnNext':
      return db.transaction((tx) =>
        spawnNextOccurrence(tx as unknown as Db, m.id, m.copyId, m.toListId, {
          copyNumber: m.copyNumber
        })
      )
    case 'card.unspawnNext':
      return db.transaction((tx) =>
        unspawnNextOccurrence(tx as unknown as Db, m.id, m.copyId, m.repeat)
      )
    case 'card.delete': {
      const boardId = cardBoardId(db, m.id)
      db.delete(card).where(eq(card.id, m.id)).run()
      // Don't log: the cardId FK cascades to `set null`, so a
      // 'deleted' row would dangle on the board scope only - and the
      // card-detail UI for this card is gone anyway.
      return { id: m.id, boardId }
    }
    case 'card.move': {
      return db.transaction((tx) => {
        // Capture the source list + current completion BEFORE the
        // move so the on-enter rule (ADR-0041) can decide whether
        // this is a cross-list arrival and whether the rule would
        // actually flip anything.
        const before = tx
          .select({ listId: card.listId, completed: card.completed })
          .from(card)
          .where(eq(card.id, m.id))
          .get()
        // No such card (stale MCP id, raced delete): bail before the
        // activity insert - the UPDATE below would no-op anyway, but
        // logActivity used to fire regardless, writing a phantom
        // 'moved' row into the target board's feed.
        if (!before) return { id: m.id, boardId: null }
        const sourceListId = before.listId
        const wasCompleted = before.completed
        // A genuine cross-list arrival (an in-list reorder doesn't count
        // as "entering" the list). Drives both the listAddedAt stamp and
        // the ADR-0041 on-enter rule below.
        const crossedList = sourceListId !== m.toListId

        const toListRow = tx
          .select({ name: list.name, onEnter: list.onEnter })
          .from(list)
          .where(eq(list.id, m.toListId))
          .get()
        const position = cardArrivalKey(
          tx as unknown as Db,
          m.toListId,
          m.beforeId,
          m.afterId,
          m.id
        )
        // Card numbers are per board, so a card moving to another board
        // takes a number there: the next one, or the one undo / redo
        // brings back (the card_number_track_update trigger then raises
        // the counter to it). Set in the same UPDATE as listId: the
        // per-board uniqueness trigger checks the pair, and the old
        // number may be taken on the new board.
        const boardId = listBoardId(tx as unknown as Db, m.toListId)
        const fromBoardId = listBoardId(tx as unknown as Db, sourceListId)
        const crossedBoard =
          crossedList && boardId !== null && boardId !== fromBoardId
        const number = crossedBoard
          ? (m.number ?? nextCardNumber(tx as unknown as Db, boardId))
          : undefined
        tx.update(card)
          .set({
            listId: m.toListId,
            position,
            ...(number !== undefined ? { number } : {}),
            // Stamp "added to this list" only on a real cross-list move.
            // undo passes the prior value (m.listAddedAt) to restore it;
            // a normal move omits it and stamps now().
            ...(crossedList
              ? { listAddedAt: m.listAddedAt ?? now() }
              : {}),
            updatedAt: now()
          })
          .where(eq(card.id, m.id))
          .run()
        if (crossedBoard) {
          // Labels belong to one board: the card arrives with the target
          // board's labels of the same names (missing ones created there,
          // card-copy.ts), or with the ones an undo / redo names.
          const labelIds =
            m.labelIds ?? labelsOnBoard(tx as unknown as Db, m.id, boardId)
          assertBoardLabels(tx as unknown as Db, labelIds, boardId, m.id)
          tx.delete(cardLabel).where(eq(cardLabel.cardId, m.id)).run()
          if (labelIds.length > 0) {
            tx.insert(cardLabel)
              .values(labelIds.map((labelId) => ({ cardId: m.id, labelId })))
              .run()
          }
          // The card's feed travels with it: activity rows are scoped to
          // a board, so the old board's delete would cascade them away
          // (and its feed would keep listing a card it no longer has).
          tx.update(activity)
            .set({ boardId })
            .where(eq(activity.cardId, m.id))
            .run()
        }
        logActivity(tx as unknown as Db, {
          boardId,
          cardId: m.id,
          type: 'moved',
          data: {
            toListId: m.toListId,
            toListName: toListRow?.name ?? null,
            ...(crossedBoard
              ? { toBoardName: boardName(tx as unknown as Db, boardId) }
              : {})
          }
        })

        // ADR-0041 on-enter rule. Fires only on a genuine cross-list
        // arrival (in-list reorder doesn't count as "entering"), and
        // only when the rule would change something - re-running
        // complete-on-enter against an already-completed card is a
        // no-op + skips the activity row. Same tx as the move, so
        // either both happen or neither does. The `onEnter` column
        // is JSON-mode (drizzle already parsed) - soft-narrow the
        // shape here so unknown kinds (older builds, future shapes)
        // silently skip the rule rather than throw.
        let completedNow = wasCompleted
        if (crossedList && toListRow?.onEnter) {
          const raw = toListRow.onEnter as { kind?: unknown }
          const kind =
            raw.kind === 'complete' || raw.kind === 'uncomplete'
              ? raw.kind
              : null
          if (kind) {
            const shouldComplete = kind === 'complete'
            if (wasCompleted !== shouldComplete) {
              completedNow = shouldComplete
              tx.update(card)
                .set({ completed: shouldComplete, updatedAt: now() })
                .where(eq(card.id, m.id))
                .run()
              logActivity(tx as unknown as Db, {
                boardId,
                cardId: m.id,
                type: shouldComplete
                  ? 'rule-completed'
                  : 'rule-uncompleted',
                data: {
                  toListId: m.toListId,
                  toListName: toListRow.name ?? null
                }
              })
            }
          }
        }
        // Undo of a move that a rule completed (or reopened) puts the
        // card's earlier state back, whatever the list it returns to does.
        if (m.completed !== undefined && m.completed !== completedNow) {
          tx.update(card)
            .set({ completed: m.completed, updatedAt: now() })
            .where(eq(card.id, m.id))
            .run()
          logActivity(tx as unknown as Db, {
            boardId,
            cardId: m.id,
            type: m.completed ? 'completed' : 'reopened'
          })
        }
        return { id: m.id, boardId }
      })
    }
    case 'card.addBlocker':
    case 'card.removeBlocker': {
      const boardId = cardBoardId(db, m.id)
      const adding = m.type === 'card.addBlocker'
      return db.transaction((tx) => {
        const txDb = tx as unknown as Db
        const changed = adding
          ? addBlocker(txDb, m.id, m.blockerId)
          : removeBlocker(txDb, m.id, m.blockerId)
        // Logged on the WAITING card only: the blocker's detail already
        // lists what it's holding up, and one row per link keeps the
        // feeds quiet.
        if (changed) {
          logActivity(txDb, {
            boardId,
            cardId: m.id,
            type: adding ? 'blocker-added' : 'blocker-removed',
            data: {
              blockerId: m.blockerId,
              blockerTitle: cardTitle(txDb, m.blockerId)
            }
          })
        }
        return { id: m.id, boardId }
      })
    }
    case 'card.setLabels': {
      const boardId = cardBoardId(db, m.id)
      return db.transaction((tx) => {
        // Labels are board-scoped. Same guard shape as the cover pointer
        // in card.update: the renderer only ever offers the card's own
        // board's labels, but an MCP / control-channel caller can send
        // any id - and a label from ANOTHER board would be stored,
        // never render (chips resolve against the card's board), and
        // leak a cross-board reference into exports. Reject unknown and
        // foreign ids up front, before anything is written.
        if (m.labelIds.length > 0) {
          if (boardId === null) throw new Error(`card ${m.id} not found`)
          assertBoardLabels(tx as unknown as Db, m.labelIds, boardId, m.id)
        }
        const oldIds = tx
          .select({ id: cardLabel.labelId })
          .from(cardLabel)
          .where(eq(cardLabel.cardId, m.id))
          .all()
          .map((r) => r.id)
        const newIds = m.labelIds
        const addedIds = newIds.filter((id) => !oldIds.includes(id))
        const removedIds = oldIds.filter((id) => !newIds.includes(id))

        tx.delete(cardLabel).where(eq(cardLabel.cardId, m.id)).run()
        if (newIds.length > 0) {
          tx.insert(cardLabel)
            .values(newIds.map((labelId) => ({ cardId: m.id, labelId })))
            .run()
        }

        if (addedIds.length > 0 || removedIds.length > 0) {
          // Resolve names so the renderer can show them without an
          // extra lookup. A removed label may still exist (we don't
          // delete labels here, just associations).
          const touched = [...addedIds, ...removedIds]
          const rows =
            touched.length > 0
              ? tx
                  .select({ id: label.id, name: label.name })
                  .from(label)
                  .where(inArray(label.id, touched))
                  .all()
              : []
          const nameById = new Map(rows.map((r) => [r.id, r.name]))
          logActivity(tx as unknown as Db, {
            boardId,
            cardId: m.id,
            type: 'labels',
            data: {
              added: addedIds.map((id) => ({ id, name: nameById.get(id) ?? id })),
              removed: removedIds.map((id) => ({
                id,
                name: nameById.get(id) ?? id
              }))
            }
          })
        }
        return { id: m.id, boardId }
      })
    }

    case 'label.create': {
      const id = m.id ?? newId()
      db.insert(label)
        .values({ id, boardId: m.boardId, name: m.name, color: m.color })
        .run()
      return { id, boardId: m.boardId }
    }
    case 'label.update': {
      const boardId =
        db
          .select({ b: label.boardId })
          .from(label)
          .where(eq(label.id, m.id))
          .get()?.b ?? null
      db.update(label)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(label.id, m.id))
        .run()
      return { id: m.id, boardId }
    }
    case 'label.delete': {
      const boardId =
        db
          .select({ b: label.boardId })
          .from(label)
          .where(eq(label.id, m.id))
          .get()?.b ?? null
      db.delete(label).where(eq(label.id, m.id)).run()
      return { id: m.id, boardId }
    }

    // checklist (card-scoped) - boardId resolved via card → list → board.
    case 'checklist.create': {
      const id = m.id ?? newId()
      const boardId = cardBoardId(db, m.cardId)
      const lastKey =
        db
          .select({ p: checklist.position })
          .from(checklist)
          .where(eq(checklist.cardId, m.cardId))
          .orderBy(desc(checklist.position))
          .limit(1)
          .get()?.p ?? null
      db.insert(checklist)
        .values({
          id,
          cardId: m.cardId,
          name: m.name,
          position: orderKeyBetween(lastKey, null)
        })
        .run()
      logActivity(db, {
        boardId,
        cardId: m.cardId,
        type: 'checklist-added',
        data: { checklistId: id, name: m.name }
      })
      return { id, boardId }
    }
    case 'checklist.update': {
      const row = db
        .select({ cardId: checklist.cardId })
        .from(checklist)
        .where(eq(checklist.id, m.id))
        .get()
      const boardId = row ? cardBoardId(db, row.cardId) : null
      db.update(checklist)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(checklist.id, m.id))
        .run()
      return { id: m.id, boardId }
    }
    case 'checklist.delete': {
      const row = db
        .select({ cardId: checklist.cardId, name: checklist.name })
        .from(checklist)
        .where(eq(checklist.id, m.id))
        .get()
      const boardId = row ? cardBoardId(db, row.cardId) : null
      db.delete(checklist).where(eq(checklist.id, m.id)).run()
      if (row) {
        logActivity(db, {
          boardId,
          cardId: row.cardId,
          type: 'checklist-removed',
          data: { name: row.name }
        })
      }
      return { id: m.id, boardId }
    }

    // checklist item (checklist-scoped).
    case 'checklistItem.create': {
      const id = m.id ?? newId()
      const cl = db
        .select({ cardId: checklist.cardId })
        .from(checklist)
        .where(eq(checklist.id, m.checklistId))
        .get()
      const boardId = cl ? cardBoardId(db, cl.cardId) : null
      const lastKey =
        db
          .select({ p: checklistItem.position })
          .from(checklistItem)
          .where(eq(checklistItem.checklistId, m.checklistId))
          .orderBy(desc(checklistItem.position))
          .limit(1)
          .get()?.p ?? null
      db.insert(checklistItem)
        .values({
          id,
          checklistId: m.checklistId,
          text: m.text,
          position: orderKeyBetween(lastKey, null)
        })
        .run()
      return { id, boardId }
    }
    case 'checklistItem.update': {
      const row = db
        .select({ checklistId: checklistItem.checklistId })
        .from(checklistItem)
        .where(eq(checklistItem.id, m.id))
        .get()
      const cl = row
        ? db
            .select({ cardId: checklist.cardId })
            .from(checklist)
            .where(eq(checklist.id, row.checklistId))
            .get()
        : null
      const boardId = cl ? cardBoardId(db, cl.cardId) : null
      db.update(checklistItem)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(checklistItem.id, m.id))
        .run()
      return { id: m.id, boardId }
    }
    case 'checklistItem.delete': {
      const row = db
        .select({ checklistId: checklistItem.checklistId })
        .from(checklistItem)
        .where(eq(checklistItem.id, m.id))
        .get()
      const cl = row
        ? db
            .select({ cardId: checklist.cardId })
            .from(checklist)
            .where(eq(checklist.id, row.checklistId))
            .get()
        : null
      const boardId = cl ? cardBoardId(db, cl.cardId) : null
      db.delete(checklistItem).where(eq(checklistItem.id, m.id)).run()
      return { id: m.id, boardId }
    }
    case 'checklistItem.move': {
      return db.transaction((tx) => {
        const keyOf = (itemId: string | null | undefined): string | null =>
          itemId
            ? (tx
                .select({ p: checklistItem.position })
                .from(checklistItem)
                .where(
                  and(
                    eq(checklistItem.id, itemId),
                    eq(checklistItem.checklistId, m.toChecklistId)
                  )
                )
                .get()?.p ?? null)
            : null
        const position = slotKey(
          () =>
            tx
              .select({ p: checklistItem.position })
              .from(checklistItem)
              .where(
                and(
                  eq(checklistItem.checklistId, m.toChecklistId),
                  ne(checklistItem.id, m.id)
                )
              )
              .all()
              .map((r) => r.p),
          keyOf(m.beforeId),
          keyOf(m.afterId)
        )
        tx.update(checklistItem)
          .set({
            checklistId: m.toChecklistId,
            position,
            updatedAt: now()
          })
          .where(eq(checklistItem.id, m.id))
          .run()
        const cl = tx
          .select({ cardId: checklist.cardId })
          .from(checklist)
          .where(eq(checklist.id, m.toChecklistId))
          .get()
        const boardId = cl ? cardBoardId(tx as unknown as Db, cl.cardId) : null
        return { id: m.id, boardId }
      })
    }

    // comment (card-scoped). `author` defaults to null (= human user);
    // MCP-posted comments will pass `'ai'`.
    case 'comment.create': {
      const id = m.id ?? newId()
      const boardId = cardBoardId(db, m.cardId)
      db.insert(comment)
        .values({
          id,
          cardId: m.cardId,
          body: m.body,
          author: m.author ?? null
        })
        .run()
      // Only AI comments surface in the activity feed (human comments
      // are already visible in the comments section, so logging them
      // there would double-display).
      if (m.author === 'ai') {
        logActivity(db, {
          boardId,
          cardId: m.cardId,
          type: 'ai-comment',
          data: { commentId: id }
        })
      }
      return { id, boardId }
    }
    case 'comment.update': {
      const row = db
        .select({ cardId: comment.cardId })
        .from(comment)
        .where(eq(comment.id, m.id))
        .get()
      const boardId = row ? cardBoardId(db, row.cardId) : null
      db.update(comment)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(comment.id, m.id))
        .run()
      return { id: m.id, boardId }
    }
    case 'comment.delete': {
      const row = db
        .select({ cardId: comment.cardId })
        .from(comment)
        .where(eq(comment.id, m.id))
        .get()
      const boardId = row ? cardBoardId(db, row.cardId) : null
      db.delete(comment).where(eq(comment.id, m.id)).run()
      return { id: m.id, boardId }
    }

    // ADR-0036 restore - replay a captured snapshot. The payload is a
    // discriminated union narrowed in `applyRestore`. Used exclusively
    // by the undo flow (`applyMutationRecorded` → undoOne); the
    // renderer never fires this directly and the MCP control-channel
    // allow-list excludes 'restore' so AI tools can't either.
    case 'restore': {
      return db.transaction((tx) =>
        applyRestore(tx as unknown as Db, m.payload as RestorePayload)
      )
    }

    // Attachment delete: clear any card.coverAttachmentId that
    // references this attachment, then remove the row. The file on
    // disk is unlinked by main (it owns the filesystem) - main does a
    // relPath lookup BEFORE invoking this mutation.
    case 'attachment.delete': {
      const row = db
        .select({ cardId: attachment.cardId, filename: attachment.filename })
        .from(attachment)
        .where(eq(attachment.id, m.id))
        .get()
      const boardId = row ? cardBoardId(db, row.cardId) : null
      db.transaction((tx) => {
        tx.update(card)
          .set({ coverAttachmentId: null, updatedAt: now() })
          .where(eq(card.coverAttachmentId, m.id))
          .run()
        tx.delete(attachment).where(eq(attachment.id, m.id)).run()
        if (row) {
          logActivity(tx as unknown as Db, {
            boardId,
            cardId: row.cardId,
            type: 'attachment-removed',
            data: { filename: row.filename }
          })
        }
      })
      return { id: m.id, boardId }
    }
  }
}

/** Insert an attachment row (file already copied to disk by main).
 *  The caller passes the id - it's also the per-attachment directory
 *  name under `userData/attachments/`, so generation has to live in
 *  main where the filesystem work happens. */
export function createAttachment(
  db: Db,
  input: {
    id: string
    cardId: string
    filename: string
    relPath: string
    mime: string | null
    size: number | null
    /** ADR-0023: set when the attachment was produced by the link-
     *  preview fetcher; null for normal local-file uploads. */
    sourceUrl?: string | null
    sourceTitle?: string | null
  }
): { id: string; boardId: string | null } {
  const boardId = cardBoardId(db, input.cardId)
  db.insert(attachment)
    .values({
      id: input.id,
      cardId: input.cardId,
      filename: input.filename,
      relPath: input.relPath,
      mime: input.mime,
      size: input.size,
      sourceUrl: input.sourceUrl ?? null,
      sourceTitle: input.sourceTitle ?? null
    })
    .run()
  logActivity(db, {
    boardId,
    cardId: input.cardId,
    type: 'attachment-added',
    data: {
      filename: input.filename,
      // Only include the URL in the activity if it actually came
      // from a URL - keeps the feed terse for file uploads.
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {})
    }
  })
  return { id: input.id, boardId }
}

/** Look up an attachment's relative file path (for main to unlink it
 *  AFTER the row is deleted via applyMutation). */
export function getAttachmentRelPath(db: Db, id: string): string | null {
  return (
    db
      .select({ p: attachment.relPath })
      .from(attachment)
      .where(eq(attachment.id, id))
      .get()?.p ?? null
  )
}
