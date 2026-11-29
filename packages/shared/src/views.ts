import { z } from 'zod'
import { zCopyButton } from './copy-buttons'

// Read-side DTOs + the typed IPC contract, shared by main, preload, the
// renderer, and (later) MCP. zod is the single source of truth: the
// inferred types flow to TS, and main validates at the IPC boundary.
// This is the minimal read path for M0; CRUD/write schemas land in M1.

export const zLabelView = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string()
})
export type LabelView = z.infer<typeof zLabelView>

export const zAttachmentView = z.object({
  id: z.string(),
  filename: z.string(),
  /** Relative to Electron userData (e.g. `attachments/<id>/<filename>`). */
  relPath: z.string(),
  mime: z.string().nullable(),
  size: z.number().nullable(),
  /** Provenance for URL-sourced covers (ADR-0023, M4-H). Both null
   *  for normal local-file attachments. */
  sourceUrl: z.string().nullable(),
  sourceTitle: z.string().nullable(),
  createdAt: z.number()
})
export type AttachmentView = z.infer<typeof zAttachmentView>

/** Request payload for the `attachment:add` IPC channel (file dialog). */
export const zAttachmentAddRequest = z.object({ cardId: z.string() })
export type AttachmentAddRequest = z.infer<typeof zAttachmentAddRequest>

/** Request payload for `attachment:pasteImage` (clipboard paste: files
 *  copied in the file manager, else the clipboard image). */
export const zAttachmentPasteRequest = z.object({ cardId: z.string() })
export type AttachmentPasteRequest = z.infer<typeof zAttachmentPasteRequest>

/** Request payload for `attachment:addPaths` (files dropped onto a card). */
export const zAttachmentAddPathsRequest = z.object({
  cardId: z.string(),
  paths: z.array(z.string().min(1)).min(1).max(100)
})
export type AttachmentAddPathsRequest = z.infer<typeof zAttachmentAddPathsRequest>

/** Request payload for `attachment:open` (open in the default app). */
export const zAttachmentOpenRequest = z.object({ id: z.string() })
export type AttachmentOpenRequest = z.infer<typeof zAttachmentOpenRequest>

/** `attachment:open` result: `error` is the OS's reason when it failed. */
export const zAttachmentOpenResult = z.object({
  ok: z.boolean(),
  error: z.string().optional()
})
export type AttachmentOpenResult = z.infer<typeof zAttachmentOpenResult>

/** Control-channel `attachment.add` (MCP). No dialog - the caller says
 *  where the bytes come from, one of two ways:
 *   - `path`: an absolute path to a local file, which main copies in.
 *     Main and the MCP server run as the same user on the same machine,
 *     so the path means the same thing to both.
 *   - `content` + `filename`: inline data, as `utf8` text (notes, CSV,
 *     code an AI wrote) or `base64` (small binaries). The filename is
 *     sanitised to one safe path segment before it touches disk.
 *  Size ceilings live with the writers in @kanbini/db. */
export const zAttachmentAddViaChannelRequest = z.union([
  z.object({
    cardId: z.string(),
    path: z.string().min(1)
  }),
  z.object({
    cardId: z.string(),
    filename: z.string().min(1).max(255),
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).default('utf8')
  })
])
export type AttachmentAddViaChannelRequest = z.infer<
  typeof zAttachmentAddViaChannelRequest
>

/** What `attachment.add` returns: the stored attachment plus the board
 *  it landed on (same `boardId` contract as a MutationResult). */
export const zAttachmentAddResult = zAttachmentView.extend({
  boardId: z.string().nullable()
})
export type AttachmentAddResult = z.infer<typeof zAttachmentAddResult>

/** Control-channel `attachment.delete`. */
export const zAttachmentDeleteRequest = z.object({ id: z.string() })
export type AttachmentDeleteRequest = z.infer<typeof zAttachmentDeleteRequest>

/** Request payload for `board:setBackgroundImage` (ADR-0034). Opens
 *  a file dialog in main, copies the chosen image under
 *  `userData/board-backgrounds/<boardId>/`, then applies the
 *  corresponding `board.update` mutation. */
export const zBoardSetBackgroundImageRequest = z.object({
  boardId: z.string()
})
export type BoardSetBackgroundImageRequest = z.infer<
  typeof zBoardSetBackgroundImageRequest
>

/** ADR-0036 · server-side undo/redo status. `canUndo` / `canRedo`
 *  drive the menu / shortcut UX; the descriptions are short labels
 *  ("Move card 'Reply to PR'") for future tooltip hints. */
export const zUndoStatus = z.object({
  canUndo: z.boolean(),
  canRedo: z.boolean(),
  undoDescription: z.string().nullable(),
  redoDescription: z.string().nullable()
})
export type UndoStatus = z.infer<typeof zUndoStatus>

/** Sent to `undo:apply` / `redo:apply`. The renderer passes the
 *  currently-open board id as `scopeBoardId` so Ctrl+Z on board A
 *  never silently edits board B (ADR-0036 revision). From home /
 *  settings the field is omitted and any board's entries are
 *  eligible - the result's `boardId` drives an auto-navigate so the
 *  user sees the change. `lockedBoardIds`: boards the renderer has
 *  locked read-only (ADR-0089). An undo / redo that would change one of
 *  them is refused (see `lockedBoardId` in the result). With no scope,
 *  entries logged under a locked board, and any group with a row logged
 *  under one, are also skipped: that board's own history waits until
 *  it's unlocked. */
export const zUndoApplyRequest = z.object({
  scopeBoardId: z.string().nullable().optional(),
  lockedBoardIds: z.array(z.string()).optional()
})
export type UndoApplyRequest = z.infer<typeof zUndoApplyRequest>

/** Returned by `undo:apply` / `redo:apply`. `applied:false` = nothing
 *  to undo/redo (handler stayed a no-op); otherwise carries the
 *  affected boardId so the renderer can navigate / refetch.
 *  `lockedBoardId`: the next undo / redo would change this locked board,
 *  so nothing was applied and the entry stays in the history. */
export const zUndoApplyResult = z.object({
  applied: z.boolean(),
  boardId: z.string().nullable(),
  lockedBoardId: z.string().optional()
})
export type UndoApplyResult = z.infer<typeof zUndoApplyResult>

/** Request payload for the `linkPreview:create` IPC channel
 *  (ADR-0023). The renderer is responsible for gating the call on
 *  `settings.linkPreviews`. */
export const zLinkPreviewRequest = z.object({
  cardId: z.string(),
  url: z.string().min(1).max(2048)
})
export type LinkPreviewRequest = z.infer<typeof zLinkPreviewRequest>

/** Discriminated link-preview response. The IPC handler always
 *  resolves - `{ ok: false }` carries the user-facing message for
 *  the expected misses (no preview image, 404, content-type
 *  rejected, etc.) so Electron's default `ipcMain.handle` error log
 *  doesn't fire for what's really just "page had no cover." Auto-
 *  cover ignores the failure silently; the manual URL-cover modal
 *  surfaces `error` as the modal's red banner. */
export const zLinkPreviewResult = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    attachmentId: z.string(),
    boardId: z.string().nullable(),
    sourceUrl: z.string(),
    sourceTitle: z.string().nullable()
  }),
  z.object({
    ok: z.literal(false),
    error: z.string()
  })
])
export type LinkPreviewResult = z.infer<typeof zLinkPreviewResult>

export const zCommentView = z.object({
  id: z.string(),
  body: z.string(),
  /** null = human user; 'ai' = AI/MCP author (DESIGN §6). */
  author: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number()
})
export type CommentView = z.infer<typeof zCommentView>

// Card activity log (M2-E). One row per discrete change worth showing
// in the feed (renamed, moved, labels, etc.). Detail-pane renders the
// last ~30; future MCP will surface these as AI context.
export const zActivityView = z.object({
  id: z.string(),
  /** Null if the card was deleted (the cardId FK is `set null`). */
  cardId: z.string().nullable(),
  type: z.string(),
  /** Activity-kind-specific payload; the renderer narrows per `type`. */
  data: z.unknown().nullable(),
  createdAt: z.number()
})
export type ActivityView = z.infer<typeof zActivityView>

export const zChecklistItemView = z.object({
  id: z.string(),
  text: z.string(),
  completed: z.boolean(),
  position: z.string()
})
export type ChecklistItemView = z.infer<typeof zChecklistItemView>

export const zChecklistView = z.object({
  id: z.string(),
  name: z.string(),
  position: z.string(),
  items: z.array(zChecklistItemView)
})
export type ChecklistView = z.infer<typeof zChecklistView>

/** Card priority (ADR-0037). null = unprioritised - today's default
 *  and the most common state. The four levels match Trello/Jira muscle
 *  memory; new values can ride in without a schema migration because
 *  the column is plain text + the renderer falls back to the neutral
 *  badge for anything it doesn't recognise. */
export const zCardPriority = z.enum(['low', 'medium', 'high', 'urgent'])
export type CardPriority = z.infer<typeof zCardPriority>

/** Per-board swimlane grouping mode (ADR-0037 slice 2). null = off
 *  (today's default, flat row of lists). `'priority'` = cards
 *  group into horizontal lanes by `card.priority`. Stored as
 *  plain text on `board.swimlane_mode` so future modes
 *  (`'label:<labelId>'`) can ride in without a schema migration -
 *  the renderer / read view soft-narrow unknowns to null. */
export const zSwimlaneMode = z.literal('priority')
export type SwimlaneMode = z.infer<typeof zSwimlaneMode>

/** A repeating card's rule: every `every` `unit`s. Completing the card
 *  creates the next one with its due date moved on by that much (see
 *  `nextDueAt` in ./repeat). Stored as JSON on `card.repeat`; null = the
 *  card doesn't repeat. */
export const zCardRepeat = z.object({
  unit: z.enum(['day', 'week', 'month', 'year']),
  every: z.number().int().min(1).max(99)
})
export type CardRepeat = z.infer<typeof zCardRepeat>

/** The other end of a "blocked by" link, with enough context to show
 *  and navigate to it without another fetch. Either end may be on any
 *  board. */
export const zCardRef = z.object({
  cardId: z.string(),
  /** The card's #N on its board (0 when it has none yet). */
  number: z.number().int(),
  title: z.string(),
  completed: z.boolean(),
  archived: z.boolean(),
  boardId: z.string(),
  boardName: z.string(),
  listName: z.string()
})
export type CardRef = z.infer<typeof zCardRef>

export const zCardView = z.object({
  id: z.string(),
  /** Short #N, counted per board (see card-number.ts). Never reused on
   *  its board; stays with the card for as long as it keeps its id and
   *  its board. */
  number: z.number().int(),
  /** The card's board, which a number needs to name the card. */
  boardId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  position: z.string(),
  completed: z.boolean(),
  dueAt: z.number().nullable(),
  /** Optional priority (ADR-0037); null = unprioritised. */
  priority: zCardPriority.nullable(),
  /** Repeat rule; null = one-off card. */
  repeat: zCardRepeat.nullable(),
  /** Per-card collapse: null = follow the list's `cardDensity`, true =
   *  always compact, false = always full. Display only - a collapsed
   *  card's content is all still here. */
  collapsed: z.boolean().nullable(),
  labelIds: z.array(z.string()),
  checklists: z.array(zChecklistView),
  comments: z.array(zCommentView),
  attachments: z.array(zAttachmentView),
  coverAttachmentId: z.string().nullable(),
  /** One-click copy buttons (copy-buttons.ts), files buttons already
   *  narrowed to the attachments the card still has. */
  copyButtons: z.array(zCopyButton),
  activities: z.array(zActivityView),
  /** Cards this one waits on, oldest link first. The card counts as
   *  blocked while any of them is open (see `isBlockedBy`). */
  blockedBy: z.array(zCardRef),
  /** Cards waiting on this one, oldest link first. */
  blocking: z.array(zCardRef)
})
export type CardView = z.infer<typeof zCardView>

/** A blocker holds a card up while it's still open: not completed and
 *  not archived (an archived card is out of play, so it can't hold
 *  anything up; the link stays so the user can see and remove it). */
export const isOpenBlocker = (ref: Pick<CardRef, 'completed' | 'archived'>): boolean =>
  !ref.completed && !ref.archived

/** Whether a card is blocked, given its `blockedBy` list. */
export const isBlockedBy = (blockedBy: readonly CardRef[]): boolean =>
  blockedBy.some(isOpenBlocker)

/** Per-list sort override (ADR-0032). null = manual (fractional-index,
 *  today's default). Any non-null mode renders cards in a computed
 *  order and the renderer freezes DnD on that list.
 *   - created-*  : by the card's global creation time
 *   - added-*    : by when the card entered THIS list (card.listAddedAt)
 *   - due-asc    : soonest due first, cards with no due date last
 *   - title-*    : alphabetical by title (case-insensitive)
 *   - priority-desc : urgent -> high -> medium -> low -> unprioritised
 *  The read side (data.ts) + the headless reader soft-narrow an
 *  unrecognised value to null, so a mode written by a newer build
 *  degrades to manual on an older one instead of throwing. */
export const zListSortMode = z.enum([
  'created-asc',
  'created-desc',
  'added-asc',
  'added-desc',
  'due-asc',
  'title-asc',
  'title-desc',
  'priority-desc'
])
export type ListSortMode = z.infer<typeof zListSortMode>

/** How a list draws its cards. Stored as nullable text: null = full
 *  cards (the default), 'compact' = compact cards. An enum of one today
 *  so a later 'titles' density slots in without a migration; the read
 *  side soft-narrows anything unrecognised to null. */
export const zCardDensity = z.enum(['compact'])
export type CardDensity = z.infer<typeof zCardDensity>

/** Upper bound for a list's visible-card limit. Far above anything the
 *  UI offers (10 / 20 / 50) - it only stops a nonsense value. */
export const MAX_VISIBLE_CARD_LIMIT = 1000
/** A list's visible-card limit. null = automatic: the app shortens a
 *  list with more than AUTO_CARD_LIMIT_ABOVE cards to its first
 *  AUTO_CARD_LIMIT (Settings > Cards can turn that off). 1-1000 = show
 *  at most that many. SHOW_ALL_CARDS (0) = always show every card, even
 *  in a long list. */
export const zVisibleCardLimit = z
  .number()
  .int()
  .min(0)
  .max(MAX_VISIBLE_CARD_LIMIT)
export const SHOW_ALL_CARDS = 0
export const AUTO_CARD_LIMIT_ABOVE = 30
export const AUTO_CARD_LIMIT = 20

/** ADR-0041 · per-list automation that fires when a card enters the
 *  list. v1 ships two kinds - flip completed on/off - both stateless
 *  so they're idempotent (re-running the rule on an already-completed
 *  card is a no-op). Future kinds (`set-label`, `set-due`, etc.)
 *  extend the discriminated union; renderer + db both soft-narrow
 *  unknown shapes to null and skip rather than throw. */
export const zListOnEnterRule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('complete') }),
  z.object({ kind: z.literal('uncomplete') })
])
export type ListOnEnterRule = z.infer<typeof zListOnEnterRule>

export const zListView = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
  closed: z.boolean(),
  position: z.string(),
  /** Optional card limit: cap on card count, null = none. Enforcement
   *  (block create / block drag-in) is renderer-settings-gated. */
  wipLimit: z.number().nullable(),
  /** Sort override; null = manual. */
  sortMode: zListSortMode.nullable(),
  /** On-card-enter automation (ADR-0041); null = no automation. */
  onEnter: zListOnEnterRule.nullable(),
  /** null = full cards; 'compact' = compact unless a card opts out. */
  cardDensity: zCardDensity.nullable(),
  /** Show at most this many cards on screen; null = all. Display only:
   *  `cards` always holds every card. */
  visibleCardLimit: zVisibleCardLimit.nullable(),
  cards: z.array(zCardView)
})
export type ListView = z.infer<typeof zListView>

/** Rich background painted behind the board's lists / on its home-
 *  picker card (ADR-0034). Independent of `board.color`, which still
 *  drives header + list-stripe tints regardless of the background.
 *  - `color`: free-choice solid colour (any valid CSS colour string,
 *    capped at 64 chars to keep IPC payloads small).
 *  - `gradient`: a preset key resolved by `lib/palette.ts` on the
 *    renderer to a CSS gradient string - storing the key keeps the
 *    actual palette mutable without a schema migration.
 *  - `image`: a userData-relative path under `board-backgrounds/`
 *    served via the existing `kanbini-file://` scheme. The renderer
 *    never invents this path; main writes it and pushes it back. */
export const zBoardBackground = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('color'),
    value: z.string().min(1).max(64)
  }),
  z.object({
    kind: z.literal('gradient'),
    preset: z.string().min(1).max(48)
  }),
  z.object({
    kind: z.literal('image'),
    relPath: z.string().min(1).max(256)
  })
])
export type BoardBackground = z.infer<typeof zBoardBackground>

export const zBoardView = z.object({
  project: z.object({ id: z.string(), name: z.string() }),
  // `color` (M4-G+) lets the board-view header echo the home-picker
  // card's accent - same hue throughout the app once you pick one.
  // `background` (ADR-0034) is the optional rich back-plate painted
  // behind the lists (color / gradient / image); independent of
  // `color` so the header tint keeps working over any background.
  board: z.object({
    id: z.string(),
    name: z.string(),
    color: z.string().nullable(),
    background: zBoardBackground.nullable(),
    /** ADR-0037 slice 2: null = flat row of lists; 'priority' =
     *  swimlane layout grouped by card.priority. */
    swimlaneMode: zSwimlaneMode.nullable()
  }),
  labels: z.array(zLabelView),
  lists: z.array(zListView)
})
export type BoardView = z.infer<typeof zBoardView>

/** Home-picker summary (M4-G): one row per board across the whole DB.
 *  `updatedAt` blends the board's own stamp with the most recent
 *  activity-log entry for it, so the picker can sort by real recency.
 *  `color` and `pinned` were added in M4-G+ for the recolour / favourite
 *  surface. */
export const zBoardSummary = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  color: z.string().nullable(),
  /** ADR-0034: rich background painted on the home-picker card. null
   *  = use `color` accent only (today's default). */
  background: zBoardBackground.nullable(),
  archived: z.boolean(),
  pinned: z.boolean(),
  position: z.string(),
  listCount: z.number().int().nonnegative(),
  cardCount: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
})
export type BoardSummary = z.infer<typeof zBoardSummary>

export const zBoardsListView = z.array(zBoardSummary)
export type BoardsListView = z.infer<typeof zBoardsListView>

/** `board:getView` request payload. */
export const zGetBoardViewRequest = z.object({
  boardId: z.string().optional()
})
export type GetBoardViewRequest = z.infer<typeof zGetBoardViewRequest>

/** MCP control channel: fetch one card. `id` is a card id, or a card
 *  number (#142 / 142) together with `boardId` - numbers are per board.
 *  `boardId` is ignored for an id. */
export const zGetCardViewRequest = z.object({ id: z.string(), boardId: z.string().optional() })
export type GetCardViewRequest = z.infer<typeof zGetCardViewRequest>

/** Global card-search request (M4-D). Empty query → empty results
 *  (the renderer skips the IPC entirely; this guard is belt-and-braces). */
export const zSearchCardsRequest = z.object({
  query: z.string(),
  limit: z.number().int().positive().max(100).optional(),
  /** Rank this board's cards first (the board on screen). */
  preferBoardId: z.string().optional()
})
export type SearchCardsRequest = z.infer<typeof zSearchCardsRequest>

/** One hit in the global search result list (M4-D). Carries enough
 *  board context for the renderer to render and navigate to it without
 *  a follow-up fetch. */
export const zSearchHit = z.object({
  cardId: z.string(),
  /** The card's #N (see card-number.ts). */
  number: z.number().int(),
  title: z.string(),
  /** Short window around the first match - only when description matched. */
  descriptionSnippet: z.string().nullable(),
  boardId: z.string(),
  boardName: z.string(),
  listName: z.string(),
  /** Names of labels on the card that matched (may be empty). */
  matchedLabels: z.array(z.string()),
  /** Strongest match, which also sets the sort tier: 'number' = the
   *  query was this card's #N, then title, label, description. */
  matchKind: z.enum(['number', 'title', 'label', 'description']),
  updatedAt: z.number()
})
export type SearchHit = z.infer<typeof zSearchHit>
export const zSearchHits = z.array(zSearchHit)
export type SearchHits = z.infer<typeof zSearchHits>

/** Longest window (in days) an agenda request may ask for, either way. */
export const AGENDA_MAX_DAYS = 60

/** Cross-board agenda request. Every field is optional; the defaults
 *  live in `@kanbini/shared/agenda` (a week each way, 50 per section).
 *  "Today" is the caller's LOCAL calendar day - main, the MCP server and
 *  the headless reader all run on the user's machine, so they agree. */
export const zAgendaRequest = z.object({
  /** How many days after today count as "upcoming". */
  upcomingDays: z.number().int().min(1).max(AGENDA_MAX_DAYS).optional(),
  /** How many days before today (plus today) count as "recently completed". */
  completedDays: z.number().int().min(1).max(AGENDA_MAX_DAYS).optional(),
  /** Per-section cap; `totals` still counts everything. */
  limit: z.number().int().positive().max(100).optional()
})
export type AgendaRequest = z.infer<typeof zAgendaRequest>

/** One card on the agenda, with enough board context to render and
 *  navigate to it without a follow-up fetch. */
export const zAgendaItem = z.object({
  cardId: z.string(),
  /** The card's #N on its board (0 when it has none yet). */
  number: z.number().int(),
  title: z.string(),
  boardId: z.string(),
  boardName: z.string(),
  boardColor: z.string().nullable(),
  listId: z.string(),
  listName: z.string(),
  dueAt: z.number().nullable(),
  priority: zCardPriority.nullable(),
  /** When the card was last marked complete (from the activity log).
   *  Set only in the `completed` section. */
  completedAt: z.number().nullable(),
  /** Still waiting on an open card ("waiting on" links), so it can't
   *  really start yet. Always false in the `completed` section. */
  blocked: z.boolean()
})
export type AgendaItem = z.infer<typeof zAgendaItem>

/** "What's on my plate": open cards that are overdue, due today, or due
 *  in the next `upcomingDays`, plus cards completed in the last
 *  `completedDays`. Archived cards, closed lists and archived boards are
 *  left out, same as search. */
export const zAgendaView = z.object({
  /** Local midnight at the start of "today", epoch ms. */
  dayStart: z.number(),
  upcomingDays: z.number().int(),
  completedDays: z.number().int(),
  overdue: z.array(zAgendaItem),
  today: z.array(zAgendaItem),
  upcoming: z.array(zAgendaItem),
  completed: z.array(zAgendaItem),
  /** Section sizes before the per-section `limit` was applied. */
  totals: z.object({
    overdue: z.number().int(),
    today: z.number().int(),
    upcoming: z.number().int(),
    completed: z.number().int()
  })
})
export type AgendaView = z.infer<typeof zAgendaView>

/** What a board has hidden away: closed lists and archived cards.
 *  Neither shows on the board view, in search, or in the home counts,
 *  so this read is how they're found again: the board's Archived view
 *  (pencil menu) and MCP `kanbini_list_archived`, which the archive
 *  tools point at. Ordered for a "what did I just put away?"
 *  read: lists by board position, cards most-recently-touched first. */
export const zArchivedItemsView = z.object({
  boardId: z.string(),
  lists: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      color: z.string().nullable(),
      /** Non-archived cards inside the closed list. They reappear with
       *  the list when it's reopened. */
      cardCount: z.number().int()
    })
  ),
  cards: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      listId: z.string(),
      listName: z.string(),
      /** True when the card's list is ALSO closed - unarchiving the card
       *  alone won't make it visible until the list is reopened. */
      listClosed: z.boolean(),
      updatedAt: z.number().int()
    })
  )
})
export type ArchivedItemsView = z.infer<typeof zArchivedItemsView>

/** Request for the archived-items read. */
export const zGetArchivedItemsRequest = z.object({ boardId: z.string() })
export type GetArchivedItemsRequest = z.infer<typeof zGetArchivedItemsRequest>

/** Returned by `export:now` IPC + the on-quit auto-export (M4-A). */
export const zExportSummary = z.object({
  exportedAt: z.number(),
  destRoot: z.string(),
  formatVersion: z.number(),
  counts: z.object({
    projects: z.number(),
    boards: z.number(),
    lists: z.number(),
    cards: z.number(),
    labels: z.number(),
    cardLabels: z.number(),
    cardDependencies: z.number(),
    checklists: z.number(),
    checklistItems: z.number(),
    comments: z.number(),
    attachments: z.number(),
    activities: z.number()
  })
})
export type ExportSummary = z.infer<typeof zExportSummary>

/** Returned by `import:folder` IPC (M4-B). null = picker cancelled. */
export const zImportSummary = z.object({
  importedAt: z.number(),
  sourceRoot: z.string(),
  formatVersion: z.number(),
  counts: z.object({
    projects: z.number(),
    boards: z.number(),
    lists: z.number(),
    cards: z.number(),
    labels: z.number(),
    cardLabels: z.number(),
    cardDependencies: z.number(),
    checklists: z.number(),
    checklistItems: z.number(),
    comments: z.number(),
    attachments: z.number(),
    activities: z.number(),
    descriptionsFromMd: z.number(),
    attachmentFilesCopied: z.number()
  })
})
export type ImportSummary = z.infer<typeof zImportSummary>

/** One dated backup under `<userData>/backups/` (@kanbini/db backups.ts):
 *  a daily one, or the safety copy taken right before a restore. */
export const zBackupInfo = z.object({
  /** Folder name: `YYYY-MM-DD`, or `YYYY-MM-DD_HH-MM-SS-before-restore`. */
  name: z.string(),
  kind: z.enum(['daily', 'before-restore']),
  /** When it was taken (the export's `exportedAt`), epoch ms. */
  takenAt: z.number(),
  boards: z.number(),
  cards: z.number()
})
export type BackupInfo = z.infer<typeof zBackupInfo>
export const zBackupList = z.array(zBackupInfo)
export type BackupList = z.infer<typeof zBackupList>

/** `backups:restore` request: the backup's folder name. */
export const zBackupRestoreRequest = z.object({ name: z.string() })
export type BackupRestoreRequest = z.infer<typeof zBackupRestoreRequest>

/** Returned by `app:info` (M4-F). Surfaced by the Settings → About
 *  panel and used by the Data section's "Show in folder" affordances.
 *  Pure read - no writes; safe to call any time after main is ready. */
export const zAppInfo = z.object({
  version: z.string(),
  versions: z.object({
    electron: z.string(),
    chrome: z.string(),
    node: z.string()
  }),
  paths: z.object({
    userData: z.string(),
    db: z.string(),
    attachments: z.string(),
    export: z.string(),
    /** `<userData>/backups/` - the dated backups. */
    backups: z.string(),
    /** ADR-0054 · absolute path to the bundled NOTICES.md (third-party
     *  licenses). May be empty string if main couldn't locate the file
     *  (e.g. someone packaged without running `build:notices` first);
     *  the renderer renders the Settings → About row as disabled in
     *  that case. */
    notices: z.string(),
  }),
  /** Node-style platform identifier (`'win32' | 'darwin' | 'linux' | …`).
   *  Lets renderer gate platform-specific UI (e.g. Windows-only
   *  uninstall-data toggle, ADR-0049) without having to wire its own
   *  detection logic. */
  platform: z.string(),
  /** True when this copy was put there by the NSIS installer (its
   *  uninstaller sits next to the app). False for the portable folder
   *  (ADR-0071) and in dev. Gates the "Remove my data when
   *  uninstalling" toggle, which only the uninstaller can act on. */
  installed: z.boolean()
})
export type AppInfo = z.infer<typeof zAppInfo>

/** ADR-0042 · request payload for `obsidian:push`. The renderer
 *  carries the vault path + subfolder from `settings.obsidian` (not
 *  main, so main never decides where to write - keeps the trust
 *  boundary on the user's explicit choice). Subfolder is required;
 *  empty string would dump notes loose into the vault root which is
 *  almost never what the user wants. */
export const zObsidianPushRequest = z.object({
  vaultPath: z.string().min(1).max(1024),
  subfolder: z.string().min(1).max(256)
})
export type ObsidianPushRequest = z.infer<typeof zObsidianPushRequest>

/** Returned by `obsidian:push`. Counts give the Settings panel
 *  something to show. `skipped` covers two cases (vault contained a
 *  user-owned file at the target path, or a path-traversal guard
 *  rejected something); the renderer surfaces one combined number. */
export const zObsidianPushResult = z.object({
  pushedAt: z.number(),
  boardCount: z.number().int().nonnegative(),
  cardCount: z.number().int().nonnegative(),
  written: z.number().int().nonnegative(),
  /** Files at the target path that didn't carry our `kanbini.id`
   *  frontmatter - left alone for safety. */
  skippedForeign: z.number().int().nonnegative(),
  /** Per-skipped-file reasons (capped at 20 so the IPC payload
   *  stays tight; the Settings panel just shows the count + a
   *  truncated peek). */
  warnings: z.array(z.string()).max(20),
  /** Notes we own (kanbini.id frontmatter) that no longer correspond
   *  to a live card, or that moved to a new filename/board folder
   *  this push - deleted so renames/deletes stop accumulating stale
   *  copies in the vault. Foreign files are never touched. */
  pruned: z.number().int().nonnegative().default(0)
})
export type ObsidianPushResult = z.infer<typeof zObsidianPushResult>

/** Returned by `mcp:info` (M4-F). Powers the Settings → MCP panel.
 *  `channel.running` is false when main couldn't bring up the control
 *  channel (port collision, etc.); in that case `port` and `token` are
 *  null. `paths.bundle` is null when the @kanbini/mcp bundle hasn't
 *  been built yet - the snippet still renders with a placeholder so
 *  users see the shape. The snippets are formatted JSON / shell-ready
 *  strings, generated server-side so the renderer just prints them. */
export const zMcpInfo = z.object({
  channel: z.object({
    running: z.boolean(),
    port: z.number().nullable(),
    token: z.string().nullable()
  }),
  paths: z.object({
    mcpJson: z.string(),
    mcpToken: z.string(),
    bundle: z.string().nullable()
  }),
  /** The MCP config block to drop into whatever client the user
   *  hooks up. Most MCP-capable AIs accept the same shape; client-
   *  specific placement is something the user can ask their AI. */
  snippets: z.object({
    mcpClientJson: z.string()
  }),
  /** The snippet starts the server with the system's `node`, so Node.js
   *  must be installed (dev, and the one-file portable exe, ADR-0073). */
  needsNode: z.boolean()
})
export type McpInfo = z.infer<typeof zMcpInfo>
