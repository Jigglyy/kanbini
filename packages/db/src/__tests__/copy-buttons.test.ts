import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { CopyButton } from '@kanbini/shared'
import { addAttachmentFromBytes, deleteAttachmentWithFile } from '../attachments'
import { exportBoardFile, importBoardFile } from '../board-file'
import { applyMutation, ensureDefaultProjectId } from '../crud'
import { getBoardView, getCardView } from '../data'
import { applyMutationRecorded, undoOne } from '../undo'
import type { Db } from '../client'
import { activity, card } from '../schema'
import { createTestDb } from './_setup'

// Copy buttons (board card #11): one-click buttons on a card that copy
// text, or some of the card's own attachments. Stored as JSON on the card;
// these pin the rules around them: only the card's own files, hidden when
// an attachment goes (and back on undo), carried by copies, delete + undo,
// and board files.

let db: Db
let close: () => void
let userDataDir: string

beforeEach(async () => {
  const t = createTestDb()
  db = t.db
  close = t.close
  userDataDir = await mkdtemp(join(tmpdir(), 'kanbini-copy-buttons-'))
})
afterEach(async () => {
  close()
  await rm(userDataDir, { recursive: true, force: true })
})

function setup() {
  const projectId = ensureDefaultProjectId(db)
  const boardId = applyMutation(db, { type: 'board.create', projectId, name: 'Posts' }).id
  const listId = applyMutation(db, { type: 'list.create', boardId, name: 'Todo' }).id
  const cardId = applyMutation(db, { type: 'card.create', listId, title: 'Launch post' }).id
  const other = applyMutation(db, { type: 'card.create', listId, title: 'Other' }).id
  return { boardId, listId, cardId, other }
}

async function attach(cardId: string, filename: string) {
  const { attachment } = await addAttachmentFromBytes(db, {
    userDataDir,
    cardId,
    filename,
    bytes: new Uint8Array([1, 2, 3])
  })
  return attachment.id
}

const text = (id: string, label: string, body: string): CopyButton => ({
  id,
  label,
  kind: 'text',
  text: body
})
const files = (id: string, label: string, attachmentIds: string[]): CopyButton => ({
  id,
  label,
  kind: 'files',
  attachmentIds
})
const buttonsOf = (cardId: string) => getCardView(db, cardId)!.copyButtons
const set = (cardId: string, copyButtons: CopyButton[] | null) =>
  applyMutationRecorded(db, { type: 'card.update', id: cardId, patch: { copyButtons } })

describe('copy buttons on a card', () => {
  it('stores text and files buttons and shows them in both reads', async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    const b = await attach(s.cardId, 'two.png')
    set(s.cardId, [text('t', 'Copy caption', 'Hello\nworld'), files('f', 'Copy images', [a, b])])
    const expected = [text('t', 'Copy caption', 'Hello\nworld'), files('f', 'Copy images', [a, b])]
    expect(buttonsOf(s.cardId)).toEqual(expected)
    const inBoard = getBoardView(db, s.boardId)!.lists[0]!.cards.find((c) => c.id === s.cardId)!
    expect(inBoard.copyButtons).toEqual(expected)
  })

  it('stores an empty list as none, and a card without buttons reads []', () => {
    const s = setup()
    set(s.cardId, [text('t', 'x', 'y')])
    set(s.cardId, [])
    expect(db.select({ v: card.copyButtons }).from(card).where(eq(card.id, s.cardId)).get()!.v).toBeNull()
    expect(buttonsOf(s.cardId)).toEqual([])
    expect(buttonsOf(s.other)).toEqual([])
  })

  it("refuses another card's attachment", async () => {
    const s = setup()
    const theirs = await attach(s.other, 'secret.pdf')
    expect(() => set(s.cardId, [files('f', 'Copy', [theirs])])).toThrow(/not on card/)
    expect(buttonsOf(s.cardId)).toEqual([])
  })

  it('hides a deleted attachment, and an undo of the delete brings it back', async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    const b = await attach(s.cardId, 'two.png')
    const both = [files('f', 'Copy images', [a, b]), files('g', 'Only one', [b])]
    set(s.cardId, both)
    applyMutationRecorded(db, { type: 'attachment.delete', id: b })
    expect(buttonsOf(s.cardId)).toEqual([files('f', 'Copy images', [a])])
    undoOne(db, s.boardId)
    expect(buttonsOf(s.cardId)).toEqual(both)
  })

  it('lets the file-aware delete leave the stored list alone too', async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    set(s.cardId, [files('f', 'Image', [a])])
    await deleteAttachmentWithFile(db, { userDataDir, id: a })
    expect(buttonsOf(s.cardId)).toEqual([])
    // Setting the same list again (an undo of an older change) is allowed:
    // the id belongs to no other card.
    expect(() => set(s.cardId, [files('f', 'Image', [a])])).not.toThrow()
  })

  it('undoes a change of buttons in one step', () => {
    const s = setup()
    set(s.cardId, [text('t', 'First', 'one')])
    set(s.cardId, [text('t', 'First', 'one'), text('u', 'Second', 'two')])
    undoOne(db, s.boardId)
    expect(buttonsOf(s.cardId)).toEqual([text('t', 'First', 'one')])
    undoOne(db, s.boardId)
    expect(buttonsOf(s.cardId)).toEqual([])
  })

  it('logs which buttons were added and removed', () => {
    const s = setup()
    set(s.cardId, [text('t', 'Caption', 'one')])
    set(s.cardId, [text('u', 'Prompt', 'two')])
    const rows = db
      .select()
      .from(activity)
      .where(eq(activity.cardId, s.cardId))
      .all()
      .filter((r) => r.type === 'copy-buttons')
      .map((r) => r.data)
    expect(rows).toEqual([
      { added: ['Caption'], removed: [] },
      { added: ['Prompt'], removed: ['Caption'] }
    ])
  })

  it('come back with the card after a delete is undone', async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    set(s.cardId, [text('t', 'Caption', 'one'), files('f', 'Image', [a])])
    applyMutationRecorded(db, { type: 'card.delete', id: s.cardId })
    undoOne(db, s.boardId)
    expect(buttonsOf(s.cardId)).toEqual([text('t', 'Caption', 'one'), files('f', 'Image', [a])])
  })

  it("follow a copy of the card, pointed at the copy's own attachments", async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    set(s.cardId, [text('t', 'Caption', 'one'), files('f', 'Image', [a])])
    const copy = applyMutation(db, { type: 'card.copy', id: s.cardId, toListId: s.listId }).id
    const view = getCardView(db, copy)!
    const copied = view.attachments[0]!.id
    expect(copied).not.toBe(a)
    expect(view.copyButtons).toEqual([text('t', 'Caption', 'one'), files('f', 'Image', [copied])])
  })

  it('travel in a board file, pointed at the imported attachments', async () => {
    const s = setup()
    const a = await attach(s.cardId, 'one.png')
    set(s.cardId, [text('t', 'Caption', 'one'), files('f', 'Image', [a])])
    const path = join(userDataDir, 'posts.kanbini')
    await exportBoardFile(db, { userDataDir, boardId: s.boardId, content: 'cards', destPath: path })
    const summary = await importBoardFile(db, { userDataDir, path })
    const imported = getBoardView(db, summary.boardId)!
      .lists[0]!.cards.find((c) => c.title === 'Launch post')!
    expect(imported.copyButtons).toEqual([
      text('t', 'Caption', 'one'),
      files('f', 'Image', [imported.attachments[0]!.id])
    ])
  })
})
