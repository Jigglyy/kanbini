import { spawnSync } from 'node:child_process'
import * as fsSync from 'node:fs'
import { promises as fsp } from 'node:fs'
import { Readable } from 'node:stream'
import * as nodePath from 'node:path'
import { join, resolve, sep } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  session,
  shell,
  type WebContents
} from 'electron'
import {
  type AttachmentView,
  type ChangeEvent,
  APP_CODENAME,
  BOARD_FILE_EXTENSION,
  buildMcpClientSnippet,
  isInternalMutation,
  mutationName,
  buildMcpServerPointer,
  MCP_SERVER_POINTER_FILE,
  mcpServerNeedsNode,
  runsFromTempFolder,
  IPC,
  newId,
  parseByteRange,
  zAppInfo,
  zAttachmentAddPathsRequest,
  zAttachmentAddRequest,
  zAttachmentOpenRequest,
  zCopyButtonRequest,
  zAttachmentOpenResult,
  zAttachmentPasteRequest,
  zAttachmentView,
  zBoardBackground,
  zBoardExportRequest,
  zBoardExportResult,
  zBoardImportSummary,
  zBoardSetBackgroundImageRequest,
  zBoardsListView,
  zAgendaRequest,
  zAgendaView,
  zArchivedItemsView,
  zGetArchivedItemsRequest,
  zBoardView,
  zExportSummary,
  zGetBoardViewRequest,
  zBackupList,
  zBackupRestoreRequest,
  zImportSummary,
  zLinkPreviewRequest,
  zLinkPreviewResult,
  zMcpInfo,
  zMutation,
  zMutationBatch,
  zMutationResult,
  zMutationResults,
  zObsidianPushRequest,
  zObsidianPushResult,
  zSearchCardsRequest,
  zSearchHits,
  zShowInFolderRequest,
  zTrayRecentBoardsRequest,
  zWindowPrefs,
  zWindowPrefsPatch,
  zTemplateDeleteRequest,
  zTemplateInstantiateRequest,
  zTemplateInstantiateResult,
  zTemplateRenameRequest,
  zTemplateSaveRequest,
  zTemplateSummaryList,
  zTrelloBoard,
  zTrelloImportSummary,
  zUndoApplyRequest,
  zUndoApplyResult,
  zUndoStatus
} from '@kanbini/shared'
import {
  type Db,
  BACKUPS_DIR,
  addAttachmentFromBytes,
  addAttachmentFromPath,
  applyMutationRecorded,
  attachmentFilePath,
  applyMutationsRecorded,
  clearUndoLog,
  dbInfo,
  deleteAttachmentWithFile,
  deleteTemplate,
  exportBoardFile,
  exportToFolder,
  getAgenda,
  getArchivedItems,
  backupPath,
  getBoardView,
  hasDailyBackup,
  importBoardFile,
  importFromFolder,
  importFromTrello,
  instantiateBoardTemplate,
  instantiateListTemplate,
  isRunnableFile,
  listBackups,
  listBoards,
  listTemplates,
  mimeOf,
  openDatabase,
  redoOne,
  renameTemplate,
  saveBoardTemplate,
  sanitizeAttachmentFilename,
  saveListTemplate,
  searchCards,
  seedSampleData,
  takeDailyBackup,
  takeSafetyBackup,
  undoOne,
  undoStatus
} from '@kanbini/db'
import {
  startControlChannel,
  type ControlChannelHandle
} from './control-channel'
import { clipboardFilePaths, clipboardPng } from './clipboard-files'
import { createDialogFolder } from './dialog-folder'
import { copyCardButton } from './copy-button'
import { sweepOrphanedFiles } from './gc'
import { createLinkPreviewAttachment } from './link-preview'
import { pushToObsidianVault } from './obsidian-push'
import { createTrayController, type TrayController } from './tray'
import { runRoundTripTest } from './round-trip'
import { attachWindowState, loadWindowState } from './window-state'

// Custom scheme so the renderer can fetch attachment files safely (no
// file:// in the page, no path traversal - the handler clamps to
// userData/attachments). MUST be registered before app.ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'kanbini-file',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      // Without corsEnabled Chromium silently blocks <img> loads from
      // a custom scheme when the page origin is anything else
      // (e.g. the Vite dev server at http://localhost:5173).
      corsEnabled: true,
      stream: true
    }
  }
])

// mimeOf (extension -> MIME) now lives in @kanbini/db next to the
// attachment writers that also need it.

// DESIGN §4/§5: hardened shell; main is the single SQLite writer and
// the only path to data (renderer reaches it via the typed IPC bridge).

app.setName(APP_CODENAME) // → userData = …/Kanbini

// E2E test isolation (apps/desktop-e2e). The Playwright launcher
// passes a temp directory here so each test runs against a fresh
// userData (own SQLite, own attachments, own mcp.json) without
// touching the user's real data. Symmetric with KANBINI_USERDATA_-
// OVERRIDE in apps/mcp/src/index.ts. Honoured ONLY before
// app.whenReady, which is fine - this runs at module-load time.
{
  const override = process.env['KANBINI_USERDATA_OVERRIDE']
  if (override) app.setPath('userData', override)
}

/** E2E test escape hatch: wrap dialog.showOpenDialog so Playwright
 *  specs can short-circuit native dialogs with a fixed path. Native
 *  dialogs are OS-driven + can't be driven by Playwright. Honoured
 *  ONLY when the relevant env var is set; production never hits
 *  these branches. `openDirectory` dialogs read KANBINI_E2E_DIALOG_DIR;
 *  every other shape (openFile, multi-select) reads
 *  KANBINI_E2E_DIALOG_FILE. Tests set the env var per-launch so
 *  exactly the dialog they care about returns a known path. */
async function showOpenDialogE2E(
  win: BrowserWindow | null,
  opts: Electron.OpenDialogOptions
): Promise<Electron.OpenDialogReturnValue> {
  const wantsDir = opts.properties?.includes('openDirectory')
  const envKey = wantsDir
    ? 'KANBINI_E2E_DIALOG_DIR'
    : 'KANBINI_E2E_DIALOG_FILE'
  const override = process.env[envKey]
  if (override) {
    return { canceled: false, filePaths: [override] }
  }
  const memory = dialogFolder()
  const withStart = { ...opts, defaultPath: memory.startPath(opts.defaultPath) }
  const res = win
    ? await dialog.showOpenDialog(win, withStart)
    : await dialog.showOpenDialog(withStart)
  if (!res.canceled) memory.remember(res.filePaths[0], wantsDir === true)
  return res
}

/** The save-dialog twin of showOpenDialogE2E: KANBINI_E2E_SAVE_FILE
 *  stands in for the path the user would pick. */
async function showSaveDialogE2E(
  win: BrowserWindow | null,
  opts: Electron.SaveDialogOptions
): Promise<Electron.SaveDialogReturnValue> {
  const override = process.env['KANBINI_E2E_SAVE_FILE']
  if (override) return { canceled: false, filePath: override }
  const memory = dialogFolder()
  const withStart = { ...opts, defaultPath: memory.startPath(opts.defaultPath) }
  const res = win
    ? await dialog.showSaveDialog(win, withStart)
    : await dialog.showSaveDialog(withStart)
  if (!res.canceled) memory.remember(res.filePath, false)
  return res
}

/** The last folder a dialog was used in (see dialog-folder.ts), loaded
 *  on the first dialog, once userData is settled. */
let dialogFolderMemory: ReturnType<typeof createDialogFolder> | null = null
function dialogFolder(): ReturnType<typeof createDialogFolder> {
  return (dialogFolderMemory ??= createDialogFolder(app.getPath('userData')))
}

const isDev = !app.isPackaged

/** One-time rename migration (codename Konbini → product name Kanbini,
 *  2026-05-21). If a previous build wrote data to `<appData>/Konbini/`
 *  and the new `<appData>/Kanbini/` directory doesn't exist yet, move
 *  the whole tree across - attachments, mcp.json + mcp-token, export
 *  folder - then rename the legacy `konbini.sqlite` (+ WAL/SHM
 *  siblings) to the new `kanbini.sqlite` name. Idempotent: each step
 *  no-ops once the destination exists. Synchronous on purpose:
 *  nothing depends on userData before this runs, and we want it
 *  complete before openDatabase resolves the path. */
function migrateUserDataDirRename(newDir: string): void {
  const legacy = nodePath.join(nodePath.dirname(newDir), 'Konbini')
  if (!fsSync.existsSync(newDir) && fsSync.existsSync(legacy)) {
    try {
      fsSync.renameSync(legacy, newDir)
      console.log(`[main] renamed legacy data dir: ${legacy} → ${newDir}`)
    } catch (err) {
      console.error(
        `[main] failed to rename legacy data dir ${legacy} → ${newDir}:`,
        err
      )
      return
    }
  }
  // Inside the (possibly just-renamed) dir, rename the SQLite file
  // and its WAL/SHM siblings: konbini.sqlite → kanbini.sqlite.
  for (const suffix of ['', '-wal', '-shm']) {
    const oldDb = nodePath.join(newDir, `konbini.sqlite${suffix}`)
    const newDb = nodePath.join(newDir, `kanbini.sqlite${suffix}`)
    if (fsSync.existsSync(oldDb) && !fsSync.existsSync(newDb)) {
      try {
        fsSync.renameSync(oldDb, newDb)
        console.log(`[main] renamed legacy db file: ${oldDb} → ${newDb}`)
      } catch (err) {
        console.error(
          `[main] failed to rename legacy db file ${oldDb}:`,
          err
        )
      }
    }
  }
}

// Migrations are generated into packages/db/drizzle (committed). In dev
// the built main runs from apps/desktop/out/main, so walk back to the
// repo. Packaged builds get the folder copied into resources (M5).
const migrationsFolder = isDev
  ? join(__dirname, '../../../../packages/db/drizzle')
  : join(process.resourcesPath, 'drizzle')

// ADR-0054 · third-party NOTICES.md. Generated at repo root by
// `pnpm --filter @kanbini/desktop run build:notices` + committed;
// shipped under <resources>/NOTICES.md via electron-builder
// extraResources. Empty string if neither location exists so the
// Settings → About row can render disabled instead of throwing.
function resolveNoticesPath(): string {
  const candidates = isDev
    ? [join(__dirname, '../../../../NOTICES.md')]
    : [join(process.resourcesPath, 'NOTICES.md')]
  for (const c of candidates) {
    try {
      if (fsSync.existsSync(c)) return c
    } catch {
      /* permission glitch - treat as missing */
    }
  }
  return ''
}
const noticesPath = resolveNoticesPath()

function applyCsp(): void {
  // `kanbini-file:` is allowed for img/media/connect so attachment
  // thumbnails, previews and videos can load via the custom protocol (handler is sandboxed
  // to userData/attachments - see registerAttachmentProtocol).
  const policy = isDev
    ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: kanbini-file:; media-src 'self' kanbini-file:; font-src 'self' data:; connect-src 'self' ws: http://localhost:* kanbini-file:"
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: kanbini-file:; media-src 'self' kanbini-file:; font-src 'self' data:; connect-src 'self' kanbini-file:"

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy]
      }
    })
  })
}

/** Push a coarse change event to every window so renderers refetch.
 *  `ai` marks a control-channel write and names the cards it touched,
 *  which the board view glows. */
function broadcastChange(boardId: string | null, ai?: { cardIds: string[] }): void {
  const event: ChangeEvent = ai ? { boardId, source: 'ai', cardIds: ai.cardIds } : { boardId }
  for (const w of BrowserWindow.getAllWindows()) {
    w.webContents.send(IPC.changed, event)
  }
  // The tray menu lists boards by name; a rename / archive / delete
  // shows up there too.
  trayController?.refresh()
}

/** Map a kanbini-file:// URL to a path inside one of the explicit
 *  allowlisted userData roots (attachments, board-backgrounds) and
 *  serve the file. Anything resolving outside both roots is rejected
 *  - keeps path traversal locked down while letting ADR-0034 board
 *  backgrounds reuse the same scheme. */
function registerAttachmentProtocol(
  attachmentsRoot: string,
  backgroundsRoot: string
): void {
  const allowedRoots = [attachmentsRoot, backgroundsRoot]
  protocol.handle('kanbini-file', async (req) => {
    try {
      const url = new URL(req.url)
      // With `standard: true`, Chromium canonicalises
      // `kanbini-file:///attachments/<id>/<file>` into
      // `kanbini-file://attachments/<id>/<file>` - the first path
      // segment becomes the URL host. Combine both so we recover the
      // intended relative path regardless of which form arrived.
      const combined = `${url.host}${url.pathname}`
      const rel = decodeURIComponent(combined).replace(/^\/+/, '')
      const abs = resolve(app.getPath('userData'), rel)
      const ok = allowedRoots.some(
        (root) => abs === root || abs.startsWith(root + sep)
      )
      if (!ok) {
        return new Response('Forbidden', { status: 403 })
      }
      const stat = await fsp.stat(abs)
      if (!stat.isFile()) return new Response('Not found', { status: 404 })
      const stored = mimeOf(abs) ?? 'application/octet-stream'
      // Chromium won't play a file labelled video/quicktime, but most .mov
      // files are H.264 it plays fine as MP4.
      const mime = stored === 'video/quicktime' ? 'video/mp4' : stored
      // A <video> seeks by asking for byte ranges; stream the file (or the
      // range) instead of reading it all into memory. The web edition calls
      // this with a bare { url } (apps/web/server.ts), hence the `?.`.
      const range = parseByteRange(req.headers?.get?.('range'), stat.size)
      if (range === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` }
        })
      }
      const { start, end } = range ?? { start: 0, end: stat.size - 1 }
      const body =
        stat.size === 0
          ? null
          : (Readable.toWeb(fsSync.createReadStream(abs, { start, end })) as unknown as ReadableStream)
      return new Response(body, {
        status: range ? 206 : 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(stat.size === 0 ? 0 : end - start + 1),
          'Accept-Ranges': 'bytes',
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {})
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

/** True inside the one-file portable exe (ADR-0073) or a Linux AppImage:
 *  both run out of a temp folder that's gone once the app closes (see
 *  `runsFromTempFolder`). */
const RUNNING_FROM_TEMP = runsFromTempFolder(app.isPackaged, process.env)

/** Where a temp-folder copy keeps its copy of the MCP server bundle
 *  (`<userData>/mcp-server/`): somewhere that outlives the temp folder,
 *  so the AI's config keeps working after the app closes and nothing an
 *  AI starts ever runs out of (and locks) that folder. */
const STAGED_MCP_DIR = 'mcp-server'

/** Copy the MCP server bundle out of the temp folder into
 *  `<userData>/mcp-server/`, refreshed every launch so it always matches
 *  this version. The bundle is one self-contained ESM file (tsup), plus
 *  the package.json that marks it as ESM for `node`. */
async function stageMcpBundle(userDataDir: string): Promise<void> {
  const from = join(process.resourcesPath, 'mcp')
  const to = join(userDataDir, STAGED_MCP_DIR)
  await fsp.mkdir(to, { recursive: true })
  for (const name of ['index.js', 'package.json']) {
    await fsp.copyFile(join(from, name), join(to, name))
  }
}

/** Resolve the absolute path to the built MCP server bundle, if it
 *  exists on disk. In dev the bundle lives at
 *  `<repo>/apps/mcp/dist/index.js` (from `pnpm --filter @kanbini/mcp
 *  run build`); the dev main script runs from
 *  `<repo>/apps/desktop/out/main/index.js`, so walk up four levels.
 *  Packaged builds copy the bundle into resources; the one-file exe and
 *  an AppImage use their staged copy instead (`stageMcpBundle`). Returns
 *  null if none exists yet, so the Settings → MCP snippet can render
 *  with a `<path-to-bundle>` placeholder instead of pretending. */
function resolveMcpBundlePath(userDataDir: string): string | null {
  const candidates = RUNNING_FROM_TEMP
    ? [join(userDataDir, STAGED_MCP_DIR, 'index.js')]
    : app.isPackaged
      ? [join(process.resourcesPath, 'mcp', 'index.js')]
      : [resolve(__dirname, '../../../../apps/mcp/dist/index.js')]
  for (const c of candidates) {
    try {
      if (fsSync.existsSync(c)) return c
    } catch {
      /* permission glitch - treat as missing */
    }
  }
  return null
}

/** True when the NSIS installer put this copy here: electron-builder's
 *  uninstaller (`Uninstall Kanbini.exe`) sits next to the app's exe. The
 *  portable folder (ADR-0071) and dev runs have none. Gates the
 *  "Remove my data when uninstalling" toggle (ADR-0049) so a portable
 *  copy never shows it or writes its registry value. */
function isInstalledCopy(): boolean {
  if (!app.isPackaged || process.platform !== 'win32') return false
  return fsSync.existsSync(
    join(nodePath.dirname(process.execPath), `Uninstall ${APP_CODENAME}.exe`)
  )
}

/** Record how to start THIS install's MCP server in
 *  `<userData>/mcp-server.json`, for the Claude Code plugin's launcher
 *  (plugins/kanbini/server/launch.mjs). Rewritten on every launch so an
 *  update or a moved install re-points it; kept on quit because the
 *  server still answers reads from the export while the app is closed.
 *  Skipped when the bundle isn't built (dev before `pnpm --filter
 *  @kanbini/mcp run build`) - better no pointer than one to nothing.
 *  The one-file exe and an AppImage stage their bundle first and point
 *  at system `node` (see `RUNNING_FROM_TEMP`). */
async function writeMcpServerPointer(userDataDir: string): Promise<void> {
  if (RUNNING_FROM_TEMP) {
    try {
      await stageMcpBundle(userDataDir)
    } catch (err) {
      console.warn('[main] could not stage the MCP server bundle:', err)
    }
  }
  const bundle = resolveMcpBundlePath(userDataDir)
  if (!bundle) return
  const pointer = buildMcpServerPointer({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    bundle,
    systemNode: RUNNING_FROM_TEMP,
    version: app.getVersion()
  })
  try {
    await fsp.writeFile(
      join(userDataDir, MCP_SERVER_POINTER_FILE),
      JSON.stringify(pointer, null, 2)
    )
  } catch (err) {
    console.warn('[main] could not write the MCP server pointer:', err)
  }
}

function registerIpc(
  db: Db,
  userDataDir: string,
  attachmentsRoot: string,
  backgroundsRoot: string,
  exportRoot: string,
  getControlChannel: () => ControlChannelHandle | null
): void {
  /** Attach files a person chose (dropped or pasted: no size cap, like the
   *  file dialog), one change event per board. A file that can't be
   *  attached (gone, a folder) is skipped; none at all is an error. */
  const addAttachmentsFromPaths = async (
    cardId: string,
    paths: readonly string[]
  ): Promise<AttachmentView[]> => {
    const added: AttachmentView[] = []
    const boards = new Set<string | null>()
    for (const sourcePath of paths) {
      try {
        const { attachment, boardId } = await addAttachmentFromPath(db, {
          userDataDir,
          cardId,
          sourcePath,
          maxBytes: Number.POSITIVE_INFINITY
        })
        added.push(zAttachmentView.parse(attachment))
        boards.add(boardId)
      } catch (e) {
        console.warn('[attachments] skipped', sourcePath, e instanceof Error ? e.message : e)
      }
    }
    for (const b of boards) broadcastChange(b)
    if (added.length === 0) throw new Error("Couldn't attach those files.")
    return added
  }

  // Validate request + response at the boundary so the shared zod
  // schema is the contract both sides trust (DESIGN §5 single-writer).
  ipcMain.handle(IPC.boardsList, () => {
    return zBoardsListView.parse(listBoards(db))
  })

  ipcMain.handle(IPC.boardGetView, (_event, raw: unknown) => {
    const { boardId } = zGetBoardViewRequest.parse(raw ?? {})
    return zBoardView.nullable().parse(getBoardView(db, boardId))
  })

  ipcMain.handle(IPC.searchCards, (_event, raw: unknown) => {
    const { query, limit, preferBoardId } = zSearchCardsRequest.parse(raw ?? {})
    return zSearchHits.parse(searchCards(db, query, limit, preferBoardId))
  })

  ipcMain.handle(IPC.agenda, (_event, raw: unknown) => {
    const req = zAgendaRequest.parse(raw ?? {})
    return zAgendaView.parse(getAgenda(db, req))
  })

  // The board's Archived view (the same read MCP's
  // kanbini_list_archived uses).
  ipcMain.handle(IPC.archivedItems, (_event, raw: unknown) => {
    const { boardId } = zGetArchivedItemsRequest.parse(raw ?? {})
    return zArchivedItemsView.nullable().parse(getArchivedItems(db, boardId))
  })

  ipcMain.handle(IPC.mutate, async (_event, raw: unknown) => {
    const mutation = zMutation.parse(raw)
    if (isInternalMutation(mutation)) {
      throw new Error(`${mutationName(mutation)} is internal to undo / redo`)
    }
    // attachment.delete also owns a file on disk. The shared helper
    // reads the relPath BEFORE the row goes, applies the delete through
    // the undo recorder, then unlinks - the same path the MCP control
    // channel uses, so the two can't drift.
    // ADR-0036: every other mutation routes through the undo-log
    // recorder so it lands on the stack (renderer-issued or MCP-issued).
    // `restore` is internal-only - see the comment in @kanbini/db/src/undo.ts.
    const result = zMutationResult.parse(
      mutation.type === 'attachment.delete'
        ? await deleteAttachmentWithFile(db, { userDataDir, id: mutation.id })
        : applyMutationRecorded(db, mutation)
    )
    broadcastChange(result.boardId)
    return result
  })

  // Bulk gesture: several mutations in ONE transaction, recorded as
  // one undo-log group so a single Ctrl+Z unwinds the whole thing
  // (multi-select complete / label / delete, multi-card drag).
  // attachment.delete is excluded - its file unlink needs the per-
  // mutation pre-read above, and no bulk surface issues it today.
  ipcMain.handle(IPC.mutateBatch, (_event, raw: unknown) => {
    const mutations = zMutationBatch.parse(raw)
    for (const m of mutations) {
      if (isInternalMutation(m) || m.type === 'attachment.delete') {
        throw new Error(`${mutationName(m)} not allowed in a mutation batch`)
      }
    }
    const results = zMutationResults.parse(
      applyMutationsRecorded(db, mutations)
    )
    // One broadcast per distinct board - bulk surfaces are
    // single-board today, so this is one event in practice.
    const boards = new Set(results.map((r) => r.boardId))
    for (const boardId of boards) broadcastChange(boardId)
    return results
  })

  ipcMain.handle(IPC.attachmentAdd, async (event, raw: unknown) => {
    const { cardId } = zAttachmentAddRequest.parse(raw)
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      title: 'Add attachment'
    }
    const res = await showOpenDialogE2E(win, opts)
    if (res.canceled || res.filePaths.length === 0) return null
    const src = res.filePaths[0]!

    // A human picked this file in the native dialog, so no size cap
    // (the cap exists for automated callers - see
    // ATTACHMENT_PATH_MAX_BYTES).
    const { attachment, boardId } = await addAttachmentFromPath(db, {
      userDataDir,
      cardId,
      sourcePath: src,
      maxBytes: Number.POSITIVE_INFINITY
    })
    broadcastChange(boardId)
    return zAttachmentView.parse(attachment)
  })

  // Paste an image from the system clipboard onto a card (Ctrl/Cmd+V
  // while a card is open). Unlike attachmentAdd there's no dialog: main
  // reads the clipboard image directly, so we work regardless of which
  // field (if any) has focus in the renderer. Returns null on a non-image
  // paste so the renderer can fire this on every Ctrl+V cheaply and let a
  // plain text paste fall through untouched.
  ipcMain.handle(IPC.attachmentPasteImage, async (_event, raw: unknown) => {
    const { cardId } = zAttachmentPasteRequest.parse(raw)
    // Files copied in Explorer come first: they attach as themselves (a
    // GIF keeps its animation, a PDF stays a PDF). A copied file can also
    // put its icon on the clipboard as an image, which isn't what you
    // meant to paste.
    const files = await clipboardFilePaths()
    if (files.length > 0) {
      const added = await addAttachmentsFromPaths(cardId, files)
      return added[0] ?? null
    }
    // A screenshot or copied picture, as PNG (Electron converts a bitmap
    // on the clipboard to PNG for us).
    const png = await clipboardPng()
    if (!png) return null

    // No size cap: the user put this on their own clipboard.
    const { attachment, boardId } = await addAttachmentFromBytes(db, {
      userDataDir,
      cardId,
      filename: `pasted-${Date.now()}.png`,
      bytes: png,
      mime: 'image/png',
      maxBytes: Number.POSITIVE_INFINITY
    })
    broadcastChange(boardId)
    return zAttachmentView.parse(attachment)
  })

  // Files dropped onto an open card: the preload turned each dropped File
  // into its path (webUtils.getPathForFile). Like the file dialog, a
  // person picked these, so no size cap.
  ipcMain.handle(IPC.attachmentAddPaths, async (_event, raw: unknown) => {
    const { cardId, paths } = zAttachmentAddPathsRequest.parse(raw)
    const added = await addAttachmentsFromPaths(cardId, paths)
    return added
  })

  // "Open in default app": hands the file to the OS. Something that would
  // RUN a program (an .exe the AI attached, a shortcut) is shown in its
  // folder instead of launched.
  ipcMain.handle(IPC.attachmentOpen, async (_event, raw: unknown) => {
    const { id } = zAttachmentOpenRequest.parse(raw)
    const abs = attachmentFilePath(db, userDataDir, id)
    if (!abs || !fsSync.existsSync(abs)) {
      return zAttachmentOpenResult.parse({ ok: false, error: 'The file is missing.' })
    }
    if (isRunnableFile(abs)) {
      shell.showItemInFolder(abs)
      return zAttachmentOpenResult.parse({
        ok: false,
        error: "Kanbini doesn't open programs, so it's shown in its folder instead."
      })
    }
    const error = await shell.openPath(abs)
    return zAttachmentOpenResult.parse(error ? { ok: false, error } : { ok: true })
  })

  // Copy buttons (board card #11): main looks the button up on the card,
  // so the page can only copy what a card offers (copy-button.ts).
  ipcMain.handle(IPC.cardCopyButton, async (_event, raw: unknown) =>
    copyCardButton(db, userDataDir, zCopyButtonRequest.parse(raw))
  )

  // ADR-0034 · set a board background from an image file. Opens the
  // native picker (image MIME filter), copies the chosen file into
  // `userData/board-backgrounds/<boardId>/<newId>.<ext>`, applies a
  // `board.update` so the row points at it, deletes the previous
  // image-kind background's file (if any) to keep that folder tidy.
  // Returns the resolved BoardBackground or null on cancel.
  ipcMain.handle(
    IPC.boardSetBackgroundImage,
    async (event, raw: unknown) => {
      const { boardId } = zBoardSetBackgroundImageRequest.parse(raw)
      const win = BrowserWindow.fromWebContents(event.sender)
      const opts: Electron.OpenDialogOptions = {
        properties: ['openFile'],
        title: 'Pick a board background image',
        filters: [
          {
            name: 'Images',
            extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg']
          }
        ]
      }
      const res = await showOpenDialogE2E(win, opts)
      if (res.canceled || res.filePaths.length === 0) return null
      const src = res.filePaths[0]!

      // Discover the current background so we can clean up the
      // previous image file (best-effort - orphans are harmless).
      const prev = listBoards(db).find((b) => b.id === boardId)?.background
      const prevImagePath =
        prev?.kind === 'image' ? prev.relPath : null

      const id = newId()
      const ext = nodePath.extname(src).toLowerCase() || '.png'
      const filename = `${id}${ext}`
      const destDir = join(backgroundsRoot, boardId)
      await fsp.mkdir(destDir, { recursive: true })
      const dest = join(destDir, filename)
      await fsp.copyFile(src, dest)
      const relPath = `board-backgrounds/${boardId}/${filename}`

      const background = zBoardBackground.parse({ kind: 'image', relPath })
      applyMutationRecorded(db, {
        type: 'board.update',
        id: boardId,
        patch: { background }
      })

      if (prevImagePath && prevImagePath !== relPath) {
        const abs = resolve(userDataDir, prevImagePath)
        // Belt + braces: confirm the path stays inside the
        // backgrounds root before unlinking.
        if (
          abs === backgroundsRoot ||
          abs.startsWith(backgroundsRoot + sep)
        ) {
          await fsp.rm(abs, { force: true }).catch(() => {})
        }
      }

      broadcastChange(boardId)
      return zBoardBackground.parse(background)
    }
  )

  // ADR-0023 link-preview fetch. Renderer is responsible for gating
  // on settings.linkPreviews - main runs unconditionally when called.
  ipcMain.handle(IPC.linkPreviewCreate, async (_event, raw: unknown) => {
    const { cardId, url } = zLinkPreviewRequest.parse(raw)
    try {
      const result = await createLinkPreviewAttachment({
        db,
        attachmentsRoot,
        cardId,
        url
      })
      broadcastChange(result.boardId)
      return zLinkPreviewResult.parse({ ok: true, ...result })
    } catch (err) {
      // Expected misses (no preview image, HTTP 404, content-type
      // rejected, byte cap, etc.) flow back as `{ok:false}` so Electron
      // doesn't log them as IPC-handler crashes. The manual modal shows
      // `error`; auto-cover ignores the failure silently.
      const message = err instanceof Error ? err.message : String(err)
      return zLinkPreviewResult.parse({ ok: false, error: message })
    }
  })

  // ADR-0036 · undo/redo log surface. `undoStatus` is the small
  // peek-only read for canUndo/canRedo + tooltip hints; the renderer
  // polls it via TanStack Query + invalidates on every `changed`
  // event. `undoApply` and `redoApply` mutate, broadcastChange so
  // every renderer refetches the affected board.
  ipcMain.handle(IPC.undoStatus, () => {
    return zUndoStatus.parse(undoStatus(db))
  })
  ipcMain.handle(IPC.undoApply, (_event, raw: unknown) => {
    const { scopeBoardId, lockedBoardIds } = zUndoApplyRequest.parse(raw ?? {})
    const out = undoOne(db, scopeBoardId ?? undefined, lockedBoardIds)
    if (out.applied) broadcastChange(out.boardId)
    return zUndoApplyResult.parse(out)
  })
  ipcMain.handle(IPC.redoApply, (_event, raw: unknown) => {
    const { scopeBoardId, lockedBoardIds } = zUndoApplyRequest.parse(raw ?? {})
    const out = redoOne(db, scopeBoardId ?? undefined, lockedBoardIds)
    if (out.applied) broadcastChange(out.boardId)
    return zUndoApplyResult.parse(out)
  })
  ipcMain.handle(IPC.undoClear, () => {
    clearUndoLog(db)
    // Re-broadcast a board-agnostic change so any "canUndo / canRedo"
    // indicators in the renderer refresh. No board view changed, so
    // the board-query invalidation is a cheap no-op.
    broadcastChange(null)
    return zUndoStatus.parse(undoStatus(db))
  })

  // M4-A manual trigger. The auto-export on quit lives in
  // `before-quit` below; this is the renderer-facing "Export now"
  // button (and the future settings screen).
  ipcMain.handle(IPC.exportNow, async () => {
    const summary = await serialExport(() => exportToFolder(db, userDataDir, exportRoot))
    return zExportSummary.parse(summary)
  })

  // Dated backups (ADR-0080). A restore of any kind keeps a copy of the
  // current state first, so it can be undone by restoring that copy.
  const backupsRoot = resolve(userDataDir, BACKUPS_DIR)
  const restoreFrom = async (sourceRoot: string) => {
    await serialExport(() =>
      takeSafetyBackup({ db, userDataDir, exportRoot, backupsRoot })
    )
    const summary = await importFromFolder(db, userDataDir, sourceRoot)
    // ADR-0036: the full-folder import wipes + re-inserts everything,
    // so every id the undo log references is now (likely) dangling.
    // Drop the entire log - the user just chose "restore from
    // snapshot" anyway, undo history doesn't apply to the prior
    // state.
    clearUndoLog(db)
    broadcastChange(null)
    return zImportSummary.parse(summary)
  }
  ipcMain.handle(IPC.backupsList, async () => zBackupList.parse(await listBackups(backupsRoot)))
  ipcMain.handle(IPC.backupsRestore, async (_e, raw) => {
    const { name } = zBackupRestoreRequest.parse(raw)
    const source = backupPath(backupsRoot, name)
    if (!source) throw new Error(`no backup called ${name}`)
    return restoreFrom(source)
  })

  // M4-B restore from a previous export. Opens a directory picker
  // first; null return = the user cancelled. The folder picker
  // doubles as the explicit confirmation step (you can't import by
  // accident - you have to navigate to and choose the folder).
  // boardId = null in the broadcast tells every renderer "you can
  // assume the whole board view changed; refetch from scratch".
  ipcMain.handle(IPC.importFolder, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: 'Pick a Kanbini export folder to restore from'
    }
    const res = await showOpenDialogE2E(win, opts)
    if (res.canceled || res.filePaths.length === 0) return null
    return restoreFrom(res.filePaths[0]!)
  })

  // Import a Trello board export (.json) as a NEW board - additive,
  // never wipes (unlike importFolder). Opens a file picker; null
  // return = the user cancelled. The Trello JSON is untrusted input,
  // so zTrelloBoard validates it at the boundary before the DB layer
  // touches it; a malformed file surfaces as a thrown IPC error.
  ipcMain.handle(IPC.importTrello, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      title: 'Pick a Trello board export (.json) to import',
      filters: [{ name: 'Trello export', extensions: ['json'] }]
    }
    const res = await showOpenDialogE2E(win, opts)
    if (res.canceled || res.filePaths.length === 0) return null
    const raw = await fsp.readFile(res.filePaths[0]!, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error("That file isn't valid JSON. Pick a Trello board export.")
    }
    let trello
    try {
      trello = zTrelloBoard.parse(parsed)
    } catch {
      throw new Error(
        "That doesn't look like a Trello board export. Expected a JSON file with the board's lists and cards."
      )
    }
    const summary = importFromTrello(db, trello)
    broadcastChange(summary.boardId)
    return zTrelloImportSummary.parse(summary)
  })

  // One board to / from a `.kanbini` file (@kanbini/db board-file.ts).
  // Export asks where to save (Documents, named after the board); import
  // makes a NEW board, like the Trello import. "Show in folder" only
  // reveals files this session exported, so the renderer can't use it to
  // poke at arbitrary paths.
  const exportedBoardFiles = new Set<string>()
  ipcMain.handle(IPC.boardExport, async (event, raw: unknown) => {
    const { boardId, content } = zBoardExportRequest.parse(raw)
    const name = listBoards(db).find((b) => b.id === boardId)?.name
    if (name === undefined) throw new Error(`board ${boardId} not found`)
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await showSaveDialogE2E(win, {
      title: content === 'lists' ? 'Export the board’s lists' : 'Export the board',
      defaultPath: join(
        app.getPath('documents'),
        `${sanitizeAttachmentFilename(name)}.${BOARD_FILE_EXTENSION}`
      ),
      filters: [{ name: 'Kanbini board', extensions: [BOARD_FILE_EXTENSION] }]
    })
    if (res.canceled || !res.filePath) return null
    const destPath = nodePath.extname(res.filePath)
      ? res.filePath
      : `${res.filePath}.${BOARD_FILE_EXTENSION}`
    const result = await exportBoardFile(db, { userDataDir, boardId, content, destPath })
    exportedBoardFiles.add(result.path)
    return zBoardExportResult.parse(result)
  })
  ipcMain.handle(IPC.boardImport, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await showOpenDialogE2E(win, {
      properties: ['openFile'],
      title: 'Pick a Kanbini board file to import',
      filters: [{ name: 'Kanbini board', extensions: [BOARD_FILE_EXTENSION] }]
    })
    if (res.canceled || res.filePaths.length === 0) return null
    const summary = await importBoardFile(db, { userDataDir, path: res.filePaths[0]! })
    broadcastChange(summary.boardId)
    return zBoardImportSummary.parse(summary)
  })
  ipcMain.handle(IPC.showInFolder, (_event, raw: unknown) => {
    const { path } = zShowInFolderRequest.parse(raw)
    if (exportedBoardFiles.has(path)) shell.showItemInFolder(path)
  })

  // Close / minimize to the tray (ADR-0084). Settings > Window reads and
  // writes the preferences; the renderer reports its recent boards for
  // the tray menu.
  ipcMain.handle(IPC.windowPrefs, () => {
    if (!trayController) throw new Error('window preferences are not ready yet')
    return zWindowPrefs.parse(trayController.prefs())
  })
  ipcMain.handle(IPC.windowPrefsSet, (_event, raw: unknown) => {
    if (!trayController) throw new Error('window preferences are not ready yet')
    return zWindowPrefs.parse(trayController.setPrefs(zWindowPrefsPatch.parse(raw)))
  })
  ipcMain.handle(IPC.trayRecentBoards, (_event, raw: unknown) => {
    trayController?.setRecentBoards(zTrayRecentBoardsRequest.parse(raw).ids)
  })

  // ADR-0042 Obsidian one-way push. Two channels: pickVault opens
  // a folder picker (returns the absolute path, null on cancel);
  // push writes the current board state as Markdown notes under
  // `<vaultPath>/<subfolder>/<board>/<title>.md`. Renderer is the
  // gate - both calls require `settings.obsidian.enabled` to be on
  // before they fire. The vault path lives outside `userData`, so
  // these are the FIRST FS writes the app does outside its sandbox
  // - main validates + clamps the destination before any write.
  ipcMain.handle(IPC.obsidianPickVault, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: 'Pick your Obsidian vault folder'
    }
    const res = await showOpenDialogE2E(win, opts)
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]!
  })
  ipcMain.handle(IPC.obsidianPush, async (_event, raw: unknown) => {
    const { vaultPath, subfolder } = zObsidianPushRequest.parse(raw)
    const result = await pushToObsidianVault({ db, vaultPath, subfolder })
    return zObsidianPushResult.parse(result)
  })

  // ADR-0038 templates. Save snapshots a board or list into the
  // `template` table; instantiate replays one back into real entities
  // with fresh UUIDv7 ids. Routes bypass the undo log on purpose -
  // template ops aren't undoable in v1 (use board.delete / list.delete
  // on the *result*, which IS undoable through the snapshot path).
  ipcMain.handle(IPC.templateSave, (_event, raw: unknown) => {
    const req = zTemplateSaveRequest.parse(raw)
    return req.kind === 'board'
      ? saveBoardTemplate(db, req.sourceId, req.name)
      : saveListTemplate(db, req.sourceId, req.name)
  })
  ipcMain.handle(IPC.templateList, () => {
    return zTemplateSummaryList.parse(listTemplates(db))
  })
  ipcMain.handle(IPC.templateRename, (_event, raw: unknown) => {
    const { id, name } = zTemplateRenameRequest.parse(raw)
    renameTemplate(db, id, name)
  })
  ipcMain.handle(IPC.templateDelete, (_event, raw: unknown) => {
    const { id } = zTemplateDeleteRequest.parse(raw)
    deleteTemplate(db, id)
  })
  ipcMain.handle(IPC.templateInstantiate, (_event, raw: unknown) => {
    const req = zTemplateInstantiateRequest.parse(raw)
    const result =
      req.kind === 'board'
        ? instantiateBoardTemplate(db, req.templateId)
        : instantiateListTemplate(db, req.templateId, req.targetBoardId)
    broadcastChange(result.boardId)
    return zTemplateInstantiateResult.parse(result)
  })

  // M4-F Settings → About. App version + the same userData/db paths
  // main already knows about, so the panel doesn't have to guess.
  const dbPath = join(userDataDir, 'kanbini.sqlite')
  ipcMain.handle(IPC.appInfo, () => {
    return zAppInfo.parse({
      version: app.getVersion(),
      versions: {
        electron: process.versions.electron ?? '',
        chrome: process.versions.chrome ?? '',
        node: process.versions.node
      },
      paths: {
        userData: userDataDir,
        db: dbPath,
        attachments: attachmentsRoot,
        export: exportRoot,
        backups: resolve(userDataDir, BACKUPS_DIR),
        notices: noticesPath
      },
      platform: process.platform,
      installed: isInstalledCopy()
    })
  })

  // ADR-0054 · open the bundled NOTICES.md with the user's default
  // markdown / text handler. `shell.openPath` returns '' on success or
  // an error message string on failure (no installed handler, missing
  // file). Returned verbatim so the Settings → About button can show
  // a fallback hint.
  ipcMain.handle(IPC.noticesOpen, async () => {
    if (!noticesPath) return 'NOTICES.md not bundled - run `pnpm --filter @kanbini/desktop run build:notices`.'
    return shell.openPath(noticesPath)
  })

  // M5-B / ADR-0049 · persist the "Remove my data on uninstall"
  // choice to HKCU so the NSIS uninstaller can read it after the
  // program folder is gone. spawnSync(reg.exe …) so we don't pull in
  // a registry npm dep (license + maintenance cost for a five-line
  // shell-out). On Mac / Linux this resolves immediately - the NSIS
  // path is Windows-only, so there's nothing to persist.
  ipcMain.handle(
    IPC.uninstallSetRemoveDataOnUninstall,
    (_e, payload: { value: boolean }) => {
      if (process.platform !== 'win32') return
      const data = payload.value ? '1' : '0'
      try {
        const r = spawnSync(
          'reg',
          [
            'add',
            'HKCU\\Software\\Kanbini',
            '/v',
            'RemoveDataOnUninstall',
            '/t',
            'REG_DWORD',
            '/d',
            data,
            '/f'
          ],
          { stdio: 'ignore' }
        )
        if (r.status !== 0) {
          // Non-fatal: surface a warning + leave the toggle UI as-is.
          // The user can flip again later or accept the default
          // (leave data) at uninstall time.
          console.warn(
            `[uninstall-toggle] reg add exited with ${r.status}; toggle didn't persist`
          )
        }
      } catch (err) {
        console.warn('[uninstall-toggle] reg.exe spawn failed:', err)
      }
    }
  )

  // M4-F Settings → MCP. The token is the same value that lives at
  // `<userData>/mcp-token` (0o600) - surfacing it in the user's own
  // UI doesn't widen the trust boundary, and beats asking them to
  // open a file to copy it. Snippets are generated server-side so the
  // bundle path resolution lives in one place.
  ipcMain.handle(IPC.mcpInfo, () => {
    const ch = getControlChannel()
    const bundle = resolveMcpBundlePath(userDataDir)
    const runtime = {
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      bundle,
      systemNode: RUNNING_FROM_TEMP
    }
    return zMcpInfo.parse({
      channel: {
        running: ch !== null,
        port: ch?.port ?? null,
        token: ch?.token ?? null
      },
      paths: {
        mcpJson: join(userDataDir, 'mcp.json'),
        mcpToken: join(userDataDir, 'mcp-token'),
        bundle
      },
      snippets: {
        mcpClientJson: buildMcpClientSnippet(runtime)
      },
      needsNode: mcpServerNeedsNode(runtime)
    })
  })
}

// Own zoom explicitly. Chromium's default menu binds zoom-in to
// `Ctrl+Plus` (= Ctrl+Shift+=), so plain `Ctrl+=` did nothing while
// `Ctrl+-` worked. We removed that menu, so handle the keys here:
// accept = / + / numpad-add for in, - for out, 0 to reset; clamped.
const ZOOM_MIN = -3
const ZOOM_MAX = 5

function attachZoom(wc: WebContents): void {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta)) return
    const k = input.key
    let next: number | null = null
    if (k === '=' || k === '+' || k === 'Add') {
      next = Math.min(ZOOM_MAX, wc.getZoomLevel() + 1)
    } else if (k === '-' || k === 'Subtract') {
      next = Math.max(ZOOM_MIN, wc.getZoomLevel() - 1)
    } else if (k === '0') {
      next = 0
    }
    if (next !== null) {
      event.preventDefault()
      wc.setZoomLevel(next)
    }
  })
}

/** DevTools shortcuts - replaces the default-menu accelerators that
 *  Menu.setApplicationMenu(null) stripped out. F12 toggles; the more
 *  familiar Ctrl/Cmd+Shift+I also works. Useful in dev for inspecting
 *  the renderer; harmless in a single-user offline app at prod-time
 *  too (user owns their own data and DevTools doesn't grant any
 *  capability they don't already have via the file system). */
function attachDevTools(wc: WebContents): void {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const f12 = input.key === 'F12'
    const ctrlShiftI =
      (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i'
    if (f12 || ctrlShiftI) {
      event.preventDefault()
      wc.toggleDevTools()
    }
  })
}

// The primary window, for the second-instance focus handler. Cleared
// on close so a stale reference never gets focus() called on it.
let mainWindow: BrowserWindow | null = null
// Close / minimize to the tray (ADR-0084), created at startup before the
// window so createWindow can attach it.
let trayController: TrayController | null = null

function createWindow(): void {
  // Dev-only window icon (ADR-0051). In a packaged build the .exe
  // (Windows) / .app bundle (macOS) / .desktop entry (Linux) carry
  // the icon natively, so BrowserWindow inherits it automatically -
  // and `apps/desktop/build/` doesn't ship inside the asar anyway.
  // In `pnpm dev` Electron falls back to its default logo unless we
  // point at the build resource explicitly.
  const devIconPath = isDev
    ? join(__dirname, '../../build/icon.png')
    : undefined

  // KANBINI_E2E_HEADLESS=1 ships the window off-screen + opens it
  // via `showInactive()` so Playwright tests don't pop up + steal
  // focus from whatever the dev is doing. The launcher in
  // apps/desktop-e2e/tests/_launch.ts sets the env var by default -
  // opt out with KANBINI_E2E_HEADED=1 when you need to actually
  // watch a spec run for debugging.
  //
  // Why off-screen instead of just `show: false`: a hidden window
  // makes Chromium treat the page as background, throttling rAF +
  // timers down to ~1 Hz - the full E2E suite went from ~30 s to
  // ~6.7 min when first attempted (measured 2026-05-27). Neither
  // `webContents.setBackgroundThrottling(false)` nor the
  // `disable-background-timer-throttling` / `disable-renderer-
  // backgrounding` / `disable-backgrounding-occluded-windows`
  // command-line switches fixed it, because `document.hidden` stays
  // `true` for a `show: false` window and many web APIs key off
  // that flag regardless of throttling settings. Positioning at
  // (-30000, -30000) keeps the window genuinely visible to
  // Chromium (so `document.hidden` is false + no throttling) but
  // off every real display; `showInactive()` brings it up without
  // grabbing focus from the foreground app.
  const headlessE2E = process.env['KANBINI_E2E_HEADLESS'] === '1'
  // Restore the previous session's bounds (skipped for E2E - its
  // off-screen parking position must never persist or be restored).
  const winState = headlessE2E ? null : loadWindowState(app.getPath('userData'))
  const win = new BrowserWindow({
    width: winState?.width ?? 1280,
    height: winState?.height ?? 832,
    show: false,
    autoHideMenuBar: true,
    title: APP_CODENAME,
    backgroundColor: '#0b0b0c',
    ...(devIconPath ? { icon: devIconPath } : {}),
    ...(winState && winState.x !== undefined && winState.y !== undefined
      ? { x: winState.x, y: winState.y }
      : {}),
    ...(headlessE2E ? { x: -30000, y: -30000 } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false
    }
  })

  mainWindow = win
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  trayController?.attach(win)

  win.once('ready-to-show', () => {
    if (headlessE2E) win.showInactive()
    // maximize() implies show on every platform; calling show() after
    // a maximize would flicker the restored size for a frame.
    else if (winState?.maximized) win.maximize()
    else win.show()
  })
  if (!headlessE2E) attachWindowState(win, app.getPath('userData'))
  attachZoom(win.webContents)
  attachDevTools(win.webContents)

  win.webContents.setWindowOpenHandler(({ url }) => {
    // M4-H: covers fetched from URLs (ADR-0023) include http(s)
    // links in the card-detail surface. Both schemes allowed for
    // shell.openExternal - anything else (file:, javascript:, …)
    // is silently denied.
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// MCP control channel (M3-A). Lives at the module scope so the quit
// handler can call shutdown() - drops the listener and removes
// userData/mcp.json so the MCP server cleanly detects "app offline".
let controlChannel: ControlChannelHandle | null = null

// Captured by app.whenReady so the before-quit hook can run an
// auto-export (M4-A) before the process exits. Module-scoped so the
// handler isn't a closure over `whenReady` locals.
let dbForQuit: Db | null = null
let userDataDirForQuit: string | null = null
let exportRootForQuit: string | null = null

// Exports and backups run one at a time: "Export now", the hourly
// backup check and the quit-time export all write `<userData>/export`
// through a .staging / .backup swap that two overlapping runs would
// break.
let exportQueue: Promise<unknown> = Promise.resolve()
function serialExport<T>(fn: () => Promise<T>): Promise<T> {
  const run = exportQueue.then(fn, fn)
  exportQueue = run.catch(() => {})
  return run
}

/** The day's backup (ADR-0080): the fresh export kept as
 *  `<userData>/backups/YYYY-MM-DD/`, at most once a calendar day. Quit
 *  takes it right after the auto-export; an app left open also checks
 *  every hour (`exported` false: export first). */
async function dailyBackup(
  db: Db,
  userDataDir: string,
  exportRoot: string,
  exported: boolean
): Promise<void> {
  const backupsRoot = resolve(userDataDir, BACKUPS_DIR)
  if (await hasDailyBackup(backupsRoot)) return
  if (!exported) await exportToFolder(db, userDataDir, exportRoot)
  const name = await takeDailyBackup({ exportRoot, backupsRoot })
  if (name) console.log(`[main] daily backup -> ${name}`)
}

// `--round-trip-test` (M4-C): skip the entire app setup, run the
// export/import round-trip against an in-memory DB + temp userData,
// then exit with 0/1 so CI can gate on it.
const ROUND_TRIP_MODE = process.argv.includes('--round-trip-test')

// `--launch-smoke`: cheaper than round-trip - proves the app can
// boot through the parts that historically break silently (native
// module ABI mismatch, migration failures, control-channel listen
// errors). Opens an in-memory DB, runs migrations, opens the
// control channel, closes everything, exits 0. ~1 s. Run before
// `pnpm dev` from CI / smoke scripts so a busted ABI surfaces as a
// test failure instead of an unhandled rejection at app start.
//
// The packaged Electron binary (M5-A, ADR-0039) rejects unknown
// `--flag` args as Chromium switches before main runs, so accept
// `KANBINI_LAUNCH_SMOKE=1` env var too. Lets the same smoke check
// run against the dev bundle (`electron out/main/index.js
// --launch-smoke`) AND the packaged exe (`KANBINI_LAUNCH_SMOKE=1
// Kanbini.exe`).
const LAUNCH_SMOKE_MODE =
  process.argv.includes('--launch-smoke') ||
  process.env.KANBINI_LAUNCH_SMOKE === '1'

// Single-instance lock. Two mains on the same userData would share the
// SQLite file with NO cross-process change events (the single-writer
// architecture assumes one main), overwrite each other's mcp.json, and
// race the auto-export's .staging/.backup swap on quit - two
// simultaneous quits can destroy each other's export mid-swap. The
// lock is keyed off the userData path, so E2E launches (each with its
// own KANBINI_USERDATA_OVERRIDE temp dir) are unaffected. The headless
// test modes skip the lock entirely - they use in-memory DBs, never
// write mcp.json, and a smoke run while the real app is open should
// still report its own pass/fail rather than silently quitting.
const isPrimaryInstance =
  ROUND_TRIP_MODE || LAUNCH_SMOKE_MODE || app.requestSingleInstanceLock()
if (!isPrimaryInstance) {
  app.quit()
} else if (!ROUND_TRIP_MODE && !LAUNCH_SMOKE_MODE) {
  app.on('second-instance', () => {
    // Someone launched Kanbini again - surface the existing window.
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

void app.whenReady().then(async () => {
  if (!isPrimaryInstance) return

  if (ROUND_TRIP_MODE) {
    const code = await runRoundTripTest(migrationsFolder)
    app.exit(code)
    return
  }

  if (LAUNCH_SMOKE_MODE) {
    try {
      // openDatabase touches the native binding (PRAGMA calls) AND
      // runs migrations, so a bad ABI or a broken migration both
      // throw here. That's the full surface area worth verifying
      // before a real dev launch.
      const { close } = openDatabase({
        filePath: ':memory:',
        migrationsFolder
      })
      close()
      console.log('[launch-smoke] OK')
      app.exit(0)
    } catch (err) {
      console.error('[launch-smoke] FAIL:', err)
      app.exit(1)
    }
    return
  }

  // Tell Windows the AppUserModelID matches the packaged appId
  // (electron-builder.yml: `appId: app.kanbini.desktop`). Without
  // this, dev launches show the taskbar entry as a generic
  // "Electron" group with the default Electron icon; the packaged
  // .exe sets it automatically via the embedded manifest. No-op on
  // non-Windows platforms. ADR-0051.
  if (process.platform === 'win32') {
    app.setAppUserModelId('app.kanbini.desktop')
  }

  // No native menu on Windows / Linux (offline single-user kanban); also
  // removes the default menu's inconsistent zoom accelerators - see
  // attachZoom. macOS needs one: Chromium hands Cmd+C / V / X / A / Z in
  // a text field to the app menu there, so with no menu you couldn't
  // copy or paste into a card title. App + Edit + Window only - no View
  // menu, so zoom stays with attachZoom. The page sees each key before
  // the menu does, so the board's own Cmd+Z / Cmd+Shift+Z undo (the
  // shortcut registry, which preventDefaults) still wins outside text
  // fields, and Edit > Undo only handles what the page leaves alone.
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([
          { role: 'appMenu' },
          { role: 'editMenu' },
          { role: 'windowMenu' }
        ])
      : null
  )

  const userDataDir = app.getPath('userData')
  // Rename-from-Konbini migration before anything reads/writes inside.
  migrateUserDataDirRename(userDataDir)
  const dbPath = join(userDataDir, 'kanbini.sqlite')
  const attachmentsRoot = resolve(userDataDir, 'attachments')
  // ADR-0034 board image backgrounds live under their own root, off
  // the attachments tree so a per-card delete cascade can't touch a
  // board's wallpaper. Same kanbini-file:// scheme serves both roots.
  const backgroundsRoot = resolve(userDataDir, 'board-backgrounds')
  const exportRoot = resolve(userDataDir, 'export')
  const { db } = openDatabase({ filePath: dbPath, migrationsFolder })
  seedSampleData(db)
  registerAttachmentProtocol(attachmentsRoot, backgroundsRoot)
  registerIpc(
    db,
    userDataDir,
    attachmentsRoot,
    backgroundsRoot,
    exportRoot,
    () => controlChannel
  )
  dbForQuit = db
  userDataDirForQuit = userDataDir
  exportRootForQuit = exportRoot

  // Bring up the MCP control channel before the window so any
  // already-running MCP server sees mcp.json immediately on app start.
  // `onChange = broadcastChange` is what makes AI writes appear live
  // in the open renderer - main fires the `changed` event after every
  // mutation, the renderer invalidates the board query, board refetches.
  try {
    controlChannel = await startControlChannel({
      db,
      userDataDir,
      onChange: (boardId, cardIds) => broadcastChange(boardId, { cardIds })
    })
    console.log(
      `[main] MCP control channel on 127.0.0.1:${controlChannel.port}`
    )
  } catch (err) {
    console.error('[main] failed to start MCP control channel:', err)
  }
  void writeMcpServerPointer(userDataDir)

  trayController = createTrayController({
    userDataDir,
    boards: () => listBoards(db),
    window: () => mainWindow,
    isQuitting: () => quitting,
    onOpenBoard: (boardId) => mainWindow?.webContents.send(IPC.trayOpenBoard, boardId)
  })

  applyCsp()
  createWindow()
  console.log(`[main] ${APP_CODENAME} ready - ${dbInfo()} @ ${dbPath}`)

  // Orphaned-file GC, well after boot so it never competes with the
  // first paint. Age-floored (1 h) so in-flight attachment writes and
  // this session's still-undoable deletes are never touched.
  setTimeout(() => {
    void sweepOrphanedFiles({ db, attachmentsRoot, backgroundsRoot })
      .then((s) => {
        if (s.removedAttachmentDirs > 0 || s.removedBackgroundEntries > 0) {
          console.log(
            `[gc] swept ${s.removedAttachmentDirs} orphaned attachment dir(s), ` +
              `${s.removedBackgroundEntries} stale background file(s)`
          )
        }
      })
      .catch((err) => console.warn('[gc] sweep failed:', err))
  }, 15_000)

  // A Kanbini that stays open for days still gets its daily backup.
  setInterval(() => {
    void serialExport(() => dailyBackup(db, userDataDir, exportRoot, false)).catch((err) =>
      console.warn('[main] daily backup failed:', err)
    )
  }, 60 * 60 * 1000)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// before-quit handler: auto-export (M4-A) → control-channel shutdown →
// app.exit(). before-quit doesn't await, so we preventDefault, run the
// async cleanup, then call app.exit(0) which bypasses the hooks and
// terminates immediately. A `quitting` latch keeps the re-entered
// before-quit (from the eventual quit/exit) from looping.
let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  event.preventDefault()
  void (async () => {
    if (dbForQuit && userDataDirForQuit && exportRootForQuit) {
      const qdb = dbForQuit
      const qdir = userDataDirForQuit
      const qroot = exportRootForQuit
      try {
        const summary = await serialExport(() => exportToFolder(qdb, qdir, qroot))
        console.log(
          `[main] auto-export → ${summary.destRoot} (` +
            `${summary.counts.boards} boards, ` +
            `${summary.counts.cards} cards, ` +
            `${summary.counts.attachments} attachments)`
        )
        // Only after a good export: the backup is a copy of it.
        try {
          await serialExport(() => dailyBackup(qdb, qdir, qroot, true))
        } catch (err) {
          console.error('[main] daily backup failed:', err)
        }
      } catch (err) {
        console.error('[main] auto-export failed:', err)
      }
    }
    if (controlChannel) {
      try {
        await controlChannel.shutdown()
      } catch (err) {
        console.error('[main] control channel shutdown failed:', err)
      }
      controlChannel = null
    }
    app.exit(0)
  })()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
