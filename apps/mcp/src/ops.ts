import { z } from 'zod'
import {
  ACCENT_NAMES,
  AUTO_CARD_LIMIT,
  AUTO_CARD_LIMIT_ABOVE,
  MAX_COPY_BUTTONS,
  MAX_COPY_BUTTON_FILES,
  MAX_COPY_BUTTON_LABEL,
  MAX_COPY_BUTTON_TEXT,
  MAX_VISIBLE_CARD_LIMIT,
  decodeEscapedWhitespace,
  newId,
  resolveAccentColor,
  zListSortMode,
  type CopyButton,
  type Mutation
} from '@kanbini/shared'
import { findChecklistItem, isBatchRef, looksLikeId, type Resolver } from './refs.js'
import { parseLocalDate } from './summary.js'

// Every write as data. The tools are grouped by the thing they change
// (Glama's tool-definition score, board card #13: 42 single-purpose tools
// became one `kanbini_manage_<thing>` per thing with an `action`), and
// each action is an op: its own arguments (a zod shape, checked strictly
// once the action is known) and `build`, which turns them into the app's
// mutations. kanbini_batch runs any number of ops as one change (one
// transaction, one Ctrl+Z); a step is `{ tool, action, ...the same
// arguments }`, so learning a tool teaches its batch steps too.
//
// `build` mints the ids of whatever it creates (the app takes a
// caller-chosen id on every create), which is what lets a later step in
// the same batch use them: `ref: "x"` on a create step, `"$x"` after.

export interface Built {
  mutations: Mutation[]
  /** Which mutation's result the tool reports ({ id, boardId }). */
  primary: number
}

export interface OpSpec {
  /** Tool the op belongs to, without `kanbini_` (e.g. "manage_card"). */
  tool: string
  /** The tool's `action` that runs it (e.g. "create"). */
  action: string
  shape: z.ZodRawShape
  /** Makes something a later batch step can point at with `ref`. */
  creates?: boolean
  build(args: Record<string, unknown>, r: Resolver, ref?: string): Promise<Built>
}

function op<S extends z.ZodRawShape>(spec: {
  tool: string
  action: string
  shape: S
  creates?: boolean
  build(args: z.infer<z.ZodObject<S>>, r: Resolver, ref?: string): Promise<Built>
}): OpSpec {
  return spec as unknown as OpSpec
}

const one = (m: Mutation): Built => ({ mutations: [m], primary: 0 })

// ─── shared argument pieces ──────────────────────────────────────

const zBoardRef = z
  .string()
  .optional()
  .describe(
    'Board id or name; needed for a card #number or title, or a list / label name'
  )
const zColorInput = z
  .string()
  .min(1)
  .max(32)
  // The palette names are listed once, in the tool descriptions (PALETTE_HINT).
  .describe('A palette name (see the description) or a CSS colour')
const zPriority = z.enum(['low', 'medium', 'high', 'urgent'])
const zRepeat = z
  .object({
    unit: z.enum(['day', 'week', 'month', 'year']),
    every: z.number().int().min(1).max(99)
  })
  .describe("e.g. { unit: 'week', every: 2 }: completing the card adds the next one")
const zDate = z.string().describe('Local calendar day, YYYY-MM-DD')

const color = (c: string) => resolveAccentColor(c)

/** A `due` day (YYYY-MM-DD, null clears) as the app's local-midnight
 *  epoch ms. The AI only ever passes days: one way, half the schema. */
const dueOf = (due: string | null | undefined): number | null | undefined =>
  due === undefined ? undefined : due === null ? null : parseLocalDate(due)

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>

// ─── boards ──────────────────────────────────────────────────────

const boardPatch = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  color: zColorInput.nullable().optional(),
  pinned: z.boolean().optional()
})

const BOARD_OPS = [
  op({
    tool: 'manage_board',
    action: 'create',
    creates: true,
    shape: { name: z.string().min(1), description: z.string().optional() },
    async build({ name, description }, r, ref) {
      const id = newId()
      r.defineRef(ref, id)
      r.noteBoard(id)
      return one({ type: 'board.create', id, name, ...defined({ description }) })
    }
  }),
  op({
    tool: 'manage_board',
    action: 'update',
    shape: { id: z.string(), patch: boardPatch },
    async build({ id, patch }, r) {
      return one({
        type: 'board.update',
        id: (await r.board(id))!,
        patch: {
          ...patch,
          ...(typeof patch.color === 'string' ? { color: color(patch.color) } : {})
        }
      })
    }
  }),
  op({
    tool: 'manage_board',
    action: 'archive',
    shape: { id: z.string(), archived: z.boolean() },
    async build({ id, archived }, r) {
      return one({ type: 'board.update', id: (await r.board(id))!, patch: { archived } })
    }
  }),
  op({
    tool: 'delete',
    action: 'board',
    shape: { id: z.string() },
    async build({ id }, r) {
      return one({ type: 'board.delete', id: (await r.board(id))! })
    }
  })
]

// ─── lists ───────────────────────────────────────────────────────

const listPatch = z.object({
  name: z.string().min(1).optional(),
  color: zColorInput.nullable().optional(),
  wipLimit: z.number().int().positive().max(999).nullable().optional(),
  sortMode: z.enum(['manual', ...zListSortMode.options]).optional(),
  onEnter: z.enum(['complete', 'uncomplete']).nullable().optional(),
  cardDensity: z.enum(['full', 'compact']).optional(),
  visibleCardLimit: z.number().int().min(0).max(MAX_VISIBLE_CARD_LIMIT).nullable().optional()
})

const LIST_OPS = [
  op({
    tool: 'manage_list',
    action: 'create',
    creates: true,
    shape: { boardId: z.string(), name: z.string().min(1) },
    async build({ boardId, name }, r, ref) {
      const board = (await r.board(boardId))!
      const id = newId()
      r.defineRef(ref, id)
      r.noteList(board, name, id)
      return one({ type: 'list.create', id, boardId: board, name })
    }
  }),
  op({
    tool: 'manage_list',
    action: 'update',
    shape: { id: z.string(), boardId: zBoardRef, patch: listPatch },
    async build({ id, boardId, patch }, r) {
      const { color: c, sortMode, onEnter, cardDensity, ...rest } = patch
      return one({
        type: 'list.update',
        id: await r.list(id, boardId),
        patch: {
          ...rest,
          ...(c !== undefined ? { color: c === null ? null : color(c) } : {}),
          ...(sortMode !== undefined ? { sortMode: sortMode === 'manual' ? null : sortMode } : {}),
          ...(onEnter !== undefined ? { onEnter: onEnter === null ? null : { kind: onEnter } } : {}),
          // "full" is the stored null; spelled out for the AI so it never
          // has to know the column's null convention.
          ...(cardDensity !== undefined
            ? { cardDensity: cardDensity === 'full' ? null : cardDensity }
            : {})
        }
      })
    }
  }),
  op({
    tool: 'manage_list',
    action: 'move',
    shape: {
      id: z.string(),
      boardId: zBoardRef,
      beforeId: z.string().nullable().optional(),
      afterId: z.string().nullable().optional()
    },
    async build({ id, boardId, beforeId, afterId }, r) {
      return one({
        type: 'list.move',
        id: await r.list(id, boardId),
        beforeId: beforeId ? await r.list(beforeId, boardId) : null,
        afterId: afterId ? await r.list(afterId, boardId) : null
      })
    }
  }),
  op({
    tool: 'manage_list',
    action: 'archive',
    shape: { id: z.string(), boardId: zBoardRef, archived: z.boolean() },
    async build({ id, boardId, archived }, r) {
      return one({ type: 'list.update', id: await r.list(id, boardId), patch: { closed: archived } })
    }
  }),
  op({
    tool: 'delete',
    action: 'list',
    shape: { id: z.string(), boardId: zBoardRef },
    async build({ id, boardId }, r) {
      return one({ type: 'list.delete', id: await r.list(id, boardId) })
    }
  })
]

// ─── cards ───────────────────────────────────────────────────────

const zChecklistsInput = z
  .array(
    z.object({
      name: z.string().min(1),
      items: z.array(z.string().min(1)).max(200).optional()
    })
  )
  .max(20)

// Copy buttons (board card #11): what the AI passes. The app stores
// { id, label, kind, text | attachmentIds }; here a button is { label,
// text } or { label, files }, files named by attachment id or file name,
// and `id` only to keep an existing button.
const zCopyButtonInput = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Keeps an existing button (its id); omit for a new one'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(MAX_COPY_BUTTON_LABEL)
    .describe('Button text'),
  text: z
    .string()
    .min(1)
    .max(MAX_COPY_BUTTON_TEXT)
    .optional()
    .describe('Text it copies'),
  files: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_COPY_BUTTON_FILES)
    .optional()
    .describe('Attachments it copies (ids or file names)')
})
const zCopyButtonsInput = z.array(zCopyButtonInput).max(MAX_COPY_BUTTONS)
type CopyButtonInput = z.infer<typeof zCopyButtonInput>
/** A new card has no files yet, so create takes text buttons only (and
 *  a lighter schema, since manage_card loads on most writes). */
const zTextButtonsInput = z
  .array(
    z.object({
      label: zCopyButtonInput.shape.label,
      text: z.string().min(1).max(MAX_COPY_BUTTON_TEXT)
    })
  )
  .max(MAX_COPY_BUTTONS)

/** The stored form of the AI's buttons; files resolve against the card's
 *  own attachments. */
async function copyButtonsOf(
  input: CopyButtonInput[],
  cardId: string,
  r: Resolver
): Promise<CopyButton[]> {
  let files: { id: string; filename: string }[] | null = null
  const out: CopyButton[] = []
  for (const [i, b] of input.entries()) {
    const where = `Copy button ${i + 1} ("${b.label}")`
    if ((b.text === undefined) === (b.files === undefined)) {
      throw new Error(`${where}: give it \`text\` or \`files\`, one of the two.`)
    }
    const id = b.id ?? newId()
    if (b.text !== undefined) {
      out.push({ id, label: b.label, kind: 'text', text: b.text })
      continue
    }
    if (!files) {
      const card = await r.cardView(cardId)
      if (!card) throw new Error(`There is no card ${cardId}.`)
      files = card.attachments.map((a) => ({ id: a.id, filename: a.filename }))
    }
    const have = files
    const attachmentIds = b.files!.map((ref) => {
      const byId = have.find((a) => a.id === ref.trim())
      if (byId) return byId.id
      const named = have.filter((a) => a.filename.toLowerCase() === ref.trim().toLowerCase())
      if (named.length === 1) return named[0]!.id
      if (named.length > 1) {
        throw new Error(
          `${where}: the card has ${named.length} files named "${ref}"; pass ids: ` +
            named.map((a) => a.id).join(', ')
        )
      }
      throw new Error(
        `${where}: the card has no attachment "${ref}". Its files: ` +
          (have.length > 0 ? have.map((a) => `"${a.filename}" (${a.id})`).join(', ') : 'none') +
          '.'
      )
    })
    out.push({ id, label: b.label, kind: 'files', attachmentIds: [...new Set(attachmentIds)] })
  }
  return out
}

/** checklist.create + one checklistItem.create per item. */
function checklistMutations(cardId: string, name: string, items: string[] = []): Mutation[] {
  const checklistId = newId()
  return [
    { type: 'checklist.create', id: checklistId, cardId, name },
    ...items.map((text): Mutation => ({ type: 'checklistItem.create', id: newId(), checklistId, text }))
  ]
}

const cardPatch = z.object({
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  due: zDate.nullable().optional(),
  completed: z.boolean().optional(),
  coverAttachmentId: z.string().nullable().optional(),
  priority: zPriority.nullable().optional(),
  collapsed: z.boolean().nullable().optional(),
  repeat: zRepeat.nullable().optional(),
  copyButtons: zCopyButtonsInput.nullable().optional()
})

const CARD_OPS = [
  op({
    tool: 'manage_card',
    action: 'create',
    creates: true,
    shape: {
      listId: z.string(),
      boardId: zBoardRef,
      title: z.string().min(1),
      description: z.string().optional(),
      due: zDate.optional(),
      priority: zPriority.optional(),
      labels: z.array(z.string()).optional(),
      checklists: zChecklistsInput.optional(),
      repeat: zRepeat.optional(),
      completed: z.boolean().optional(),
      copyButtons: zTextButtonsInput.optional(),
      beforeId: z.string().nullable().optional(),
      afterId: z.string().nullable().optional()
    },
    async build(a, r, ref) {
      const listId = await r.list(a.listId, a.boardId)
      const id = newId()
      r.defineRef(ref, id)
      const mutations: Mutation[] = [
        { type: 'card.create', id, listId, title: a.title, ...(a.priority ? { priority: a.priority } : {}) }
      ]
      const patch = defined({
        description: a.description !== undefined ? decodeEscapedWhitespace(a.description) : undefined,
        dueAt: dueOf(a.due) ?? undefined,
        repeat: a.repeat,
        completed: a.completed,
        copyButtons: a.copyButtons?.map(
          (b): CopyButton => ({ id: newId(), label: b.label, kind: 'text', text: b.text })
        )
      })
      if (Object.keys(patch).length > 0) mutations.push({ type: 'card.update', id, patch })
      const labelIds = a.labels ? await Promise.all(a.labels.map((l) => r.label(l, a.boardId))) : []
      r.noteCardLabels(id, labelIds)
      if (labelIds.length > 0) mutations.push({ type: 'card.setLabels', id, labelIds })
      for (const cl of a.checklists ?? []) mutations.push(...checklistMutations(id, cl.name, cl.items))
      if (a.beforeId || a.afterId) {
        mutations.push({
          type: 'card.move',
          id,
          toListId: listId,
          beforeId: a.beforeId ? await r.card(a.beforeId, a.boardId) : null,
          afterId: a.afterId ? await r.card(a.afterId, a.boardId) : null
        })
      }
      return { mutations, primary: 0 }
    }
  }),
  op({
    tool: 'manage_card',
    action: 'update',
    shape: { id: z.string(), boardId: zBoardRef, patch: cardPatch },
    async build({ id, boardId, patch }, r) {
      const { due, copyButtons, ...rest } = patch
      const dueAt = dueOf(due)
      const cardId = await r.card(id, boardId)
      return one({
        type: 'card.update',
        id: cardId,
        patch: {
          ...rest,
          ...(dueAt !== undefined ? { dueAt } : {}),
          ...(copyButtons !== undefined
            ? { copyButtons: copyButtons === null ? null : await copyButtonsOf(copyButtons, cardId, r) }
            : {}),
          // Decode a description sent with literal "\n" escapes instead of
          // real line breaks (see decodeEscapedWhitespace).
          ...(typeof rest.description === 'string'
            ? { description: decodeEscapedWhitespace(rest.description) }
            : {})
        }
      })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'move',
    shape: {
      id: z.string(),
      boardId: zBoardRef,
      toListId: z.string(),
      toBoardId: z.string().optional(),
      beforeId: z.string().nullable().optional(),
      afterId: z.string().nullable().optional()
    },
    async build({ id, boardId, toListId, toBoardId, beforeId, afterId }, r) {
      const target = toBoardId ?? boardId
      return one({
        type: 'card.move',
        id: await r.card(id, boardId),
        toListId: await r.list(toListId, target),
        beforeId: beforeId ? await r.card(beforeId, target) : null,
        afterId: afterId ? await r.card(afterId, target) : null
      })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'copy',
    creates: true,
    shape: {
      id: z.string(),
      boardId: zBoardRef,
      toListId: z.string(),
      toBoardId: z.string().optional(),
      title: z.string().min(1).optional(),
      beforeId: z.string().nullable().optional(),
      afterId: z.string().nullable().optional()
    },
    async build({ id, boardId, toListId, toBoardId, title, beforeId, afterId }, r, ref) {
      const target = toBoardId ?? boardId
      const newCardId = newId()
      r.defineRef(ref, newCardId)
      return one({
        type: 'card.copy',
        id: await r.card(id, boardId),
        newId: newCardId,
        toListId: await r.list(toListId, target),
        ...(title !== undefined ? { title } : {}),
        beforeId: beforeId ? await r.card(beforeId, target) : null,
        afterId: afterId ? await r.card(afterId, target) : null
      })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'archive',
    shape: { id: z.string(), boardId: zBoardRef, archived: z.boolean() },
    async build({ id, boardId, archived }, r) {
      return one({ type: 'card.update', id: await r.card(id, boardId), patch: { archived } })
    }
  }),
  op({
    tool: 'delete',
    action: 'card',
    shape: { id: z.string(), boardId: zBoardRef },
    async build({ id, boardId }, r) {
      return one({ type: 'card.delete', id: await r.card(id, boardId) })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'set_labels',
    shape: {
      id: z.string(),
      boardId: zBoardRef,
      labelIds: z.array(z.string()),
      mode: z.enum(['replace', 'add', 'remove']).optional()
    },
    async build({ id, boardId, labelIds, mode }, r) {
      const cardId = await r.card(id, boardId)
      const needsBoard = labelIds.some((l) => !looksLikeId(l) && !isBatchRef(l))
      const board = boardId ?? (needsBoard ? await r.boardOfCard(cardId) : undefined)
      const ids = await Promise.all(labelIds.map((l) => r.label(l, board)))
      let next = ids
      if (mode === 'add' || mode === 'remove') {
        const current = await r.cardLabels(cardId)
        next =
          mode === 'add'
            ? [...current, ...ids.filter((x) => !current.includes(x))]
            : current.filter((x) => !ids.includes(x))
      }
      r.noteCardLabels(cardId, next)
      return one({ type: 'card.setLabels', id: cardId, labelIds: next })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'add_blocker',
    shape: { id: z.string(), blockerId: z.string(), boardId: zBoardRef },
    async build({ id, blockerId, boardId }, r) {
      return one({
        type: 'card.addBlocker',
        id: await r.card(id, boardId),
        blockerId: await r.card(blockerId, boardId)
      })
    }
  }),
  op({
    tool: 'manage_card',
    action: 'remove_blocker',
    shape: { id: z.string(), blockerId: z.string(), boardId: zBoardRef },
    async build({ id, blockerId, boardId }, r) {
      return one({
        type: 'card.removeBlocker',
        id: await r.card(id, boardId),
        blockerId: await r.card(blockerId, boardId)
      })
    }
  })
]

// ─── comments ────────────────────────────────────────────────────

const COMMENT_OPS = [
  op({
    tool: 'manage_comment',
    action: 'post',
    creates: true,
    shape: { cardId: z.string(), boardId: zBoardRef, body: z.string().min(1) },
    async build({ cardId, boardId, body }, r, ref) {
      const id = newId()
      r.defineRef(ref, id)
      return one({
        type: 'comment.create',
        id,
        cardId: await r.card(cardId, boardId),
        // Recover line breaks if the client sent literal "\n" escapes.
        body: decodeEscapedWhitespace(body),
        author: 'ai'
      })
    }
  }),
  op({
    tool: 'manage_comment',
    action: 'update',
    shape: { id: z.string(), body: z.string().min(1) },
    async build({ id, body }, r) {
      return one({ type: 'comment.update', id: r.id(id), patch: { body: decodeEscapedWhitespace(body) } })
    }
  }),
  op({
    tool: 'delete',
    action: 'comment',
    shape: { id: z.string() },
    async build({ id }, r) {
      return one({ type: 'comment.delete', id: r.id(id) })
    }
  })
]

// ─── checklists ──────────────────────────────────────────────────

const CHECKLIST_OPS = [
  op({
    tool: 'manage_checklist',
    action: 'create',
    creates: true,
    shape: {
      cardId: z.string(),
      boardId: zBoardRef,
      name: z.string().min(1),
      items: z.array(z.string().min(1)).max(200).optional()
    },
    async build({ cardId, boardId, name, items }, r, ref) {
      const mutations = checklistMutations(await r.card(cardId, boardId), name, items)
      r.defineRef(ref, (mutations[0] as { id: string }).id)
      return { mutations, primary: 0 }
    }
  }),
  op({
    tool: 'manage_checklist',
    action: 'rename',
    shape: { id: z.string(), name: z.string().min(1) },
    async build({ id, name }, r) {
      return one({ type: 'checklist.update', id: r.id(id), patch: { name } })
    }
  }),
  op({
    tool: 'delete',
    action: 'checklist',
    shape: { id: z.string() },
    async build({ id }, r) {
      return one({ type: 'checklist.delete', id: r.id(id) })
    }
  }),
  op({
    tool: 'manage_checklist',
    action: 'add_item',
    creates: true,
    shape: { checklistId: z.string(), text: z.string().min(1) },
    async build({ checklistId, text }, r, ref) {
      const id = newId()
      r.defineRef(ref, id)
      return one({ type: 'checklistItem.create', id, checklistId: r.id(checklistId), text })
    }
  }),
  op({
    tool: 'manage_checklist',
    action: 'update_item',
    shape: {
      id: z.string().optional(),
      cardId: z.string().optional(),
      boardId: zBoardRef,
      checklist: z.string().optional(),
      item: z.string().min(1).optional(),
      position: z.number().int().positive().max(1000).optional(),
      text: z.string().min(1).optional(),
      completed: z.boolean().optional()
    },
    async build({ id, cardId, boardId, checklist, item, position, text, completed }, r) {
      if (text === undefined && completed === undefined) {
        throw new Error('Pass `text`, `completed`, or both.')
      }
      const patch = defined({ text, completed })
      if (id !== undefined) {
        if (cardId !== undefined || item !== undefined || position !== undefined) {
          throw new Error('Name the item by its `id`, or by `cardId` + `item` / `position`, not both.')
        }
        return one({ type: 'checklistItem.update', id: r.id(id), patch })
      }
      if (cardId === undefined || (item === undefined) === (position === undefined)) {
        throw new Error(
          'Name the item by its `id`, or by `cardId` plus its text (`item`) or its place (`position`).'
        )
      }
      const card = await r.cardView(await r.card(cardId, boardId))
      if (!card) throw new Error(`There is no card ${cardId}.`)
      return one({
        type: 'checklistItem.update',
        id: findChecklistItem(card, position ?? item!, checklist),
        patch
      })
    }
  }),
  op({
    tool: 'manage_checklist',
    action: 'move_item',
    shape: {
      id: z.string(),
      toChecklistId: z.string(),
      beforeId: z.string().nullable().optional(),
      afterId: z.string().nullable().optional()
    },
    async build({ id, toChecklistId, beforeId, afterId }, r) {
      return one({
        type: 'checklistItem.move',
        id: r.id(id),
        toChecklistId: r.id(toChecklistId),
        beforeId: beforeId ? r.id(beforeId) : null,
        afterId: afterId ? r.id(afterId) : null
      })
    }
  }),
  op({
    tool: 'delete',
    action: 'checklist_item',
    shape: { id: z.string() },
    async build({ id }, r) {
      return one({ type: 'checklistItem.delete', id: r.id(id) })
    }
  })
]

// ─── labels ──────────────────────────────────────────────────────

const LABEL_OPS = [
  op({
    tool: 'manage_label',
    action: 'create',
    creates: true,
    shape: { boardId: z.string(), name: z.string().min(1), color: zColorInput },
    async build({ boardId, name, color: c }, r, ref) {
      const board = (await r.board(boardId))!
      const id = newId()
      r.defineRef(ref, id)
      r.noteLabel(board, name, id)
      return one({ type: 'label.create', id, boardId: board, name, color: color(c) })
    }
  }),
  op({
    tool: 'manage_label',
    action: 'update',
    shape: {
      id: z.string(),
      boardId: zBoardRef,
      patch: z.object({ name: z.string().min(1).optional(), color: zColorInput.optional() })
    },
    async build({ id, boardId, patch }, r) {
      return one({
        type: 'label.update',
        id: await r.label(id, boardId),
        patch: { ...patch, ...(patch.color !== undefined ? { color: color(patch.color) } : {}) }
      })
    }
  }),
  op({
    tool: 'delete',
    action: 'label',
    shape: { id: z.string(), boardId: zBoardRef },
    async build({ id, boardId }, r) {
      return one({ type: 'label.delete', id: await r.label(id, boardId) })
    }
  })
]

/** Every op that turns into plain mutations (so it can ride a batch).
 *  Attachments aren't here: they move files, so kanbini_add_attachment and
 *  kanbini_delete's `attachment` have their own handling in index.ts and
 *  can't be batch steps. Deletes are their own tool (kanbini_delete) so a
 *  client can let the AI change things freely and still ask before it
 *  deletes anything. */
export const OPS: OpSpec[] = [
  ...CARD_OPS,
  ...LIST_OPS,
  ...BOARD_OPS,
  ...CHECKLIST_OPS,
  ...COMMENT_OPS,
  ...LABEL_OPS
]

export const opFor = (tool: string, action: string): OpSpec | undefined =>
  OPS.find((o) => o.tool === tool && o.action === action)

// ─── the grouped tools ───────────────────────────────────────────
// What the AI sees: per tool, a description that lists every action and
// a merged argument list (every argument any action takes, optional,
// each saying which actions use it). The handler then checks the
// arguments against the chosen action's own shape, strictly.

export const CARD_REF_HINT =
  'A card is given by its id, its number (`#142`, as shown on the card) or its exact title; a ' +
  'number or title needs `boardId` (the id or name of its board).'
const LIST_REF_HINT = 'A list is given by its id, or by its exact name with `boardId`.'
export const PALETTE_HINT =
  `Colours: a palette name (${ACCENT_NAMES.join(', ')}) matches the app's swatch picker.`
const UNDO_HINT = 'Every change can be undone by the user in the app (Ctrl+Z).'

export interface ToolGroup {
  /** Tool name without `kanbini_`. */
  tool: string
  /** The argument that picks the op: `action`, or `what` for delete. */
  key: 'action' | 'what'
  title: string
  description: string
  /** Every argument any action takes, all optional, plus the key. */
  inputSchema: z.ZodRawShape
  /** Deletes something for good. */
  destructive: boolean
}

const actionEnum = (tool: string, extra: string[] = []) =>
  z.enum([...OPS.filter((o) => o.tool === tool).map((o) => o.action), ...extra] as [
    string,
    ...string[]
  ])

const uses = (actions: string) => ` (${actions})`

export const TOOL_GROUPS: ToolGroup[] = [
  {
    tool: 'manage_card',
    key: 'action',
    title: 'Create, change or move a card',
    destructive: false,
    description:
      'One card, chosen with `action`; returns { id, boardId } (of the copy, for copy). ' +
      CARD_REF_HINT +
      ' Name things directly (a card by #number or title, a list by name): no need to read the ' +
      'board or search first.' +
      '\n- create: card `title` in `listId`, all in one call: `description` (Markdown), `due` ' +
      '(YYYY-MM-DD), `priority`, `labels` (names or ids), `checklists` ([{ name, items }]), ' +
      '`repeat`, `completed`, text `copyButtons`. Goes last unless `beforeId` / `afterId`.' +
      '\n- update: change card `id` through `patch` (omit what stays, null clears).' +
      '\n- move: card `id` to `toListId`, on any board (`toBoardId` when naming a list there). ' +
      '`beforeId` = the card that ends up directly ABOVE it (to put X under Y, pass beforeId: Y), ' +
      '`afterId` = BELOW; none = the end. On another board it gets that board\'s next number and ' +
      'its labels follow by name.' +
      '\n- copy: copy card `id` to `toListId` (optional new `title`) with its content, labels, ' +
      'checklists and attachments; placed like move.' +
      "\n- archive: `archived: true` hides card `id` (restorable from the board's pencil menu > " +
      'Archived...), false restores it. Prefer it to kanbini_delete.' +
      '\n- set_labels: `labelIds` (names or ids) with `mode` "replace" (default; [] clears), ' +
      '"add" or "remove". Make missing labels with kanbini_manage_label.' +
      '\n- add_blocker: card `id` waits on card `blockerId` (any board; loops are refused) until ' +
      'that one is completed or archived.' +
      '\n- remove_blocker: card `id` stops waiting on `blockerId`.' +
      '\nCopy buttons are one-click copies on the card for what the user pastes elsewhere: ' +
      "{ label, text }, or { label, files: [this card's attachment ids or file names] } (files on " +
      'Windows; elsewhere one image). `patch.copyButtons` replaces the whole list: pass existing ' +
      'ones back with their `id` (from kanbini_get_card) to keep them; [] removes all.' +
      '\nList WIP limits are advisory: check the count before adding. ' +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_card').describe('What to do; see the description'),
      id: z.string().optional().describe('The card: id, #number or title' + uses('every action but create')),
      boardId: zBoardRef,
      listId: z.string().optional().describe('The list: id or name' + uses('create')),
      title: z.string().min(1).optional().describe('Card title' + uses('create, copy')),
      description: z.string().optional().describe('Markdown' + uses('create')),
      due: zDate.optional().describe('YYYY-MM-DD' + uses('create')),
      priority: zPriority.optional().describe(uses('create').trim()),
      labels: z.array(z.string()).optional().describe('Label names or ids' + uses('create')),
      checklists: zChecklistsInput.optional().describe('[{ name, items }]' + uses('create')),
      repeat: zRepeat.optional(),
      completed: z.boolean().optional().describe(uses('create').trim()),
      copyButtons: zTextButtonsInput.optional().describe('[{ label, text }]' + uses('create')),
      patch: cardPatch
        .optional()
        .describe(
          'update only: title, description, due (YYYY-MM-DD), completed, priority, ' +
            'coverAttachmentId (an attachment shown as its banner), repeat, collapsed (display ' +
            "only: true compact, false full, null the list's; only when asked), copyButtons. " +
            'null clears.'
        ),
      toListId: z.string().optional().describe('Destination list: id or name' + uses('move, copy')),
      toBoardId: z.string().optional().describe("toListId's board, if another" + uses('move, copy')),
      beforeId: z.string().nullable().optional().describe('Card directly ABOVE it' + uses('create, move, copy')),
      afterId: z.string().nullable().optional().describe('Card directly BELOW it' + uses('create, move, copy')),
      archived: z.boolean().optional().describe('true archives, false restores' + uses('archive')),
      labelIds: z.array(z.string()).optional().describe('Label names or ids' + uses('set_labels')),
      mode: z.enum(['replace', 'add', 'remove']).optional().describe(uses('set_labels').trim()),
      blockerId: z.string().optional().describe('The card it waits on: id, #number or title' + uses('add_blocker, remove_blocker'))
    }
  },
  {
    tool: 'manage_list',
    key: 'action',
    title: 'Create, change or reorder a list',
    destructive: false,
    description:
      'Make or change one list (column) of a board, chosen with `action`. Returns { id, boardId }. ' +
      LIST_REF_HINT +
      '\n- create: a list named `name` at the right end of board `boardId`.' +
      '\n- update: change list `id` through `patch`: name; color (null clears); wipLimit (a ' +
      'positive cap the app shows and enforces for drags but NOT for your writes, null removes ' +
      'it); sortMode ("manual", "created-asc"/"-desc", "added-asc"/"-desc" = when the card entered ' +
      'the list, "due-asc", "title-asc"/"-desc", "priority-desc"; back to "manual" keeps the sorted ' +
      'order); onEnter ("complete" or "uncomplete" a card moved in from another list, null ' +
      'removes); cardDensity ("compact" or "full"); visibleCardLimit (show at most 1-1000 cards, ' +
      `0 = all, null = the app shortens a list over ${AUTO_CARD_LIMIT_ABOVE} cards to ` +
      `${AUTO_CARD_LIMIT}). cardDensity and visibleCardLimit only change the display: reads still ` +
      'return every card. Change them only when asked.' +
      '\n- move: put list `id` between neighbours: `beforeId` is the list that ends up directly to ' +
      'its LEFT, `afterId` to its RIGHT; one is enough, none = far right.' +
      '\n- archive: `archived: true` hides list `id` with its cards (restorable from the board\'s ' +
      'pencil menu > Archived...), false restores it. Prefer this to deleting (kanbini_delete).' +
      '\n' +
      PALETTE_HINT +
      ' ' +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_list').describe('What to do; see the list in the description.'),
      id: z.string().optional().describe('The list: id, or name with boardId' + uses('every action but create')),
      boardId: z
        .string()
        .optional()
        .describe("The board's id or exact name; required for create and for lists given by name"),
      name: z.string().min(1).optional().describe('List name' + uses('create')),
      patch: listPatch
        .optional()
        .describe(
          'update only: name, color, wipLimit, sortMode, onEnter, cardDensity, visibleCardLimit ' +
            '(see the description)'
        ),
      beforeId: z.string().nullable().optional().describe('List that ends up directly LEFT of it' + uses('move')),
      afterId: z.string().nullable().optional().describe('List that ends up directly RIGHT of it' + uses('move')),
      archived: z.boolean().optional().describe('true archives, false restores' + uses('archive'))
    }
  },
  {
    tool: 'manage_board',
    key: 'action',
    title: 'Create or change a board',
    destructive: false,
    description:
      'Make or change one board, chosen with `action`. Returns { id, boardId }, both the ' +
      "board's id. `id` is a board's id or exact name." +
      '\n- create: an empty board named `name` (optional `description`, shown on the home ' +
      'screen). Add lists with kanbini_manage_list, or build it all in one kanbini_batch.' +
      '\n- update: change board `id` through `patch`: name, description (null clears), color (the ' +
      'accent, null clears), pinned (favourite on the home screen).' +
      '\n- archive: `archived: true` hides board `id` from the home screen (reachable with "Show ' +
      'archived"; kanbini_list_boards still returns it, flagged), false restores it. Prefer this ' +
      'to deleting (kanbini_delete).' +
      '\n' +
      PALETTE_HINT +
      ' ' +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_board').describe('What to do; see the list in the description.'),
      id: z.string().optional().describe('The board: id or exact name' + uses('update, archive')),
      name: z.string().min(1).optional().describe('Board name' + uses('create')),
      description: z.string().optional().describe('Short blurb for the home screen' + uses('create')),
      patch: boardPatch.optional().describe('update only: name, description, color, pinned'),
      archived: z.boolean().optional().describe('true archives, false restores' + uses('archive'))
    }
  },
  {
    tool: 'manage_checklist',
    key: 'action',
    title: "Change a card's checklists and their items",
    destructive: false,
    description:
      "Make or change a card's checklists and their items, chosen with `action`. Checklist and " +
      'item ids come from the `checklists` of kanbini_get_card. Returns { id, boardId } of the ' +
      'checklist or item.' +
      '\n- create: a checklist named `name` on card `cardId`, with its `items` (texts, in order) in ' +
      'the same call.' +
      '\n- rename: give checklist `id` a new `name`.' +
      '\n- add_item: append an item with `text` to checklist `checklistId` (to add several at ' +
      'once, use kanbini_batch).' +
      '\n- update_item: change an item: its `text`, and/or tick it with `completed` (true done, ' +
      'false open). Name the item by `id`, or by `cardId` (+ `boardId`) with the item\'s text as ' +
      '`item` or its place as `position` (1 = first); add `checklist` (its name) when the card ' +
      'has several. No need to read the card first.' +
      '\n- move_item: move item `id` into checklist `toChecklistId` (same or another card); ' +
      '`beforeId` is the item that ends up directly ABOVE it, `afterId` BELOW; none = the end.' +
      '\nTo remove a checklist or an item, use kanbini_delete. ' +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_checklist').describe('What to do; see the list in the description.'),
      id: z
        .string()
        .optional()
        .describe(
          'The checklist (rename) or the item (update_item, move_item), by id'
        ),
      cardId: z
        .string()
        .optional()
        .describe('The card: id, #number or title (with boardId)' + uses('create, update_item')),
      boardId: zBoardRef,
      name: z.string().min(1).optional().describe('Checklist name' + uses('create, rename')),
      items: z.array(z.string().min(1)).max(200).optional().describe('Item texts, in order' + uses('create')),
      checklistId: z.string().optional().describe('The checklist to add to' + uses('add_item')),
      text: z.string().min(1).optional().describe('Item text; for update_item the NEW text' + uses('add_item, update_item')),
      item: z
        .string()
        .min(1)
        .optional()
        .describe("The item's current text, with cardId, instead of its id" + uses('update_item')),
      position: z
        .number()
        .int()
        .positive()
        .max(1000)
        .optional()
        .describe('The item by its place, 1 = first, with cardId' + uses('update_item')),
      checklist: z
        .string()
        .optional()
        .describe('Which of the card\'s checklists, by name, when it has several' + uses('update_item')),
      completed: z.boolean().optional().describe('Tick (true) or untick (false)' + uses('update_item')),
      toChecklistId: z.string().optional().describe('Destination checklist' + uses('move_item')),
      beforeId: z.string().nullable().optional().describe('Item that ends up directly ABOVE it' + uses('move_item')),
      afterId: z.string().nullable().optional().describe('Item that ends up directly BELOW it' + uses('move_item'))
    }
  },
  {
    tool: 'manage_comment',
    key: 'action',
    title: 'Post or edit a comment',
    destructive: false,
    description:
      'Post or edit a comment on a card, chosen with `action`. Comment ids come from the ' +
      '`comments` of kanbini_get_card. Returns { id, boardId }.' +
      "\n- post: add `body` (Markdown, real line breaks; a literal backslash-n shows as text) to " +
      "card `cardId`. It shows with the AI badge, apart from the user's own comments. " +
      CARD_REF_HINT +
      '\n- update: replace the `body` of comment `id`.' +
      "\nComments the user wrote (author null) are theirs: edit one only when they ask. " +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_comment').describe('What to do; see the list in the description.'),
      cardId: z.string().optional().describe('The card to comment on' + uses('post')),
      boardId: zBoardRef,
      id: z.string().optional().describe('The comment' + uses('update')),
      body: z.string().min(1).optional().describe('Markdown text' + uses('post, update'))
    }
  },
  {
    tool: 'manage_label',
    key: 'action',
    title: 'Create or change a label',
    destructive: false,
    description:
      "Make or change one of a board's labels, chosen with `action`. Labels belong to one board; " +
      'put them on cards with kanbini_manage_card (set_labels, or labels on create). Returns ' +
      '{ id, boardId }. A label is given by id, or by name with `boardId`.' +
      "\n- create: a label `name` in `color` on board `boardId`. Check the board's `labels` first " +
      'so you reuse one instead of making a near-duplicate.' +
      '\n- update: rename or recolour label `id` through `patch` (name, color); every card ' +
      'carrying it shows the change.' +
      '\n' +
      PALETTE_HINT +
      ' ' +
      UNDO_HINT,
    inputSchema: {
      action: actionEnum('manage_label').describe('What to do; see the list in the description.'),
      id: z.string().optional().describe('The label: id, or name with boardId' + uses('update')),
      boardId: z
        .string()
        .optional()
        .describe("The board's id or exact name; required for create and for labels given by name"),
      name: z.string().min(1).optional().describe('Label name' + uses('create')),
      color: zColorInput.optional().describe('Label colour' + uses('create')),
      patch: z
        .object({ name: z.string().min(1).optional(), color: zColorInput.optional() })
        .optional()
        .describe('update only: name and / or color')
    }
  },
  {
    tool: 'delete',
    key: 'what',
    title: 'Delete something for good',
    destructive: true,
    description:
      'Delete one thing for good, chosen with `what`. Only when the user asks for a delete: to ' +
      'put a card, list or board out of the way, archive it instead (action "archive" of ' +
      'kanbini_manage_card / _list / _board), which keeps everything and is easy to restore. ' +
      'Say what goes before deleting it. Returns { id, boardId }.' +
      '\n- card: card `id` with its checklists, comments and attachments. ' +
      CARD_REF_HINT +
      '\n- list: list `id` and every card in it (say how many first). ' +
      LIST_REF_HINT +
      '\n- board: board `id` (id or exact name) with every list, card and label; confirm it by ' +
      'name first.' +
      '\n- label: label `id` (id, or name with `boardId`); it comes off EVERY card that has it.' +
      '\n- checklist: checklist `id` with all of its items.' +
      '\n- checklist_item: one checklist item `id`.' +
      "\n- comment: comment `id`. The user's own comments (author null) only when they ask." +
      '\n- attachment: attachment `id` and its stored file (not in kanbini_batch).' +
      '\nIds of checklists, items, comments and attachments come from kanbini_get_card. The ' +
      'user can undo a delete in the app (Ctrl+Z), except that a deleted attachment\'s file does ' +
      'not come back.',
    inputSchema: {
      what: actionEnum('delete', ['attachment']).describe('What kind of thing `id` is'),
      id: z
        .string()
        .describe('The thing to delete: an id, a card #number, or a list / label / board name'),
      boardId: zBoardRef
    }
  }
]
