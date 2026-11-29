import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getBoardView, getCardView, undoOne } from '@kanbini/db'
import { startFakeChannel, type FakeChannel } from './_fake-channel'

// The tools that make the AI faster: the light board read, the list
// read with filters and pages, one-call card creation, names / #numbers
// in place of ids, and kanbini_batch. Through the REAL bundle over stdio
// into the fake control channel and real @kanbini/db.

const here = dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = resolve(here, '../../dist/index.js')
if (!existsSync(SERVER_PATH)) {
  throw new Error(`MCP bundle missing at ${SERVER_PATH}. Run \`pnpm --filter @kanbini/mcp run build\` first.`)
}

type ToolRes = { content?: Array<{ text?: string } | undefined>; isError?: boolean }

let channel: FakeChannel
let client: Client

beforeAll(async () => {
  channel = await startFakeChannel({ seed: false })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    env: { ...process.env, KANBINI_USERDATA_OVERRIDE: channel.userDataDir }
  })
  client = new Client({ name: 'kanbini-mcp-fast-tools-test', version: '0.0.0' })
  await client.connect(transport)
}, 30_000)

afterAll(async () => {
  await client?.close().catch(() => {})
  await channel?.close()
})

async function call<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as ToolRes
  const text = res.content?.[0]?.text ?? '(no text)'
  if (res.isError) throw new Error(`${name} failed: ${text}`)
  return JSON.parse(text) as T
}

async function callError(name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as ToolRes
  const text = res.content?.[0]?.text ?? '(no text)'
  if (!res.isError) throw new Error(`${name} unexpectedly succeeded: ${text}`)
  return text
}

let boardSeq = 0
/** A fresh, uniquely named board with To Do / Done and some cards. */
async function makeBoard(cards = ['Alpha', 'Beta', 'Gamma']) {
  const name = `Fast ${++boardSeq}`
  const { id: boardId } = await call<{ id: string }>('kanbini_manage_board', { action: 'create', name })
  await call('kanbini_manage_list', { action: 'create', boardId: name, name: 'To Do' })
  await call('kanbini_manage_list', { action: 'create', boardId: name, name: 'Done' })
  for (const title of cards) {
    await call('kanbini_manage_card', { action: 'create', boardId: name, listId: 'To Do', title })
  }
  return { boardId, name }
}

const view = (boardId: string) => getBoardView(channel.db, boardId)!
const listCards = (boardId: string, list: string) =>
  view(boardId).lists.find((l) => l.name === list)!.cards

interface Summary {
  board: { id: string; name: string }
  labels: Array<{ id: string; name: string }>
  lists: Array<{ id: string; name: string; cardCount: number; cards: Array<Record<string, unknown>> }>
}

describe('kanbini_get_board', () => {
  it('gives one short line per card by default, named by number', async () => {
    const { boardId, name } = await makeBoard()
    await call('kanbini_manage_label', { action: 'create', boardId, name: 'Bug', color: 'red' })
    await call('kanbini_manage_card', { action: 'set_labels', id: '#2', boardId: name, labelIds: ['Bug'] })
    const s = await call<Summary>('kanbini_get_board', { boardId: name })
    expect(s.board).toEqual({ id: boardId, name })
    const todo = s.lists.find((l) => l.name === 'To Do')!
    expect(todo.cardCount).toBe(3)
    expect(todo.cards).toEqual([
      { number: 1, title: 'Alpha' },
      { number: 2, title: 'Beta', labels: ['Bug'] },
      { number: 3, title: 'Gamma' }
    ])
  })

  it('is far smaller than the full view, which is still there on request', async () => {
    const { boardId } = await makeBoard()
    for (const c of listCards(boardId, 'To Do')) {
      await call('kanbini_manage_card', { action: 'update', id: c.id, patch: { description: 'x'.repeat(400) } })
      await call('kanbini_manage_comment', { action: 'post', cardId: c.id, body: 'y'.repeat(400) })
    }
    const light = (await client.callTool({ name: 'kanbini_get_board', arguments: { boardId } })) as ToolRes
    const full = (await client.callTool({
      name: 'kanbini_get_board',
      arguments: { boardId, detail: 'full' }
    })) as ToolRes
    const size = (r: ToolRes) => r.content![0]!.text!.length
    expect(size(light) * 5).toBeLessThan(size(full))
    expect(JSON.parse(full.content![0]!.text!).lists[0].cards[0].description).toBe('x'.repeat(400))
  })
})

describe('kanbini_get_board', () => {
  it('filters a list by status, label, priority, due and text', async () => {
    const { boardId, name } = await makeBoard(['Login bug', 'Docs', 'Polish', 'Signup bug'])
    await call('kanbini_manage_label', { action: 'create', boardId, name: 'Bug', color: 'red' })
    await call('kanbini_batch', {
      boardId: name,
      steps: [
        { tool: 'manage_card', action: 'set_labels', id: '#1', labelIds: ['Bug'] },
        { tool: 'manage_card', action: 'set_labels', id: '#4', labelIds: ['bug'] },
        { tool: 'manage_card', action: 'update', id: '#1', patch: { completed: true } },
        { tool: 'manage_card', action: 'update', id: '#4', patch: { priority: 'high', due: '2026-11-20' } },
        { tool: 'manage_card', action: 'update', id: '#2', patch: { description: 'covers the LOGIN page' } }
      ]
    })
    type Page = { matched: number; cards: Array<{ number: number }>; more?: true }
    const nums = (p: Page) => p.cards.map((c) => c.number)
    const get = (f: Record<string, unknown>) =>
      call<Page>('kanbini_get_board', { boardId: name, listId: 'to do', ...f })
    expect(nums(await get({ label: 'Bug' }))).toEqual([1, 4])
    expect(nums(await get({ label: 'Bug', status: 'open' }))).toEqual([4])
    expect(nums(await get({ priority: 'high' }))).toEqual([4])
    expect(nums(await get({ dueFrom: '2026-11-20', dueTo: '2026-11-20' }))).toEqual([4])
    expect(nums(await get({ dueTo: '2026-11-19' }))).toEqual([])
    expect(nums(await get({ query: 'login' }))).toEqual([1, 2])
  })

  it('pages through a long list', async () => {
    const titles = Array.from({ length: 7 }, (_, i) => `Card ${i + 1}`)
    const { name } = await makeBoard(titles)
    type Page = { matched: number; offset: number; cards: Array<{ number: number }>; more?: true }
    const p1 = await call<Page>('kanbini_get_board', { boardId: name, listId: 'To Do', limit: 3 })
    expect(p1).toMatchObject({ matched: 7, offset: 0, more: true })
    expect(p1.cards.map((c) => c.number)).toEqual([1, 2, 3])
    const p3 = await call<Page>('kanbini_get_board', { boardId: name, listId: 'To Do', limit: 3, offset: 6 })
    expect(p3.cards.map((c) => c.number)).toEqual([7])
    expect(p3.more).toBeUndefined()
  })

  it('names the lists there when the list name is wrong', async () => {
    const { name } = await makeBoard()
    expect(await callError('kanbini_get_board', { boardId: name, listId: 'Doing' })).toMatch(
      /No list named "Doing".*"To Do", "Done"/
    )
  })
})

describe('kanbini_manage_card create in one call', () => {
  it('makes the whole card, as one undo step', async () => {
    const { boardId, name } = await makeBoard([])
    await call('kanbini_manage_label', { action: 'create', boardId, name: 'Bug', color: 'red' })
    const { id } = await call<{ id: string }>('kanbini_manage_card', {
      action: 'create',
      boardId: name,
      listId: 'To Do',
      title: 'Ship it',
      description: 'First line\\nSecond line',
      due: '2026-12-01',
      priority: 'urgent',
      labels: ['bug'],
      checklists: [{ name: 'Steps', items: ['Build', 'Test'] }]
    })
    const card = getCardView(channel.db, id)!
    expect(card).toMatchObject({
      title: 'Ship it',
      description: 'First line\nSecond line',
      priority: 'urgent',
      dueAt: new Date(2026, 11, 1).getTime()
    })
    expect(card.labelIds).toEqual([view(boardId).labels[0]!.id])
    expect(card.checklists.map((c) => [c.name, c.items.map((i) => i.text)])).toEqual([['Steps', ['Build', 'Test']]])
    // One Ctrl+Z takes the whole card back.
    undoOne(channel.db, boardId)
    expect(listCards(boardId, 'To Do')).toEqual([])
  })

  it('can place the card under another one', async () => {
    const { boardId, name } = await makeBoard(['First', 'Last'])
    await call('kanbini_manage_card', { action: 'create', boardId: name, listId: 'To Do', title: 'Middle', beforeId: '#1' })
    expect(listCards(boardId, 'To Do').map((c) => c.title)).toEqual(['First', 'Middle', 'Last'])
  })

  it('refuses a label the board does not have, saying which it has', async () => {
    const { boardId, name } = await makeBoard([])
    await call('kanbini_manage_label', { action: 'create', boardId, name: 'Bug', color: 'red' })
    expect(
      await callError('kanbini_manage_card', { action: 'create', boardId: name, listId: 'To Do', title: 'X', labels: ['Perf'] })
    ).toMatch(/No label named "Perf".*"Bug"/)
    expect(listCards(boardId, 'To Do')).toEqual([])
  })
})

describe('names and #numbers instead of ids', () => {
  it('moves, updates and relabels cards named by number, onto lists named by name', async () => {
    const { boardId, name } = await makeBoard()
    await call('kanbini_manage_label', { action: 'create', boardId: name, name: 'Bug', color: 'red' })
    await call('kanbini_manage_label', { action: 'create', boardId: name, name: 'UI', color: 'blue' })
    await call('kanbini_manage_card', { action: 'move', id: '#2', boardId: name, toListId: 'done' })
    await call('kanbini_manage_card', { action: 'update', id: '#3', boardId: name, patch: { due: '2026-11-09' } })
    await call('kanbini_manage_card', { action: 'set_labels', id: '#1', boardId: name, labelIds: ['Bug', 'UI'] })
    await call('kanbini_manage_card', { action: 'set_labels', id: '#1', boardId: name, labelIds: ['UI'], mode: 'remove' })
    await call('kanbini_manage_card', { action: 'set_labels', id: '#3', boardId: name, labelIds: ['UI'], mode: 'add' })
    const v = view(boardId)
    const by = (n: number) => v.lists.flatMap((l) => l.cards).find((c) => c.number === n)!
    const label = (n: string) => v.labels.find((l) => l.name === n)!.id
    expect(v.lists.find((l) => l.name === 'Done')!.cards.map((c) => c.number)).toEqual([2])
    expect(by(3).dueAt).toBe(new Date(2026, 10, 9).getTime())
    expect(by(1).labelIds).toEqual([label('Bug')])
    expect(by(3).labelIds).toEqual([label('UI')])
  })

  it('says a number or name needs a board', async () => {
    await makeBoard()
    expect(await callError('kanbini_manage_card', { action: 'update', id: '#1', patch: { title: 'x' } })).toMatch(/pass `boardId`/)
    expect(await callError('kanbini_manage_list', { action: 'update', id: 'To Do', patch: { name: 'x' } })).toMatch(/pass `boardId`/)
  })
})

describe('kanbini_batch', () => {
  it('builds lists, labels and cards in one call, using refs and new names', async () => {
    const { boardId, name } = await makeBoard(['Old'])
    const res = await call<{ changes: number; steps: Array<{ step: number; tool: string; action: string; id: string; ref?: string }> }>(
      'kanbini_batch',
      {
        boardId: name,
        steps: [
          { tool: 'manage_list', action: 'create', name: 'Sprint 4', ref: 's4' },
          { tool: 'manage_label', action: 'create', name: 'Perf', color: 'amber' },
          { tool: 'manage_card', action: 'create', listId: '$s4', title: 'Profile drags', labels: ['Perf'], ref: 'prof' },
          { tool: 'manage_card', action: 'create', listId: 'Sprint 4', title: 'Fix it', beforeId: '$prof' },
          { tool: 'manage_card', action: 'add_blocker', id: '$prof', blockerId: '#1' },
          { tool: 'manage_card', action: 'move', id: '#1', toListId: 'Done' },
          { tool: 'manage_comment', action: 'post', cardId: '$prof', body: 'Started' }
        ]
      }
    )
    expect(res.steps.map((s) => `${s.tool} ${s.action}`)).toEqual([
      'manage_list create',
      'manage_label create',
      'manage_card create',
      'manage_card create',
      'manage_card add_blocker',
      'manage_card move',
      'manage_comment post'
    ])
    expect(res.steps[0]).toMatchObject({ step: 1, ref: 's4' })
    const v = view(boardId)
    const sprint = v.lists.find((l) => l.name === 'Sprint 4')!
    expect(sprint.id).toBe(res.steps[0]!.id)
    expect(sprint.cards.map((c) => c.title)).toEqual(['Profile drags', 'Fix it'])
    expect(sprint.cards[0]!.labelIds).toEqual([v.labels.find((l) => l.name === 'Perf')!.id])
    expect(sprint.cards[0]!.blockedBy.map((b) => b.title)).toEqual(['Old'])
    expect(sprint.cards[0]!.comments.map((c) => c.body)).toEqual(['Started'])
    expect(v.lists.find((l) => l.name === 'Done')!.cards.map((c) => c.title)).toEqual(['Old'])

    // The whole batch is one Ctrl+Z.
    undoOne(channel.db, boardId)
    const after = view(boardId)
    expect(after.lists.map((l) => l.name)).toEqual(['To Do', 'Done'])
    expect(after.labels).toEqual([])
    expect(after.lists[0]!.cards.map((c) => c.title)).toEqual(['Old'])
  })

  it('changes nothing when a step fails in the app, and says which step', async () => {
    const { boardId, name } = await makeBoard()
    const before = JSON.stringify(view(boardId))
    const msg = await callError('kanbini_batch', {
      boardId: name,
      steps: [
        { tool: 'manage_card', action: 'update', id: '#1', patch: { title: 'Renamed' } },
        { tool: 'manage_card', action: 'archive', id: '#2', archived: true },
        { tool: 'manage_card', action: 'add_blocker', id: '#3', blockerId: '#3' }
      ]
    })
    expect(msg).toMatch(/^Step 3 \(manage_card add_blocker\) failed, so nothing was changed:/)
    expect(JSON.stringify(view(boardId))).toBe(before)
  })

  it('checks every step before changing anything', async () => {
    const { boardId, name } = await makeBoard()
    const before = JSON.stringify(view(boardId))
    expect(
      await callError('kanbini_batch', {
        boardId: name,
        steps: [
          { tool: 'manage_card', action: 'update', id: '#1', patch: { title: 'Renamed' } },
          { tool: 'manage_card', action: 'move', id: '#2', toListId: 'Doing' }
        ]
      })
    ).toMatch(/^Step 2 \(manage_card move\): No list named "Doing"/)
    expect(
      await callError('kanbini_batch', { boardId: name, steps: [{ tool: 'manage_card', action: 'archive', id: '#1', archive: true }] })
    ).toMatch(/^Step 1 \(manage_card archive\):[\s\S]*archive takes: id, boardId, archived/)
    expect(
      await callError('kanbini_batch', { boardId: name, steps: [{ tool: 'manage_card', action: 'update', id: '#1', patch: {}, ref: 'x' }] })
    ).toMatch(/manage_card update creates nothing/)
    expect(JSON.stringify(view(boardId))).toBe(before)
  })

  it('can make a whole new board, filled in, in one call', async () => {
    const res = await call<{ steps: Array<{ id: string }> }>('kanbini_batch', {
      steps: [
        { tool: 'manage_board', action: 'create', name: 'Launch plan', ref: 'b' },
        { tool: 'manage_list', action: 'create', boardId: '$b', name: 'Next' },
        { tool: 'manage_label', action: 'create', boardId: '$b', name: 'Web', color: 'blue' },
        { tool: 'manage_card', action: 'create', boardId: '$b', listId: 'Next', title: 'Landing page', labels: ['Web'] }
      ]
    })
    const v = view(res.steps[0]!.id)
    expect(v.board.name).toBe('Launch plan')
    expect(v.lists[0]!.cards.map((c) => [c.title, c.labelIds.length])).toEqual([['Landing page', 1]])
  })
})

describe('copy buttons (board card #11)', () => {
  it('creates a card with text buttons and shows them in both reads', async () => {
    const { boardId, name } = await makeBoard([])
    const { id } = await call<{ id: string }>('kanbini_manage_card', {
      action: 'create',
      boardId: name,
      listId: 'To Do',
      title: 'Post',
      copyButtons: [{ label: 'Copy caption', text: 'Line one\nLine two' }]
    })
    const buttons = getCardView(channel.db, id)!.copyButtons
    expect(buttons).toEqual([
      { id: expect.any(String), label: 'Copy caption', kind: 'text', text: 'Line one\nLine two' }
    ])
    const summary = await call<Summary>('kanbini_get_board', { boardId })
    expect(summary.lists[0]!.cards[0]).toMatchObject({ title: 'Post', copyButtons: 1 })
    const card = await call<{ copyButtons: unknown[] }>('kanbini_get_card', { id })
    expect(card.copyButtons).toEqual(buttons)
  })

  it('takes only text buttons on create, and a button needs text or files', async () => {
    const { name } = await makeBoard(['Card'])
    // A new card has no files yet: create's buttons are { label, text }.
    expect(
      await callError('kanbini_manage_card', {
        action: 'create', boardId: name, listId: 'To Do', title: 'x', copyButtons: [{ label: 'Images' }]
      })
    ).toMatch(/copyButtons/)
    const update = (copyButtons: unknown) =>
      callError('kanbini_manage_card', { action: 'update', boardId: name, id: '#1', patch: { copyButtons } })
    expect(await update([{ label: 'Both', text: 'x', files: ['a.png'] }])).toMatch(/`text` or `files`/)
    expect(await update([{ label: 'Neither' }])).toMatch(/`text` or `files`/)
  })

  it('names files by file name or id, keeps a button by id, and clears with []', async () => {
    const { name } = await makeBoard(['Gallery'])
    const one = await call<{ id: string }>('kanbini_add_attachment', {
      boardId: name, cardId: '#1', filename: 'one.txt', content: '1'
    })
    const two = await call<{ id: string }>('kanbini_add_attachment', {
      boardId: name, cardId: '#1', filename: 'Two.txt', content: '2'
    })
    await call('kanbini_manage_card', {
      action: 'update',
      boardId: name,
      id: '#1',
      patch: { copyButtons: [{ label: 'Both files', files: ['ONE.txt', two.id] }] }
    })
    const card = await call<{ id: string; copyButtons: Array<{ id: string }> }>('kanbini_get_card', {
      id: '#1',
      boardId: name
    })
    expect(card.copyButtons).toEqual([
      { id: expect.any(String), label: 'Both files', kind: 'files', attachmentIds: [one.id, two.id] }
    ])
    // Keep it (by id) and add a text one.
    const kept = card.copyButtons[0]!.id
    await call('kanbini_manage_card', {
      action: 'update',
      boardId: name,
      id: '#1',
      patch: { copyButtons: [{ id: kept, label: 'Both files', files: [one.id, two.id] }, { label: 'Note', text: 'hi' }] }
    })
    const after = getCardView(channel.db, card.id)!.copyButtons
    expect(after.map((b) => [b.id === kept, b.label])).toEqual([
      [true, 'Both files'],
      [false, 'Note']
    ])
    expect(
      await callError('kanbini_manage_card', {
        action: 'update', boardId: name, id: '#1', patch: { copyButtons: [{ label: 'x', files: ['three.txt'] }] }
      })
    ).toMatch(/no attachment "three.txt". Its files: "one.txt"/)
    await call('kanbini_manage_card', { action: 'update', boardId: name, id: '#1', patch: { copyButtons: [] } })
    expect(getCardView(channel.db, card.id)!.copyButtons).toEqual([])
  })
})

describe('fewer lookups: cards by title, checklist items by text', () => {
  it('takes a card by its exact title, any case, and names both when two share it', async () => {
    const { boardId, name } = await makeBoard(['Write docs', 'Ship', 'Ship'])
    await call('kanbini_manage_card', { action: 'move', boardId: name, id: 'write DOCS', toListId: 'Done' })
    expect(listCards(boardId, 'Done').map((c) => c.title)).toEqual(['Write docs'])
    // As a neighbour and as a blocker too.
    await call('kanbini_manage_card', { action: 'add_blocker', boardId: name, id: '#2', blockerId: 'Write docs' })
    expect(getCardView(channel.db, listCards(boardId, 'To Do')[0]!.id)!.blockedBy.map((r) => r.title)).toEqual([
      'Write docs'
    ])
    const err = await callError('kanbini_manage_card', { action: 'archive', boardId: name, id: 'Ship', archived: true })
    expect(err).toMatch(/2 cards on .* are titled "Ship" \(#2 in To Do, #3 in To Do\)/)
    expect(await callError('kanbini_manage_card', { action: 'archive', boardId: name, id: 'Nope', archived: true })).toMatch(
      /No card titled "Nope"/
    )
  })

  it('reads a card by title, with only its latest activity unless history is asked for', async () => {
    const { name } = await makeBoard(['Busy'])
    for (let i = 1; i <= 7; i++) {
      await call('kanbini_manage_card', { action: 'update', boardId: name, id: 'Busy', patch: { title: i === 7 ? 'Busy' : `Busy ${i}` } })
      if (i < 7) await call('kanbini_manage_card', { action: 'update', boardId: name, id: `Busy ${i}`, patch: { title: 'Busy' } })
    }
    type Read = { id: string; activities: Array<Record<string, unknown>>; olderActivity?: number }
    const card = await call<Read & Record<string, unknown>>('kanbini_get_card', { boardId: name, id: 'busy' })
    expect(card.activities).toHaveLength(5)
    expect(card.olderActivity).toBeGreaterThan(0)
    expect(Object.keys(card.activities[0]!)).toEqual(['type', 'data', 'createdAt'])
    expect(card).not.toHaveProperty('position')
    const full = await call<Read>('kanbini_get_card', { boardId: name, id: 'Busy', history: true })
    expect(full.activities.length).toBe(5 + card.olderActivity!)
    expect(full).not.toHaveProperty('olderActivity')
  })

  it('leaves internal attachment fields out of a card read', async () => {
    const { name } = await makeBoard(['Files'])
    await call('kanbini_add_attachment', { boardId: name, cardId: 'Files', filename: 'a.txt', content: 'x' })
    const card = await call<{ attachments: Array<Record<string, unknown>> }>('kanbini_get_card', { boardId: name, id: '#1' })
    expect(Object.keys(card.attachments[0]!).sort()).toEqual(['filename', 'id', 'mime', 'size'])
  })

  it('ticks a checklist item named by its text or place, without reading the card', async () => {
    const { boardId, name } = await makeBoard(['Release'])
    await call('kanbini_manage_checklist', { action: 'create', boardId: name, cardId: '#1', name: 'Steps', items: ['Build', 'Test', 'Ship'] })
    const tick = (args: Record<string, unknown>) =>
      call('kanbini_manage_checklist', { action: 'update_item', boardId: name, cardId: 'Release', completed: true, ...args })
    await tick({ item: 'test' })
    await tick({ position: 1 })
    const items = () => listCards(boardId, 'To Do')[0]!.checklists[0]!.items.map((i) => [i.text, i.completed])
    expect(items()).toEqual([['Build', true], ['Test', true], ['Ship', false]])
    // Rename it by its old text.
    await call('kanbini_manage_checklist', { action: 'update_item', boardId: name, cardId: '#1', item: 'Ship', text: 'Ship it' })
    expect(items()[2]).toEqual(['Ship it', false])

    // With two checklists, a place needs the checklist's name; text still works.
    await call('kanbini_manage_checklist', { action: 'create', boardId: name, cardId: '#1', name: 'After', items: ['Tell people'] })
    expect(await callError('kanbini_manage_checklist', { action: 'update_item', boardId: name, cardId: '#1', position: 1, completed: true })).toMatch(
      /2 checklists, so a position needs `checklist`/
    )
    await tick({ checklist: 'after', position: 1 })
    expect(listCards(boardId, 'To Do')[0]!.checklists[1]!.items[0]!.completed).toBe(true)
    expect(await callError('kanbini_manage_checklist', { action: 'update_item', boardId: name, cardId: '#1', item: 'Deploy', completed: true })).toMatch(
      /No checklist item "Deploy" on "Release". Its items: "Build", "Test", "Ship it", "Tell people"/
    )
    expect(
      await callError('kanbini_manage_checklist', { action: 'update_item', boardId: name, cardId: '#1', completed: true })
    ).toMatch(/by its `id`, or by `cardId` plus its text/)
  })
})
