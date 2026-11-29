import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  APP_CODENAME,
  AGENDA_MAX_DAYS,
  MAX_MUTATION_BATCH as MAX_BATCH_MUTATIONS,
  type BoardView,
  type BoardsListView,
  type CardView,
  type Mutation,
  type MutationResult
} from '@kanbini/shared'
import {
  headlessAgenda,
  headlessArchivedItems,
  headlessBoardView,
  headlessCardView,
  headlessListBoards,
  headlessSearchCards,
  loadHeadlessSnapshot,
  type HeadlessSnapshot
} from './headless.js'
import { CARD_REF_HINT, OPS, TOOL_GROUPS, opFor, type OpSpec } from './ops.js'
import {
  Resolver,
  cardRefKind,
  findBoard,
  findCardByTitle,
  findLabel,
  findList,
  looksLikeId,
  type ResolverIO
} from './refs.js'
import {
  filterCards,
  labelNameMap,
  nextLocalDay,
  parseLocalDate,
  summarizeBoard,
  summarizeCard
} from './summary.js'

// @kanbini/mcp - stdio MCP server (M3-B + M3-tail). Claude Desktop /
// Claude Code launch this process, hand it the MCP protocol over
// stdio, and call our tools. Each tool POSTs to the desktop app's
// control channel (M3-A) using the bearer token from
// `<userData>/mcp.json`.
//
// Read tools: kanbini_list_boards, kanbini_get_board, kanbini_get_card,
//   kanbini_search_cards, kanbini_get_agenda, kanbini_list_archived (all
//   with the headless export fallback when the app is closed).
// Write tools, one per thing with an `action` (board card #13):
//   kanbini_manage_card / _list / _board / _checklist / _comment / _label
//   (ops.ts), kanbini_delete for every delete (its own tool so a client
//   can ask before deletes only), kanbini_add_attachment (moves a file,
//   so not batchable), and kanbini_batch for many changes as one. Every successful write
//   triggers main's broadcastChange, so an open renderer reflects AI
//   edits live.

// ─── userData discovery ──────────────────────────────────────────
// Replicate Electron's `app.getPath('userData')` for the same
// APP_CODENAME so we land on the exact directory the running app
// wrote its mcp.json to.
//
// `KANBINI_USERDATA_OVERRIDE` (when set, must be the FULL path
// including the APP_CODENAME segment) short-circuits the platform
// resolution. Used by the in-process integration tests in
// `apps/mcp/src/__tests__` so they can stand up a fake control
// channel in a temp dir without writing into the user's real
// userData and conflicting with a running desktop app.
function userDataDir(): string {
  const override = process.env['KANBINI_USERDATA_OVERRIDE']
  if (override) return override
  if (process.platform === 'win32') {
    const appData =
      process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming')
    return join(appData, APP_CODENAME)
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', APP_CODENAME)
  }
  // linux + everything else: XDG_CONFIG_HOME or ~/.config
  const xdg = process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config')
  return join(xdg, APP_CODENAME)
}

// ─── control channel discovery ───────────────────────────────────
const zDiscovery = z.object({
  port: z.number().int().positive(),
  token: z.string().min(1),
  pid: z.number().int().positive()
})
type Discovery = z.infer<typeof zDiscovery>

async function loadDiscovery(): Promise<Discovery | null> {
  const path = join(userDataDir(), 'mcp.json')
  try {
    const text = await fsp.readFile(path, 'utf8')
    return zDiscovery.parse(JSON.parse(text))
  } catch {
    return null
  }
}

// ─── RPC client ──────────────────────────────────────────────────
class AppOfflineError extends Error {
  constructor() {
    super(
      'Kanbini desktop app is not running. Reads fall back to the ' +
        'last on-disk export when one exists; writes need the app open.'
    )
  }
}

/** A deterministic response from the control channel (auth failure or an
 *  application-level error status). Distinct from a connection-level
 *  failure so `rpc` knows NOT to retry it and NOT to mask it as the app
 *  being offline - retrying a 401 or a validation error just fails the
 *  same way, and reporting it as "app offline" would be misleading. */
class ControlChannelError extends Error {}

async function rpc(method: string, params: unknown): Promise<unknown> {
  const info = await loadDiscovery()
  if (!info) throw new AppOfflineError()

  // One logical attempt: send the request, check the status, parse the
  // body. Throws a ControlChannelError for deterministic failures (do
  // not retry) and a plain connection error otherwise (retryable).
  const attempt = async (): Promise<unknown> => {
    const res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${info.token}`
      },
      body: JSON.stringify({ method, params })
    })
    if (res.status === 401) {
      throw new ControlChannelError(
        'control channel rejected the bearer token (401). Restart the ' +
          'Kanbini desktop app to refresh <userData>/mcp.json, then retry.'
      )
    }
    if (!res.ok) {
      let detail = `HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: string }
        if (body?.error) detail += `: ${body.error}`
      } catch {
        /* non-JSON error body */
      }
      throw new ControlChannelError(`control channel: ${detail}`)
    }
    return res.json()
  }

  try {
    return await attempt()
  } catch (e) {
    // Deterministic channel responses surface as-is.
    if (e instanceof ControlChannelError) throw e
    // Connection-level failure. The #1 cause is NOT the app being down -
    // it's a stale keep-alive socket: Node's global fetch pools
    // connections, and if the control-channel server closed an idle one
    // a beat before this fetch reused it, the request lands on a dead
    // socket (ECONNRESET). Retry ONCE on a fresh socket before
    // concluding the app is offline - this is what fixes the
    // intermittent "tool use error" right after a successful call.
    try {
      return await attempt()
    } catch (e2) {
      if (e2 instanceof ControlChannelError) throw e2
      // Both attempts hit a connection error: the app really is down
      // (ECONNREFUSED) or otherwise unreachable.
      throw new AppOfflineError()
    }
  }
}

// ─── headless read-only fallback ─────────────────────────────────
// When the desktop app is closed, read tools fall back to the
// plain-text export the desktop auto-writes on quit
// (<userData>/export/, see ADR-0019). Writes don't fall back - they
// surface AppOfflineError so the AI can tell the user to open the app.
//
// `loadHeadlessSnapshot` is called per-request (rather than cached
// across the MCP process lifetime) so freshness ties to the snapshot
// on disk: if the user opens + closes the app between two read tool
// calls, the second one picks up the newer export automatically.

function exportRootPath(): string {
  return join(userDataDir(), 'export')
}

type HeadlessRead = (snap: HeadlessSnapshot) => unknown

interface ReadResult {
  data: unknown
  source: 'app' | 'export'
  /** Only populated when source === 'export'. */
  exportedAt?: number
}

/** Run a read against the running app first; on AppOfflineError, fall
 *  back to the on-disk export snapshot. The four read methods supply
 *  their own snapshot reader so we don't reflect on the method name
 *  here. */
async function readWithFallback(
  liveMethod: string,
  params: unknown,
  fromExport: HeadlessRead
): Promise<ReadResult> {
  try {
    const data = await rpc(liveMethod, params)
    return { data, source: 'app' }
  } catch (e) {
    if (!(e instanceof AppOfflineError)) throw e
    const snap = await loadHeadlessSnapshot(exportRootPath())
    if (!snap) {
      throw new Error(
        'Kanbini desktop app is not running, and no on-disk export ' +
          'was found at ' +
          exportRootPath() +
          '. Open the desktop app once to create one, then retry.'
      )
    }
    return {
      data: fromExport(snap),
      source: 'export',
      exportedAt: snap.exportedAt
    }
  }
}

// ─── tool handler helpers ────────────────────────────────────────
// MCP tool callbacks return `{ content: [{ type: 'text', text }],
// isError?: boolean }`. Wrap rpc calls so any thrown error surfaces
// as a structured tool error (Claude shows the text to the user)
// rather than crashing the stdio loop.
async function asToolResult<T>(
  fn: () => Promise<T>
): Promise<{
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}> {
  try {
    const result = await fn()
    return {
      // Compact JSON: the AI reads it just as well, in fewer tokens.
      content: [{ type: 'text', text: JSON.stringify(result) }]
    }
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e)
    return { content: [{ type: 'text', text }], isError: true }
  }
}

/** Variant of `asToolResult` for the four read tools - accepts the
 *  `{ data, source, exportedAt }` shape returned by `readWithFallback`
 *  and prefixes the JSON with a one-line notice when the result came
 *  from the on-disk snapshot. The notice tells the AI two things the
 *  caller cares about: (1) this isn't live data, and (2) writes won't
 *  work until the desktop app is reopened. */
async function asReadToolResult(
  fn: () => Promise<ReadResult>
): Promise<{
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}> {
  try {
    const { data, source, exportedAt } = await fn()
    let text = JSON.stringify(data)
    if (source === 'export') {
      const when = exportedAt
        ? new Date(exportedAt).toISOString()
        : 'unknown'
      text =
        `[NOTE] Kanbini desktop app is closed. Reading from the ` +
        `last on-disk export (snapshot from ${when}). Writes need ` +
        `the app open.\n\n` +
        text
    }
    return { content: [{ type: 'text', text }] }
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e)
    return { content: [{ type: 'text', text }], isError: true }
  }
}

// ─── server bootstrap ────────────────────────────────────────────
// __KANBINI_VERSION__ is inlined by tsup's `define` from the desktop
// app's package.json (the release-bumped one), so the reported version
// can't drift from the product again. The typeof guard keeps direct
// src execution (vitest importing this file un-bundled) from crashing.
declare const __KANBINI_VERSION__: string
const SERVER_VERSION =
  typeof __KANBINI_VERSION__ !== 'undefined' ? __KANBINI_VERSION__ : '0.0.0-dev'

const server = new McpServer({
  name: 'kanbini',
  version: SERVER_VERSION
})

// Annotations tell a client what a tool may do before it runs it. None of
// these tools reaches past this computer: they talk to the Kanbini app
// over loopback, or read its own export folder.
const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false }
const WRITES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false
}
const OFFLINE_HINT =
  'Read-only. When the desktop app is closed it reads the last on-disk export instead, and ' +
  'starts the reply with a [NOTE] line saying when that export was made.'

server.registerTool(
  'kanbini_list_boards',
  {
    title: 'List boards',
    description:
      'List every board: id, name, description, `archived`, how many lists and cards it has, ' +
      'and `updatedAt` (epoch ms of the latest change to the board or anything on it, so the ' +
      'boards the user is working in sort first). Call this first to find a board: every ' +
      'other tool takes the id or exact name it returns as `boardId`. Archived boards are ' +
      'included, flagged. Returns [] when there are no boards. ' +
      OFFLINE_HINT,
    inputSchema: {},
    annotations: READ_ONLY
  },
  () =>
    asReadToolResult(() =>
      readWithFallback('boards.list', {}, (snap) => headlessListBoards(snap))
    )
)

const LIST_FILTERS = ['status', 'label', 'priority', 'dueFrom', 'dueTo', 'hasDue', 'query'] as const

server.registerTool(
  'kanbini_get_board',
  {
    title: 'Read a board, or one list of it',
    description:
      'Read one board as short card summaries. Each card is one line: `number` (the #N shown ' +
      'on the card, counted per board), `title`, and only what applies: `completed`, `due` ' +
      '(YYYY-MM-DD), `priority`, `labels` (names), `checklist` ("ticked/total"), `description: ' +
      'true`, `comments` / `attachments` counts, `blocked` (waiting on an open card), `repeat`.' +
      '\n- Without `listId`: the board, its labels, and every list with its first ' +
      '`cardsPerList` cards (default 50, in board order); a longer list says how many it left ' +
      'out in `moreCards`. Archived cards are left out; archived lists show `closed: true` with ' +
      'no cards (kanbini_list_archived has both).' +
      '\n- With `listId` (id or exact name): only that list, filtered and paged. Returns ' +
      '{ boardId, list: { id, name, cardCount }, matched, offset, cards, more }; `more: true` ' +
      'means another page follows: call again with offset + cards.length. Good for "what is ' +
      'still open in To Do", "every Bug card", or walking a long list.' +
      '\nCards are named by number: pass `#142` with this boardId to any tool that takes a card, ' +
      'and use kanbini_get_card for one card in full. `detail: "full"` returns every card with ' +
      'all of its content, which is very large on a big board: avoid it. Display settings (a ' +
      "list's visibleCardLimit / cardDensity, a card's collapsed) never hide cards from this " +
      'read. Returns null when the board does not exist. ' +
      OFFLINE_HINT,
    inputSchema: {
      boardId: z
        .string()
        .optional()
        .describe('Board id or exact name. Omitted: the first board. Required with listId.'),
      listId: z
        .string()
        .optional()
        .describe('Read only this list (id or exact name), with the filters below'),
      cardsPerList: z
        .number()
        .int()
        .positive()
        .max(1000)
        .optional()
        .describe('Cards shown per list, default 50 (whole board only)'),
      status: z
        .enum(['open', 'completed', 'all'])
        .optional()
        .describe('With listId: open cards, completed ones, or all (default)'),
      label: z.string().optional().describe('With listId: only cards with this label (name or id)'),
      priority: z
        .enum(['low', 'medium', 'high', 'urgent', 'none'])
        .optional()
        .describe('With listId: only this priority ("none" = no priority set)'),
      dueFrom: z
        .string()
        .optional()
        .describe('With listId: due on or after this day, YYYY-MM-DD (undated cards never match)'),
      dueTo: z
        .string()
        .optional()
        .describe('With listId: due on or before this day, YYYY-MM-DD (undated cards never match)'),
      hasDue: z.boolean().optional().describe('With listId: only cards with (true) or without (false) a due date'),
      query: z
        .string()
        .optional()
        .describe('With listId: text in the title or description, any case'),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe('With listId: cards per page, default 50, max 200'),
      offset: z.number().int().min(0).max(100000).optional().describe('With listId: matching cards to skip (paging)'),
      detail: z
        .enum(['summary', 'full'])
        .optional()
        .describe('"summary" (default) one line per card, or "full" with all content')
    },
    annotations: READ_ONLY
  },
  (args) =>
    asReadToolResult(async () => {
      if (args.listId === undefined) {
        const given = LIST_FILTERS.filter((k) => args[k] !== undefined)
        if (given.length > 0 || args.limit !== undefined || args.offset !== undefined) {
          throw new Error(
            `${[...given, ...(args.limit !== undefined ? ['limit'] : []), ...(args.offset !== undefined ? ['offset'] : [])].join(', ')} ` +
              'filter one list: pass `listId` (and `boardId`) too.'
          )
        }
        const id = args.boardId === undefined ? undefined : await readBoardId(args.boardId)
        const read = await readWithFallback(
          'board.getView',
          id !== undefined ? { boardId: id } : {},
          (snap) => headlessBoardView(snap, id)
        )
        const view = read.data as BoardView | null
        return args.detail === 'full' || !view
          ? read
          : { ...read, data: summarizeBoard(view, args.cardsPerList) }
      }
      if (args.boardId === undefined) {
        throw new Error('`listId` needs the `boardId` (id or name) of the board the list is on.')
      }
      const boardId = await readBoardId(args.boardId)
      const read = await readWithFallback('board.getView', { boardId }, (snap) =>
        headlessBoardView(snap, boardId)
      )
      const view = read.data as BoardView | null
      if (!view) throw new Error(`There is no board ${args.boardId}.`)
      const list = findList(view, args.listId)
      const matched = filterCards(list.cards, {
        status: args.status,
        labelId: args.label !== undefined ? findLabel(view, args.label) : undefined,
        priority: args.priority,
        dueFrom: args.dueFrom !== undefined ? parseLocalDate(args.dueFrom) : undefined,
        // Inclusive: anything due before the NEXT day's midnight.
        dueTo:
          args.dueTo !== undefined ? nextLocalDay(parseLocalDate(args.dueTo)) - 1 : undefined,
        hasDue: args.hasDue,
        query: args.query
      })
      const offset = args.offset ?? 0
      const page = matched.slice(offset, offset + (args.limit ?? 50))
      const names = labelNameMap(view)
      return {
        ...read,
        data: {
          boardId: view.board.id,
          list: { id: list.id, name: list.name, cardCount: list.cards.length },
          matched: matched.length,
          offset,
          cards: args.detail === 'full' ? page : page.map((c) => summarizeCard(c, names)),
          ...(offset + page.length < matched.length ? { more: true } : {})
        }
      }
    })
)

/** Activity entries kanbini_get_card returns unless asked for history. */
const RECENT_ACTIVITY = 5

/** A card as the AI reads it: what it needs, without the app's internal
 *  fields (positions, storage paths, ids that point back at the card) and
 *  with only the latest activity unless `history` is asked for. */
function slimCard(card: CardView, history: boolean) {
  const { position: _position, activities, attachments, checklists, ...rest } = card
  const shown = history ? activities : activities.slice(0, RECENT_ACTIVITY)
  return {
    ...rest,
    checklists: checklists.map(({ position: _p, items, ...cl }) => ({
      ...cl,
      items: items.map(({ position: _q, ...item }) => item)
    })),
    attachments: attachments.map(
      ({ relPath: _r, createdAt: _c, sourceUrl, sourceTitle, ...a }) => ({
        ...a,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(sourceTitle ? { sourceTitle } : {})
      })
    ),
    activities: shown.map(({ id: _i, cardId: _c, ...a }) => a),
    ...(shown.length < activities.length ? { olderActivity: activities.length - shown.length } : {})
  }
}

server.registerTool(
  'kanbini_get_card',
  {
    title: 'Read one card in full',
    description:
      'Read one card with everything on it: title, description (Markdown), due, priority, ' +
      'completed, labels, repeat, checklists (with their ids and item ids), comments (with ids; ' +
      'author "ai" for yours, null for the user\'s), attachments (with ids), `copyButtons` ' +
      '({ id, label, kind: "text", text } or { id, label, kind: "files", attachmentIds }), its ' +
      `last ${RECENT_ACTIVITY} activity entries (\`olderActivity\` counts the rest; \`history: true\` ` +
      'returns them), and its "waiting on" links: `blockedBy` (cards it waits on) and ' +
      '`blocking` (cards waiting on it), each with title, completed, archived, board and list. A ' +
      'card is blocked while a `blockedBy` card is neither completed nor archived. Use ' +
      'kanbini_get_board for many cards at a glance, this for the detail of one. You rarely need ' +
      'it just for ids: the manage tools take a card by #number or title, and a checklist item ' +
      'by its text. Works for archived cards too (by id or number). Returns null when nothing ' +
      'matches. ' +
      OFFLINE_HINT,
    inputSchema: {
      id: z
        .string()
        .describe(
          'The card: its id, its number (`#142` or `142`, the #N the app shows, which is how the ' +
            'user names cards) or its exact title, a number or title with boardId'
        ),
      boardId: z
        .string()
        .optional()
        .describe(
          'Board id or name; needed with a number or title, since numbers count per board ' +
            '(without it the error lists the boards that have that number). Ignored for an id.'
        ),
      history: z
        .boolean()
        .optional()
        .describe(`true: every recent activity entry (up to 30), not just the last ${RECENT_ACTIVITY}`)
    },
    annotations: READ_ONLY
  },
  ({ id, boardId, history }) =>
    asReadToolResult(async () => {
      const board = boardId === undefined ? undefined : await readBoardId(boardId)
      let ref = id
      if (cardRefKind(id) === 'title') {
        if (board === undefined) {
          throw new Error(
            `"${id}" is not a card id or #number, so it is read as a card title, which is ` +
              "looked up on a board: pass `boardId` (the board's id or name)."
          )
        }
        const read = await readWithFallback('board.getView', { boardId: board }, (snap) =>
          headlessBoardView(snap, board)
        )
        const view = read.data as BoardView | null
        if (!view) throw new Error(`There is no board ${boardId}.`)
        ref = findCardByTitle(view, id).id
      }
      const read = await readWithFallback(
        'card.get',
        board !== undefined ? { id: ref, boardId: board } : { id: ref },
        (snap) => headlessCardView(snap, ref, board)
      )
      const card = read.data as CardView | null
      return card ? { ...read, data: slimCard(card, history === true) } : read
    })
)

server.registerTool(
  'kanbini_search_cards',
  {
    title: 'Search cards on every board',
    description:
      'Find cards on every board by text: a case-insensitive substring of the title, the ' +
      'description or a label name; `#142` or `142` also finds the card with that number on ' +
      'each board (check boardName). Returns up to `limit` hits, each with cardId, number, ' +
      'title, boardId, boardName, listName, matchedLabels, matchKind ("number" | "title" | ' +
      '"label" | "description") and updatedAt: number matches first, then title, label and ' +
      'description matches, newest first within each. Archived cards, archived lists and ' +
      'archived boards are left out. Use it when you do not know where a card is; inside one ' +
      'known list, kanbini_get_board with `listId` and `query` filters instead. Then ' +
      "kanbini_get_card for a hit's detail. " +
      OFFLINE_HINT,
    inputSchema: {
      query: z.string().min(1).describe('Text to look for, or a card number like #142'),
      limit: z.number().int().positive().max(100).optional().describe('Most hits to return, default 50, max 100')
    },
    annotations: READ_ONLY
  },
  ({ query, limit }) =>
    asReadToolResult(() =>
      readWithFallback(
        'search.cards',
        limit !== undefined ? { query, limit } : { query },
        (snap) => headlessSearchCards(snap, query, limit)
      )
    )
)

server.registerTool(
  'kanbini_get_agenda',
  {
    title: "Read the user's agenda across all boards",
    description:
      "What's on the user's plate, across every board in one call, in four sections: " +
      '`overdue` (open cards due before today), `today` (open cards due today), `upcoming` (open ' +
      'cards due in the next `upcomingDays`) and `completed` (cards completed today or in the ' +
      'previous `completedDays`, newest first). Due sections run soonest first, then by ' +
      'priority. Each item carries cardId, title, boardId, boardName, listName, dueAt (epoch ms, ' +
      'local midnight of the due day), priority, completedAt and `blocked` (still waiting on an ' +
      'open card, so it cannot really start yet). `totals` counts every card per section even ' +
      'when `limit` trims the arrays. "Today" is the local calendar day on the user\'s machine; ' +
      '`dayStart` is its midnight. Archived cards, lists and boards are left out. Use this for ' +
      '"what should I work on", "what is overdue" or "what did I get done this week" instead ' +
      'of walking every board. ' +
      OFFLINE_HINT,
    inputSchema: {
      upcomingDays: z
        .number()
        .int()
        .min(1)
        .max(AGENDA_MAX_DAYS)
        .optional()
        .describe('Days ahead counted as upcoming, default 7'),
      completedDays: z
        .number()
        .int()
        .min(1)
        .max(AGENDA_MAX_DAYS)
        .optional()
        .describe('Days back counted as recently completed, default 7'),
      limit: z.number().int().positive().max(100).optional().describe('Most items per section, default 50, max 100')
    },
    annotations: READ_ONLY
  },
  ({ upcomingDays, completedDays, limit }) => {
    const params = {
      ...(upcomingDays !== undefined ? { upcomingDays } : {}),
      ...(completedDays !== undefined ? { completedDays } : {}),
      ...(limit !== undefined ? { limit } : {})
    }
    return asReadToolResult(() =>
      readWithFallback('agenda.get', params, (snap) =>
        headlessAgenda(snap, params)
      )
    )
  }
)

server.registerTool(
  'kanbini_list_archived',
  {
    title: "List a board's archived cards and lists",
    description:
      'List what one board has archived, which the other reads leave out: `lists` (each with ' +
      'how many cards are inside) and `cards` (most recently changed first, each with its list ' +
      'name). A card with `listClosed: true` sits in an archived list, so restoring the card ' +
      'alone will not show it: restore the list too. Restore with kanbini_manage_card or ' +
      'kanbini_manage_list, action "archive" with `archived: false`. Returns null when the ' +
      'board does not exist. ' +
      OFFLINE_HINT,
    inputSchema: { boardId: z.string().describe('Board id or exact name') },
    annotations: READ_ONLY
  },
  ({ boardId }) =>
    asReadToolResult(async () => {
      const id = await readBoardId(boardId)
      return readWithFallback('board.archived', { boardId: id }, (snap) =>
        headlessArchivedItems(snap, id)
      )
    })
)

// ─── write tools ─────────────────────────────────────────────────
// Every write is an op in ops.ts (its arguments, and how they become the
// app's mutations), grouped into one kanbini_manage_<thing> tool per thing
// with an `action`. One mutation goes through the control channel's
// `mutate`; several (a card made with its labels and checklist, or a
// kanbini_batch) go through `mutate.batch`: one transaction, so nothing
// lands unless everything does, and one undo step. Main validates with the
// same zod schemas the renderer uses and broadcasts `changed`, so an open
// window shows the edit live.

const resolverIO: ResolverIO = {
  listBoards: () => rpc('boards.list', {}) as Promise<BoardsListView>,
  boardView: (boardId) => rpc('board.getView', { boardId }) as Promise<BoardView | null>,
  card: (ref, boardId) =>
    rpc('card.get', boardId !== undefined ? { id: ref, boardId } : { id: ref }) as Promise<CardView | null>
}

/** A board given by id or name, for the read tools (works when the app
 *  is closed too). */
async function readBoardId(ref: string): Promise<string> {
  if (looksLikeId(ref)) return ref.trim()
  const { data } = await readWithFallback('boards.list', {}, (snap) => headlessListBoards(snap))
  return findBoard(data as BoardsListView, ref)
}

/** Run a tool's lookups (names, numbers), but report a closed app as
 *  such rather than as whatever the first lookup tripped over. */
async function unlessOffline<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (!(e instanceof AppOfflineError) && !(await loadDiscovery())) throw new AppOfflineError()
    throw e
  }
}

async function applyMutations(mutations: Mutation[]): Promise<MutationResult[]> {
  if (mutations.length === 1) return [(await rpc('mutate', mutations[0])) as MutationResult]
  return (await rpc('mutate.batch', mutations)) as MutationResult[]
}

const actionsOf = (tool: string) => OPS.filter((o) => o.tool === tool).map((o) => o.action)
const groupOf = (tool: string) => TOOL_GROUPS.find((g) => g.tool === tool)

/** The op a grouped tool's `action` / `what` (or a batch step) names, with
 *  its arguments checked strictly against that op's own shape: the tool's
 *  schema merges every op's arguments, so this is where an argument the op
 *  doesn't take, or a missing one, is caught. */
function resolveOp(
  tool: string,
  action: unknown,
  args: Record<string, unknown>,
  where: string
): { spec: OpSpec; args: Record<string, unknown> } {
  const spec = typeof action === 'string' ? opFor(tool, action) : undefined
  if (!spec) {
    const key = groupOf(tool)?.key ?? 'action'
    throw new Error(
      `${where}: \`${key}\` must be one of ${actionsOf(tool).join(', ')}` +
        (action !== undefined ? ` (got "${String(action)}").` : '.')
    )
  }
  const parsed = z.object(spec.shape).strict().safeParse(args)
  if (!parsed.success) {
    throw new Error(
      `${where}: ${z.prettifyError(parsed.error)}\n` +
        `${spec.action} takes: ${Object.keys(spec.shape).join(', ')}.`
    )
  }
  return { spec, args: parsed.data }
}

for (const group of TOOL_GROUPS) {
  server.registerTool(
    `kanbini_${group.tool}`,
    {
      title: group.title,
      description: group.description,
      inputSchema: group.inputSchema,
      // Deletes live in kanbini_delete alone, so a client can let the
      // manage tools run freely and still ask before anything is deleted.
      annotations: group.destructive
        ? { ...WRITES, destructiveHint: true, idempotentHint: true }
        : { ...WRITES, destructiveHint: false }
    },
    (input: Record<string, unknown>) =>
      asToolResult(async () => {
        const { [group.key]: action, ...rest } = input
        if (group.tool === 'delete' && action === 'attachment') return deleteAttachment(rest)
        const { spec, args } = resolveOp(group.tool, action, rest, `${group.tool} ${String(action)}`)
        const built = await unlessOffline(() => spec.build(args, new Resolver(resolverIO)))
        const results = await applyMutations(built.mutations)
        return results[built.primary]
      })
  )
}

/** kanbini_delete's `attachment`: the file goes too, so it has its own
 *  channel method (and can't be a batch step). */
function deleteAttachment(args: Record<string, unknown>): Promise<unknown> {
  const extra = Object.keys(args).filter((k) => k !== 'id' && args[k] !== undefined)
  if (extra.length > 0) {
    throw new Error(`An attachment is deleted by its \`id\` alone, not ${extra.join(', ')}.`)
  }
  return rpc('attachment.delete', { id: args['id'] })
}

const BATCH_MAX_STEPS = 200
const BATCH_TOOLS = TOOL_GROUPS.map((g) => g.tool)

server.registerTool(
  'kanbini_batch',
  {
    title: 'Make many changes at once',
    description:
      'Make many changes in ONE call that land together: all of them or none, and one Ctrl+Z ' +
      'in the app takes them all back. Use it whenever you would otherwise call the manage ' +
      'tools several times: filling a board, tidying a list, moving or relabelling many cards. ' +
      '`steps` (up to 200) run in order; each is `{ tool, action, ...arguments }`, where ' +
      `\`tool\` is one of ${BATCH_TOOLS.join(', ')} (without \`kanbini_\`) and the arguments ` +
      'are exactly the ones that tool takes for that action (a delete step is `{ tool: "delete", ' +
      'what, id }`). `boardId` (id or name) is every ' +
      "step's default board, so steps can name cards by number (`#142`) and lists / labels by " +
      'name without repeating it; a step may still pass its own. A step that creates something ' +
      'can take `ref: "name"`, and later steps pass `"$name"` wherever an id goes, e.g. ' +
      '[{ tool: "manage_list", action: "create", name: "Sprint 4", ref: "s4" }, { tool: ' +
      '"manage_card", action: "create", listId: "$s4", title: "Plan" }]. Lists and labels made ' +
      'earlier in the batch can also be named by their name. Attachments are not available ' +
      'here. Returns { changes, steps: [{ step, tool, action, id, ref? }] } with the id of what ' +
      'each step changed or made. A wrong or refused step is reported by number and nothing is ' +
      'changed. Every change can be undone by the user in the app.',
    inputSchema: {
      boardId: z.string().optional().describe("Default board (id or name) for every step"),
      steps: z
        .array(
          z
            .object({
              tool: z.string().describe(`One of ${BATCH_TOOLS.join(', ')}`),
              action: z
                .string()
                .optional()
                .describe("That tool's action, e.g. create (a delete step passes `what` instead)"),
              ref: z
                .string()
                .optional()
                .describe('On a step that creates something: a name later steps use as "$name"')
            })
            .passthrough()
        )
        .min(1)
        .max(BATCH_MAX_STEPS)
        .describe('The changes, in order: { tool, action, ...that action\'s arguments }')
    },
    annotations: WRITES
  },
  ({ boardId, steps }) =>
    asToolResult(async () => {
      const r = new Resolver(resolverIO, boardId)
      const mutations: Mutation[] = []
      const spans: { start: number; primary: number }[] = []
      // Each step's tool and the action it picks (`what` for delete).
      const picked = steps.map((s) => {
        const tool = s.tool.replace(/^kanbini_/, '')
        const key = groupOf(tool)?.key ?? 'action'
        return { tool, key, action: (s as Record<string, unknown>)[key] }
      })
      const labels = picked.map((p) => `${p.tool} ${String(p.action)}`)
      await unlessOffline(async () => {
        for (const [i, step] of steps.entries()) {
          const where = `Step ${i + 1} (${labels[i]})`
          const { tool, key, action } = picked[i]!
          const { tool: _tool, [key]: _action, ref, ...args } = step as Record<string, unknown> & {
            ref?: string
          }
          if (!BATCH_TOOLS.includes(tool)) {
            throw new Error(
              `${where}: \`tool\` must be one of ${BATCH_TOOLS.join(', ')}` +
                (tool === 'add_attachment' ? ' (attachments move files, so they cannot be batched).' : '.')
            )
          }
          if (tool === 'delete' && action === 'attachment') {
            throw new Error(`${where}: an attachment's file goes too, so delete it with kanbini_delete on its own.`)
          }
          const known = opFor(tool, String(action))
          // The batch's board is every step's default, including actions
          // where `boardId` is required (manage_list / manage_label create).
          if (known && boardId !== undefined && 'boardId' in known.shape && args['boardId'] === undefined) {
            args['boardId'] = boardId
          }
          const { spec, args: parsed } = resolveOp(tool, action, args, where)
          if (ref !== undefined && !spec.creates) {
            throw new Error(
              `${where}: \`ref\` names something a step creates, and ${labels[i]} creates nothing.`
            )
          }
          let built
          try {
            built = await spec.build(parsed, r, ref)
          } catch (e) {
            throw new Error(`${where}: ${e instanceof Error ? e.message : String(e)}`)
          }
          spans.push({ start: mutations.length, primary: built.primary })
          mutations.push(...built.mutations)
        }
      })
      if (mutations.length > MAX_BATCH_MUTATIONS) {
        throw new Error(
          `These steps add up to ${mutations.length} changes; one batch takes up to ` +
            `${MAX_BATCH_MUTATIONS}. Split it into smaller batches.`
        )
      }
      let results: MutationResult[]
      try {
        results = await applyMutations(mutations)
      } catch (e) {
        throw new Error(batchFailure(e, spans, labels), { cause: e })
      }
      return {
        changes: mutations.length,
        steps: steps.map((s, i) => ({
          step: i + 1,
          tool: picked[i]!.tool,
          action: picked[i]!.action,
          id: results[spans[i]!.start + spans[i]!.primary]!.id,
          ...(s.ref !== undefined ? { ref: s.ref } : {})
        }))
      }
    })
)

/** Name the step behind a batch the app refused ("Change 7 of 12 ..."
 *  from applyMutationsRecorded, or a single mutate's own error). */
function batchFailure(e: unknown, spans: { start: number }[], labels: string[]): string {
  const msg = e instanceof Error ? e.message : String(e)
  const m = /Change (\d+) of \d+ \([^)]*\) failed: ([\s\S]*)$/.exec(msg)
  const index = m ? Number(m[1]) - 1 : spans.length === 1 ? 0 : -1
  if (index < 0) return `The batch failed and nothing was changed: ${msg}`
  let step = 0
  while (step + 1 < spans.length && spans[step + 1]!.start <= index) step++
  return `Step ${step + 1} (${labels[step]}) failed, so nothing was changed: ${m ? m[2] : msg}`
}

server.registerTool(
  'kanbini_add_attachment',
  {
    title: 'Attach a file to a card',
    description:
      'Attach a file to card `cardId` from ONE source: `path`, an absolute path to a file on ' +
      'this computer, which the app copies in (up to 100 MB); or `filename` + `content`, data ' +
      'you produce yourself, as `encoding` "utf8" text (the default: notes, CSV, code) or ' +
      '"base64" for a small binary (up to 10 MB decoded). The extension sets the file type; ' +
      'unsafe characters in the name are replaced. Returns the stored attachment ({ id, ' +
      "filename, mime, size, ..., boardId }); to show an image as the card's banner, pass its " +
      'id as `coverAttachmentId` to kanbini_manage_card update, and to give the user a ' +
      'one-click copy of it, add a copy button there. Not available in kanbini_batch (it moves ' +
      'a file); remove one with kanbini_delete. ' +
      CARD_REF_HINT,
    inputSchema: {
      cardId: z.string().describe('The card to attach to: id, or #number with boardId'),
      boardId: z
        .string()
        .optional()
        .describe('Board id or name, when the card is given by number'),
      path: z.string().min(1).optional().describe('Absolute path of a file on this computer'),
      filename: z.string().min(1).max(255).optional().describe('Name for inline content, with extension'),
      content: z.string().optional().describe('The file content, as utf8 text or base64'),
      encoding: z.enum(['utf8', 'base64']).optional().describe('How content is encoded, default utf8')
    },
    annotations: { ...WRITES, destructiveHint: false }
  },
  ({ cardId: ref, boardId, path, filename, content, encoding }) =>
    asToolResult(async () => {
      const cardId = await new Resolver(resolverIO).card(ref, boardId)
      const inline = filename !== undefined || content !== undefined
      if (path !== undefined && inline) {
        throw new Error('Pass either `path` OR `filename` + `content`, not both.')
      }
      if (path !== undefined) {
        if (!isAbsolute(path)) {
          throw new Error(
            `\`path\` must be absolute (got "${path}"). The app resolves ` +
              'it in its own process, where a relative path would mean ' +
              'something different.'
          )
        }
        return rpc('attachment.add', { cardId, path })
      }
      if (filename === undefined || content === undefined) {
        throw new Error(
          'Pass `path` for a file on disk, or both `filename` and ' +
            '`content` for inline data.'
        )
      }
      return rpc('attachment.add', {
        cardId,
        filename,
        content,
        encoding: encoding ?? 'utf8'
      })
    })
)

// ─── prompts ─────────────────────────────────────────────────────
// Canned starting points a client can offer the user (Claude Desktop
// lists them in its prompt picker; Claude Code as slash commands). They
// only phrase a request - the tools above do the work, so they need no
// channel method of their own.

server.registerPrompt(
  'plan_my_day',
  {
    title: 'Plan my day',
    description:
      "Review what's overdue, due today, and coming up across all Kanbini " +
      'boards, and suggest an order to work through it.'
  },
  () => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text:
            'Call kanbini_get_agenda and help me plan my day. Start with ' +
            "anything overdue, then what's due today, most urgent first, " +
            'naming the board each card is on. Suggest an order to tackle ' +
            "today's cards, putting blocked ones (`blocked: true`) last and " +
            "saying what they wait on, and point out overdue ones I should reschedule " +
            'or drop. Briefly mention what is coming up in the next few ' +
            "days so nothing surprises me. Don't change anything on my " +
            'boards unless I ask.'
        }
      }
    ]
  })
)

server.registerPrompt(
  'log_work',
  {
    title: 'Log work as a card',
    description:
      'Record work that was just done as a completed Kanbini card, with a ' +
      'short write-up in its description.',
    argsSchema: {
      summary: z
        .string()
        .optional()
        .describe('What was done, if the conversation does not already say'),
      board: z
        .string()
        .optional()
        .describe('Board to log it on (name or id)')
    }
  },
  ({ summary, board }) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text:
            'Log the work we just did as a card in Kanbini.\n\n' +
            (summary ? `What was done: ${summary}\n\n` : '') +
            (board
              ? `Use the board "${board}" (match it with kanbini_list_boards).\n\n`
              : 'Pick the board with kanbini_list_boards. If none clearly ' +
                'fits, ask me which one instead of guessing, and never create ' +
                'a board without asking.\n\n') +
            'Put the card in a list named like Done or Complete if the board ' +
            'has one, otherwise in the list the work belongs to. Make it with ' +
            'one kanbini_manage_card call (action "create"): a short title, a Markdown ' +
            'description covering what changed, why, and any follow-ups, and ' +
            'completed: true. If there are follow-ups, offer to add them as ' +
            'their own cards. Tell me which board and list you used.'
        }
      }
    ]
  })
)

const transport = new StdioServerTransport()
await server.connect(transport)
// The client hanging up (stdin EOF) ends the session. Exit explicitly
// rather than relying on the event loop draining: a pooled keep-alive
// socket to the control channel can hold it open, and behind the Claude
// Code plugin's launcher an orphaned server would linger.
process.stdin.on('end', () => process.exit(0))
