# Kanbini - Design & Architecture

Offline, single-user, free and open-source (MIT) desktop kanban app with a
local MCP server. Clean-room (no Planka/Trello code or assets). Windows is
the primary target; macOS and Linux build from the same Electron codebase.

This document describes the desktop app, and its rules (offline,
single-user, no accounts) are the desktop app's. The **web edition**
(`apps/web`) is a separate, opt-in deliverable: the same app served to a
browser from a self-hosted Docker container, with accounts and shared
workspaces. It builds from the desktop sources without changing them; its
design is in `apps/web/DECISIONS.md`.

---

## 1. Goals / non-goals

**Goals**
- Trello/Planka-class kanban: boards -> lists -> cards, with labels, due
  dates, priorities, checklists, comments, and local attachments + cover
  images.
- 100% offline. No accounts, auth, network, telemetry, or cloud.
- A local **MCP server** so an AI can read and modify the board; edits
  stream into the open UI live.
- First-class **plain-text export/import** (Markdown + JSON) - data
  ownership is a product value, not a footnote.
- One codebase across desktop OSes.

**Non-goals** (for the desktop app)
- Multi-user / real-time collaboration / sharing / accounts / SSO /
  email / webhooks / cloud sync. (Cloud sync could come later for a
  mobile companion; not in scope now.) Sharing, accounts and live
  collaboration live in the self-hosted web edition (`apps/web`) instead.

---

## 2. Licensing / IP

- License: **MIT** - free and open source.
- **Clean-room only.** No source, assets, names, or logos from Planka
  (restrictive "Fair Use License"), Trello, or others. Concepts and UX
  patterns may inspire; all code is written fresh.
- **Permissive dependencies only** (MIT/Apache/BSD or similar). No
  GPL/AGPL/source-available code in the shipped artifact.

---

## 3. Persistence - SQLite with plain-text export

**Source of truth: SQLite** (`better-sqlite3` + Drizzle), a single file in
Electron `userData`, WAL mode, single writer (the main process).
Transactional, fast to search and reorder, trivial to back up (copy one
file), and strongly typed through the ORM.

**Plain-text layer (core, not optional):**
- **Export:** a deterministic dump of the whole workspace - `kanbini.json`
  (all tables) + `cards/<id>.md` (description bodies) + attachment file
  copies. Human-readable, diff-able, git-able.
- **Import:** reads that tree back into SQLite, losslessly (verified
  byte-for-byte by `pnpm --filter @kanbini/desktop run test:roundtrip`).
- SQLite stays authoritative at runtime; export runs on demand and
  automatically on quit.

Attachments live under `userData/attachments/<id>/`, referenced by id and
served to the renderer through the `kanbini-file://` scheme; they are
copied into the export tree.

---

## 4. Shell - Electron

Electron gives a single-language TS stack (renderer + main + MCP), trivial
`better-sqlite3` integration, consistent Chromium rendering, and mature
packaging. It is pinned to the newest release with a working prebuilt
`better-sqlite3` (currently 41); re-probe before any bump.

Hardening: `contextIsolation: true`, `nodeIntegration: false`, sandbox
where possible, a strict typed preload bridge (minimal surface), a strict
CSP, and no remote content.

---

## 5. Architecture

```
+---------------------------- Electron ----------------------------+
| MAIN (Node/TS) - single SQLite writer                            |
|  - better-sqlite3 + Drizzle (WAL)                                |
|  - domain/service layer (zod-validated)                          |
|  - ipcMain.handle(...) typed handlers for the renderer           |
|  - control channel (127.0.0.1 + bearer token) for MCP            |
|  - change-event bus -> renderer (live updates)                   |
|  - plain-text export/import                                      |
|                                                                  |
| PRELOAD - minimal typed bridge (contextBridge)                   |
|                                                                  |
| RENDERER (React + Vite + ShadCN) - kanban UI                     |
|  - calls main via typed IPC; subscribes to change events         |
+------------------------------------------------------------------+
            ^ control channel (loopback only, token-gated)
+-----------+--------- MCP server (separate Node/TS, stdio) -------+
| @modelcontextprotocol/sdk, spawned by the AI client. Tools ->    |
| app control channel -> service layer -> SQLite -> live UI event. |
| When the app is closed, the read tools fall back to the plain-   |
| text export tree; writes return a clear "app not running" error. |
+------------------------------------------------------------------+
```

**Single-writer principle:** all writes (UI and AI) funnel through the
main-process service layer. One consistency owner, one migration owner,
and the open UI reflects AI changes live. The MCP<->app channel is the
core piece of design work.

---

## 6. Data model

`project`, `board`, `list`, `card`, `label`, `card_label`,
`card_dependency`, `checklist`, `checklist_item`, `comment`,
`attachment`, `activity`, `template`.
- ids: UUIDv7 (`TEXT`) - sortable, no central sequence.
- ordering: a `position` fractional-index string on orderable rows -
  O(1) reorder, no renumbering or drift.
- `activity` records what changed and when (also feeds AI context).
- `comment.author` is nullable and tagged `ai` for AI-authored notes.
- `template` (JSON) - board/list blueprints.
- `card.repeat` - JSON `{ unit, every }` (null = one-off). Completing a
  repeating card adds the next one; the undo recorder records that as a
  second entry in the same group, so one Ctrl+Z undoes both.
- `card.copy_buttons` - JSON list of one-click copy buttons (`{ id, label,
  kind: 'text', text }` or `{ id, label, kind: 'files', attachmentIds }`),
  null = none. An AI sets them up; a files button only names the card's
  own attachments, and reads hide ids whose attachment is gone (so an undo
  of the delete brings the file back to the button). Main copies (the
  renderer sends the button id, never a path); files go on the Windows
  clipboard through a short PowerShell / .NET script.
- `card_dependency (card_id, blocker_id)` - "waiting on" links: the card
  is blocked while the blocker is neither completed nor archived. Links
  may cross boards; self-links and cycles are rejected in the service
  layer; both ends cascade on delete (undo snapshots carry the links).

The full schema lives in `/packages/db`.

---

## 7. MCP tool surface

All tools are `kanbini_`-prefixed, zod-validated, and routed through
main's `mutate` method on the control channel (the same discriminated
union as the renderer IPC). Writes are grouped into one tool per thing
with an `action` argument (board card #13: 42 single-purpose tools became
15), and each action is an entry in `apps/mcp/src/ops.ts`, so adding one
is a single entry there. Nothing in the `manage` tools deletes: every
delete is `kanbini_delete`, so a client can allow the manage tools and
still ask before deletes:

- **Read:** `kanbini_list_boards`, `kanbini_get_board` (also one list,
  filtered and paged, with `listId`), `kanbini_get_card`,
  `kanbini_search_cards`, `kanbini_get_agenda`, `kanbini_list_archived`.
- **Cards:** `kanbini_manage_card`: create (optional starting
  `priority`, labels, checklists, copy buttons), update (incl.
  `collapsed`), move, copy, archive, set_labels, add_blocker,
  remove_blocker.
- **Lists and boards:** `kanbini_manage_list` (create; update: name,
  colour, card limit, sort mode, on-enter rule, `cardDensity`,
  `visibleCardLimit`; move; archive) and `kanbini_manage_board`
  (create, update, archive).
- **Checklists and comments:** `kanbini_manage_checklist` (create with
  items, rename, add_item, update_item, move_item) and
  `kanbini_manage_comment` (post forces `author='ai'`, update).
- **Labels:** `kanbini_manage_label` (create, update; colours by palette
  name or raw CSS).
- **Attachments:** `kanbini_add_attachment` (from an absolute path or
  inline utf8 / base64 content). It and kanbini_delete's `attachment`
  use dedicated file-aware control-channel methods rather than `mutate`,
  because they write and remove files as well as rows, so they aren't
  batch steps.
- **Deletes:** `kanbini_delete` (`what`: card, list, board, label,
  checklist, checklist_item, comment, attachment).
- **`kanbini_batch`:** any number of manage-tool steps (`{ tool, action,
  ...args }`) as one transaction and one undo step.

Display settings (`collapsed`, `cardDensity`, `visibleCardLimit`) never
hide anything from the AI: the board view always returns every card.

Each write fires `broadcastChange(boardId)` so open renderers refetch and
AI edits appear live. Stdio transport means the same server works for any
MCP client without changes. See [`MCP.md`](MCP.md) for client setup and
the smoke/explore scripts.

Two MCP prompts (`plan_my_day`, `log_work`) phrase common requests for
clients that list prompts; they add no channel methods.

**Claude Code plugin.** `plugins/kanbini/` (listed by the repo-root
`.claude-plugin/marketplace.json`) packages the server for Claude Code
with slash commands and a conventions skill. It carries no copy of the
server: main writes `<userData>/mcp-server.json` on every launch with
the command that runs the installed app's bundled server, and the
plugin's zero-dependency launcher execs it. The plugin therefore needs
no token or path and always matches the installed app's version.

---

## 8. Feature scope

**Included:** boards; lists (active/closed, colour, card limit, on-enter
automations, per-list sort: manual / created / added-to-list / due /
title / priority, compact cards, show-first-N with "Show more", and each
list scrolling on its own); cards (title, Markdown description, due date +
done state, priority, cover, collapse to a one-line summary, archive);
labels + filtering; checklists; comments; local attachments; drag-and-drop
reorder/move; multi-select (Ctrl/Cmd-click, Shift-click range) with bulk
actions + group drag; swimlanes; board/list templates; cross-board search +
command palette; undo/redo; board backgrounds + zoom; plain-text
export/import; Trello import; settings; the MCP server. Opt-in and off by default: link previews and one-way Obsidian
export.

**Possible later:** custom fields; sub-tasks / linked cards; saved
filters and views; more AI-native helpers; optional encrypted cloud sync
for a future mobile companion.

**Out of scope by definition (desktop app):** anything multi-user or
online. Those needs go to the self-hosted web edition (`apps/web`).

---

## 9. Packaging

electron-builder produces a Windows NSIS installer, a portable folder
(`.zip`) and a one-file portable `.exe` that unpacks itself per run;
macOS `.dmg` and Linux AppImage build from the same codebase (Windows is
the primary tested target). Auto-update is off; updates are a manual
download. `better-sqlite3` is the only native dependency (asar-unpacked).
Node-side DB tooling uses the built-in `node:sqlite` to avoid a dual-ABI
install. Code signing and macOS notarization are deferred, so builds ship
unsigned. First run creates the data dir, runs migrations, and seeds a
sample board. See [`PACKAGING.md`](PACKAGING.md).

---

## 10. Known limitations

- Large-list virtualization is deferred. Long lists are handled by each
  list scrolling on its own plus the "show first N" limit (per list, or
  automatic: a list of more than 30 cards shows its first 20 unless it
  says otherwise or Settings > Cards turns that off); every card that IS
  on screen is still mounted.
- Archived cards and lists have no screen in the app yet. The AI can list
  and restore them (`kanbini_list_archived`), and Ctrl+Z undoes an
  archive.
- The per-list card limit (show first N) is ignored in swimlane mode.
- Undo of a cross-list card move does not reverse a list's on-enter
  automation (a two-step manual fix for now).
- Builds are unsigned (code signing deferred).
