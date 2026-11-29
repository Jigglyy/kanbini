# Kanbini · MCP integration

This is how Claude (Desktop, Code, or any MCP client) reads **and
mutates** the running Kanbini app's boards: read tools, a full write
surface, and multi-board discovery + creation. Every AI edit flows
through main, fires `broadcastChange`, and shows up live in the open
renderer.

This page covers the desktop app (stdio server, loopback control
channel). The self-hosted **web edition** serves the same tools over
HTTPS, one endpoint per workspace with a personal bearer token (viewers
get the read tools only); see "AI tools (MCP)" in
[`apps/web/README.md`](../apps/web/README.md).

---

## Architecture

```
  Claude Desktop / Code (or any MCP client)
       │
       │ stdio (MCP protocol)
       ▼
  @kanbini/mcp                ─ reads <userData>/mcp.json for { port, token }
  (bundled Node ESM file)
       │
       │ HTTP POST 127.0.0.1:<port>/rpc
       │ Authorization: Bearer <token>
       │ { "method": "...", "params": {...} }
       ▼
  Electron main · control channel server
       │
       ▼
  getBoardView / getCardView / mutate (reads + writes)
```

- **Stdio transport** because that's what Claude Desktop / Code
  launch directly - one process per MCP server, no port management
  on the client side.
- **127.0.0.1 control channel** because main owns the live SQLite
  connection (DESIGN §5 single-writer). The MCP process never opens
  the DB itself, so there's exactly one source of truth.
- **Bearer token** from a 32-byte hex file in `userData`, persisted
  at mode `0o600`. Without it, any local process could write to the
  board.
- **Discovery via `mcp.json`** - the running app publishes
  `{ port, token, pid }` on start and removes the file on quit, so
  the MCP server can detect "app offline" cleanly (and surface it
  as a structured tool error instead of hanging).
- **Launch pointer `mcp-server.json`** - the app also writes how to
  start ITS OWN bundled server (`{ command, args, env?, version,
  writtenAt }`, the same entry Settings -> AI integration shows) on
  every launch, and keeps it on quit. The Claude Code plugin's launcher
  reads it, so the plugin needs no path or token. It holds no secret.

---

## Claude Code plugin (easiest for Claude Code)

The repo is also a Claude Code plugin marketplace. In Claude Code:

```text
/plugin marketplace add Jigglyy/kanbini
/plugin install kanbini@kanbini
```

The plugin (`plugins/kanbini/`) bundles:

- **The MCP server**, started by a zero-dependency launcher
  (`server/launch.mjs`) that reads `<userData>/mcp-server.json` and runs
  the server that ships inside the installed app. So there's nothing to
  configure, and the tools always match the app's version. Needs Kanbini
  opened once (to write the pointer) and Node.js 18+ on PATH for the
  launcher.
- **Slash commands**: `/kanbini:agenda [days]`, `/kanbini:new-card
  <text>`, `/kanbini:log [board]` (write up this session's work as a
  completed card).
- **A conventions skill** Claude loads on its own when you talk about
  your boards (find ids, move rather than recreate, archive rather than
  delete, local-midnight due dates, palette colour names).

Plugin tools are named `mcp__plugin_kanbini_kanbini__<tool>` in
permission rules. If you configured `kanbini` by hand before, remove
that entry so the tools don't appear twice. See
[`plugins/kanbini/README.md`](../plugins/kanbini/README.md).

---

## Build the MCP server

The MCP server is a separate Node process. Bundle it once:

```sh
pnpm install
pnpm --filter @kanbini/mcp run build
```

That produces `apps/mcp/dist/index.js` - a single ESM file with a
shebang, runnable as `node apps/mcp/dist/index.js`. Node 18 or newer
required (built-in `fetch`).

---

## Using the installed app (no repo, no Node.js)

Everything below assumes a repo checkout. If you installed Kanbini from
the installer instead, you don't need any of it - the app ships the
server bundle and the runtime that executes it.

Open **Settings -> AI integration** and copy the snippet. It looks like
this, with your own install path filled in:

```json
{
  "mcpServers": {
    "kanbini": {
      "command": "C:\\Users\\<you>\\AppData\\Local\\Programs\\Kanbini\\Kanbini.exe",
      "args": ["C:\\Users\\<you>\\AppData\\Local\\Programs\\Kanbini\\resources\\mcp\\index.js"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

`ELECTRON_RUN_AS_NODE=1` tells Electron to behave as a plain Node
runtime and run the script instead of opening a window. That is how the
installed app avoids requiring a separate Node.js install - it already
contains one. Without the env var Electron boots a second copy of the
UI and the client waits forever for a handshake.

The portable folder (`.zip`) works the same way, with paths inside
wherever you extracted it. So do the macOS app
(`/Applications/Kanbini.app/Contents/MacOS/Kanbini` and
`.../Contents/Resources/mcp/index.js`) and the Linux `.deb`
(`/opt/Kanbini/kanbini` and `/opt/Kanbini/resources/mcp/index.js`). On
a Mac, move the app into Applications before copying the snippet: run
straight from Downloads, macOS starts it from a random temporary path.

The **one-file portable `.exe`** is the exception. It unpacks itself
into a fresh temp folder on every launch and deletes it on exit, so its
own `Kanbini.exe` can't run the server: the path would go stale every
run, and a server still running from it would keep the temp folder
from being cleaned up. Instead it copies the server bundle to
`%APPDATA%\Kanbini\mcp-server\index.js` on each launch and the snippet
runs it with the system `node`:

```json
{
  "mcpServers": {
    "kanbini": {
      "command": "node",
      "args": ["C:\\Users\\<you>\\AppData\\Roaming\\Kanbini\\mcp-server\\index.js"]
    }
  }
}
```

A Linux **AppImage** does the same: it mounts itself at a new
`/tmp/.mount_*` folder on every launch, so it stages the bundle to
`~/.config/Kanbini/mcp-server/index.js` and the snippet uses `node`.

So with the one-file `.exe` or the AppImage, Node.js 18+ has to be
installed (Settings says so). The path never changes, so the config survives updates, and
the server still answers reads from the export while the app is closed.

---

## Configure Claude Desktop

Edit your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add a `kanbini` entry under `mcpServers`. Use the absolute path to
the bundled file. (This is the repo-checkout form, which runs on the
`node` you already have; for an installed Kanbini use the snippet from
Settings -> AI integration instead.)

```json
{
  "mcpServers": {
    "kanbini": {
      "command": "node",
      "args": ["C:\\Users\\<you>\\Kanbini\\apps\\mcp\\dist\\index.js"]
    }
  }
}
```

(On macOS / Linux the path is `/Users/<you>/Kanbini/apps/mcp/dist/index.js`.)

Quit Claude Desktop fully and reopen. The Kanbini tools
(`kanbini_list_boards`, `kanbini_get_board`, `kanbini_get_card`, plus
the write tools) should now appear in the tool picker.

---

## Configure Claude Code

In any project's repo, add a `.mcp.json`:

```json
{
  "mcpServers": {
    "kanbini": {
      "command": "node",
      "args": ["/absolute/path/to/Kanbini/apps/mcp/dist/index.js"]
    }
  }
}
```

Or run with a CLI flag in a one-off session - see the Claude Code
docs for the exact flag your version supports.

---

## Verify end-to-end

With the Kanbini app running, drive the bundled MCP server as a
stdio client and call both tools:

```sh
pnpm --filter @kanbini/mcp run smoke
```

Expected output (tool list truncated for brevity):

```
connected
tools: kanbini_list_boards, kanbini_get_board, kanbini_get_card, …
kanbini_list_boards → 1 board(s)
kanbini_get_board → board "Welcome Board", 3 lists
kanbini_get_card → "Drag a card to another list", 0 activity rows
done
```

If the desktop app isn't running, **read tools fall back to the
last on-disk export**. The response is prefixed with a
one-line `[NOTE]` so the AI knows it's reading a snapshot:

```
[NOTE] Kanbini desktop app is closed. Reading from the last on-disk
export (snapshot from 2026-05-25T14:32:01.000Z). Writes need the
app open.

{ "lists": [ ... ] }
```

If no export exists yet (the app has never run), reads error too
with a message pointing the user at how to fix it. Writes always
error when the app is closed - surface a clear "open the app" hint
to the user.

---

## Tools

### Read

#### `kanbini_list_boards`

Enumerate every board in the database. Call this first to discover
`boardId`s before `kanbini_get_board`.

(No arguments.)

Returns an array of summaries:

| Field          | Type      | Notes                                                    |
|----------------|-----------|----------------------------------------------------------|
| `id`           | `string`  | UUIDv7.                                                  |
| `projectId`    | `string`  | Internal; the UI hides projects.              |
| `name`         | `string`  |                                                          |
| `description`  | `string \| null` |                                                   |
| `archived`     | `boolean` | Archived boards are returned too; filter client-side.    |
| `position`     | `string`  | Fractional-index, ascending.                             |
| `listCount`    | `number`  | Non-closed lists.                                        |
| `cardCount`    | `number`  | Non-archived cards across all lists on the board.        |
| `createdAt`    | `number`  | Epoch ms.                                                |
| `updatedAt`    | `number`  | `MAX(board.updatedAt, latest activity-log entry)` - sort by this for "recently used". |

Returns `[]` if no boards exist yet.

#### `kanbini_get_board`

Returns one board: its labels, and every list with its cards. By
default each card is one short line, so even a board with hundreds of
cards fits in one read (the full view of a 400-card board was about
1.8 MB):

```json
{"board":{"id":"...","name":"Dice Inc"},"labels":[{"id":"...","name":"Bug","color":"..."}],
 "lists":[{"id":"...","name":"To Do","cardCount":75,"wipLimit":10,"cards":[
   {"number":142,"title":"Fix login","due":"2026-11-07","priority":"high","labels":["Bug"],
    "checklist":"2/5","description":true,"comments":3,"blocked":true}]}]}
```

A card carries `number` and `title`, plus only what applies:
`completed`, `due` (YYYY-MM-DD), `priority`, `labels` (names),
`checklist` (ticked/total), `description: true`, `comments` /
`attachments` counts, `blocked`, `repeat`. Cards are named by number
(pass `#142` with the board to any tool); `kanbini_get_card` has the
rest. List fields at their defaults are left out too.

| Argument  | Type     | Required | Notes                                                      |
|-----------|----------|----------|------------------------------------------------------------|
| `boardId` | `string` | no       | Board id or exact name. Defaults to the first board; required with `listId`. |
| `cardsPerList` | `number` | no  | Cards shown per list (default 50); a longer list reports `moreCards`. |
| `detail`  | `"summary" \| "full"` | no | `full` returns every card with all of its content (the renderer's shape). Large on a big board. |

Archived cards are left out. Archived lists are included with
`closed: true` and no cards. Returns `null` if the board doesn't
match anything.

**One list, filtered and paged.** Pass `listId` (id or exact name) and
the read returns only that list's cards, as the same one-line summaries
(or `detail: "full"`):

| Argument  | Type     | Notes |
|-----------|----------|-------|
| `listId`  | `string` | List id or exact name. |
| `status`  | `"open" \| "completed" \| "all"` | Default `all`. |
| `label`   | `string` | Label name or id the card carries. |
| `priority` | `string` | `low` / `medium` / `high` / `urgent`, or `none`. |
| `dueFrom` / `dueTo` | `string` | YYYY-MM-DD, inclusive. A card with no due date never matches. |
| `hasDue`  | `boolean` | |
| `query`   | `string` | Text in the title or description, any case. |
| `limit` / `offset` | `number` | Page size (default 50, max 200) and start. |

Returns `{ boardId, list: { id, name, cardCount }, matched, offset,
cards, more? }`; `more: true` means another page follows. The filters
without a `listId` are an error rather than silently ignored.

#### `kanbini_get_card`

Returns one card with its content, including its "waiting on" links:
`blockedBy` (cards it waits on) and `blocking` (cards waiting on it),
each `{ cardId, title, completed, archived, boardId, boardName,
listName }`, oldest link first. A card is blocked while any `blockedBy`
card is neither completed nor archived.

To keep the read small it leaves out the app's internal fields (list
positions, attachment storage paths and dates, ids that point back at
the card) and returns only the last 5 activity entries, with
`olderActivity` counting the rest; `history: true` returns them all (up
to the app's 30).

| Argument | Type     | Required | Notes                                                        |
|----------|----------|----------|--------------------------------------------------------------|
| `id`     | `string` | yes      | The card's id, its number (`#142` / `142`), or its exact title (any case). |
| `boardId` | `string` | with a number or title | The board the card is on. Ignored for an id. |
| `history` | `boolean` | no | `true`: every recent activity entry, not just the last 5. |

Every card carries `number`: the short `#N` the app shows on it,
counted per board (every board has its own #1, #2, ...) and never
reused on that board, and `boardId`, the board that number is on. A card moved to another board takes that board's
next number. Users refer to cards that way, so passing `#142` with its
`boardId` here is how the AI turns a number into the id the write
tools take. A number without `boardId` is an error that names the
boards with that number, so a caller holding a number from before
numbers were per board can't land on the wrong card.
`kanbini_search_cards` also matches a `#142` query (each board's #142
first, `matchKind: "number"`, with its `boardName`).

Works for archived cards too. Returns `null` if the id, or the number
on that board, doesn't exist.

#### `kanbini_get_agenda`

What's on the user's plate across **every** board in one call, so the
AI doesn't have to walk each board to answer "what's overdue?" or "what
did I finish this week?". The same read powers the Agenda panel on the
app's home screen.

| Argument        | Type     | Required | Notes                                                  |
|-----------------|----------|----------|--------------------------------------------------------|
| `upcomingDays`  | `number` | no       | Days after today that count as upcoming. 1-60, default 7. |
| `completedDays` | `number` | no       | Days before today (plus today) that count as recently completed. 1-60, default 7. |
| `limit`         | `number` | no       | Cap per section. 1-100, default 50. `totals` still counts everything. |

Returns `{ dayStart, upcomingDays, completedDays, overdue, today,
upcoming, completed, totals }`:

- `overdue`: open cards due before today.
- `today`: open cards due today.
- `upcoming`: open cards due in the next `upcomingDays`.
- `completed`: cards marked complete in the window, newest first.
- The three due sections sort soonest first, then by priority (urgent
  first).
- Each item is `{ cardId, title, boardId, boardName, boardColor, listId,
  listName, dueAt, priority, completedAt, blocked }`. `completedAt` is
  set only in `completed`; `blocked` is true while the card waits on a
  card that's still open (always false in `completed`).
- `totals` gives each section's full size, even when `limit` trimmed the
  array.

"Today" is the local calendar day on the user's machine, and `dayStart`
is its midnight (epoch ms). Due dates are stored as local midnight of
the due day. Archived cards, archived lists, and archived boards are
left out, same as search. A card's completion time comes from its
activity feed, so a card that was already complete when it was imported
(Trello, a template) never shows under `completed`. Falls back to the
on-disk export when the app is closed, like the other reads.

#### `kanbini_list_archived`

What a board has put away. Archived cards and lists don't show on the
board, in search, or in the home counts; in the app they're under the
board's pencil menu > **Archived...**, and from an AI this is how to
find them again.

| Argument  | Type     | Required | Notes |
|-----------|----------|----------|-------|
| `boardId` | `string` | yes      | Board id or exact name. |

Returns `{ boardId, lists, cards }`:

- `lists`: archived lists by board position, each
  `{ id, name, color, cardCount }` (`cardCount` = live cards inside,
  which come back with the list).
- `cards`: archived cards, most recently touched first, each
  `{ id, title, listId, listName, listClosed, updatedAt }`. When
  `listClosed` is true the card is in an archived list, so restoring
  the card alone won't make it visible.

Returns `null` for an unknown board id (a name that matches no board is
an error listing the boards). Restore with the `archive` action of
`kanbini_manage_card` / `kanbini_manage_list` and `archived: false`.
Falls back to the on-disk export when the app is closed, like the other
reads.

### Write

Writes are grouped into one tool per thing, each with an `action`
argument that picks what to do (`kanbini_manage_card` with `action:
"move"`, and so on). Each action takes its own arguments, listed below;
an argument the action doesn't take is an error naming the ones it does.
Nothing in the `manage` tools deletes: every delete is `kanbini_delete`,
so a client can let the AI change things freely and still ask before it
deletes anything (it's the only write tool marked destructive).
All of them return `{ id, boardId }` (the affected entity + its board,
for scoped refetch). Every successful write fires
`broadcastChange(boardId)` on the desktop side, so the open
renderer reflects the edit live.

**Names, numbers and titles instead of ids.** Every tool that takes a
card also accepts its number (`#142` or `142`) or its exact title (any
case), and every tool that takes a list or label accepts its exact
name, together with a `boardId` argument naming the board (its id or
exact name; numbers are counted per board). Boards can be named by name
wherever a board id goes. A checklist item can be named by its card and
its text or place (`update_item`). The MCP server looks them up (one
board read per call) and turns them into ids, which saves the AI a
search or a card read before most changes; a number, name or title
without a board, one that matches nothing (the error lists what's
there), or one two cards or open lists share (the error names their
numbers) is an error, never a guess. Due dates are days, `due`
(YYYY-MM-DD); the app stores local midnight.

#### `kanbini_manage_card`
One card, chosen with `action`: `create`, `update`, `move`, `copy`,
`archive`, `set_labels`, `add_blocker`, `remove_blocker`.
Every action but `create` takes the card as `id`.

##### `create`
Create a whole card in one call (one undo step). It goes at the end of
the list unless `beforeId` / `afterId` place it.

| Argument   | Type     | Required | Notes                                                                       |
|------------|----------|----------|-----------------------------------------------------------------------------|
| `listId`   | `string` | yes      | List id or name (with `boardId`).                                           |
| `boardId`  | `string` | no       | Needed for list / label names and card numbers.                             |
| `title`    | `string` | yes      | Min length 1.                                                               |
| `description` | `string` | no    | Markdown.                                                                   |
| `due`      | `string` | no       | YYYY-MM-DD.                                                                 |
| `priority` | `string` | no       | One of `low` / `medium` / `high` / `urgent`; omit for unprioritised.        |
| `labels`   | `string[]` | no     | Label names or ids on that board.                                           |
| `checklists` | `{ name, items?: string[] }[]` | no | Each becomes a checklist with those items.                |
| `repeat`   | `object` | no       | As in `update`.                                                             |
| `completed` | `boolean` | no     |                                                                             |
| `copyButtons` | `{ label, text }[]` | no | Text copy buttons (see below). A new card has no files yet, so files buttons go on with `update`. |
| `beforeId` / `afterId` | `string` | no | The card directly above / below it.                                 |

##### `update`
Patch one or more card fields. Omit fields you don't want to change.

| Patch field           | Type             | Notes                              |
|-----------------------|------------------|------------------------------------|
| `title`               | `string`         | Min length 1.                      |
| `description`         | `string \| null` | Markdown. `null` clears.           |
| `due`                 | `string \| null` | YYYY-MM-DD. `null` clears.         |
| `completed`           | `boolean`        | Toggles the checkbox.              |
| `coverAttachmentId`   | `string \| null` | Set or clear the cover banner.     |
| `priority`            | `"low" \| "medium" \| "high" \| "urgent" \| null` | `null` clears. |
| `collapsed`           | `boolean \| null` | How the card is drawn in its list: `true` compact, `false` always full, `null` follows the list's `cardDensity`. Display only. |
| `repeat`              | `{ unit, every } \| null` | Make the card repeat: `unit` is `day`, `week`, `month`, or `year`; `every` is 1-99. `null` stops it. |
| `copyButtons`         | `button[] \| null` | The card's whole list of copy buttons (below). `[]` or `null` removes them all. |

**Copy buttons.** One-click buttons on the card that put something on
the user's clipboard, for things they'll paste somewhere else: a prompt,
a command, the images for a post. Each is `{ label, text }` (copies the
text) or `{ label, files }`, where `files` names attachments of the same
card by id or file name (copies those files: on Windows as files, pasted
into Explorer, a chat or an upload box, with a single image also as a
picture; elsewhere a button copies one image as a picture). Up to 12
buttons, 50 files each, labels up to 60 characters. `copyButtons`
replaces the whole list, so to keep a button pass it back with its `id`
(from `kanbini_get_card`'s `copyButtons`, stored as `{ id, label, kind:
"text", text }` or `{ id, label, kind: "files", attachmentIds }`). The
buttons show on the card in its list and in the card detail, where the
user can remove one; a files button whose attachments were all deleted
stops showing. The control channel's `card.update` takes the stored
form and refuses an attachment of another card.

**Repeating cards.** Completing a card that has a `repeat` rule (by
`completed: true`, a bulk complete, or moving it into a list whose
on-enter rule completes cards) adds the next one: same title,
description, labels, priority, and checklists with every item unticked,
due one repeat after the old due date (stepping on until it's in the
future; from today if the card had no due date). It goes to the list the
card was worked in (for a move, the list it came from). The rule moves to
the new card, so the finished one never repeats twice. In the app, one
Ctrl+Z undoes the completion and removes the new card together.

##### `move`
Move a card between lists, or reorder within its list.

| Argument    | Type             | Notes                                              |
|-------------|------------------|----------------------------------------------------|
| `id`        | `string`         | Card to move.                                      |
| `toListId`  | `string`         | Destination list.                                  |
| `beforeId`  | `string \| null` | Card that should sit immediately ABOVE the moved card. |
| `afterId`   | `string \| null` | Card that should sit immediately BELOW.            |

Both are named from the moved card's point of view: to put a card right
under card Y, pass `beforeId: Y`. One neighbour is enough (the server
fills in the other from the list's current order); omit both to append
to the end. Server mints the fractional-index position between the two
neighbours - concurrent moves never collide. A move to a list on another board gives the card that board's
next number (numbers are per board); undo gives the old one back. Its
labels follow by name: the other board's label with the same name (any
case), or a new one there in the same colour.

##### `copy`
Copy a card into any list, on its own board or another one.

| Argument    | Type             | Notes                                              |
|-------------|------------------|----------------------------------------------------|
| `id`        | `string`         | Card to copy.                                      |
| `toListId`  | `string`         | Where the copy goes.                               |
| `title`     | `string`         | Optional new title; default is the original's.     |
| `beforeId`  | `string \| null` | Card that will sit directly ABOVE the copy.        |
| `afterId`   | `string \| null` | Card that will sit directly BELOW the copy.        |

The copy gets the description, due date, priority, repeat rule,
completion, labels (by name on another board, like a move), checklists
with their ticks, and attachments (sharing the original's files).
Comments, activity and "waiting on" links stay with the original. It
gets its own card number. Pass the original as `beforeId` to put the
copy right under it.

##### `archive`
Archive (`archived: true`) or restore (`archived: false`) a card. An
archived card leaves the board, search, and counts but keeps its list,
position, and everything attached, so restoring puts it back where it
was. Logged in the card's activity feed and undoable with Ctrl+Z.

| Argument   | Type      | Required |
|------------|-----------|----------|
| `id`       | `string`  | yes      |
| `archived` | `boolean` | yes      |

##### `set_labels`
Set, add or remove a card's labels.

| Argument    | Type       | Notes                                |
|-------------|------------|--------------------------------------|
| `id`        | `string`   | Card id or number.                   |
| `labelIds`  | `string[]` | Label ids or names. With the default mode, `[]` removes all labels. |
| `mode`      | `"replace" \| "add" \| "remove"` | Default `replace` (exactly these labels). |

Every id must be a label on the **card's own board**. An unknown id or
one from another board is rejected and nothing changes. Make a missing
label with `kanbini_manage_label` create.

##### `add_blocker`
Make card `id` wait on card `blockerId`. The app marks it "Blocked"
until the blocker is completed or archived.

| Argument    | Type     | Notes                                   |
|-------------|----------|-----------------------------------------|
| `id`        | `string` | The card that has to wait.              |
| `blockerId` | `string` | The card that has to be done first.     |

The two cards may be on different boards. Adding a link that exists is a
no-op. A self-link, or a link that would close a loop (`blockerId`
already waits on `id`, directly or through other cards), is rejected
and nothing changes. Undoable in the app.

##### `remove_blocker`
Same arguments. Removes the link; removing one that doesn't exist is a
no-op.

#### `kanbini_manage_list`
One list (column), chosen with `action`: `create`, `update`, `move`,
`archive`.

##### `create`
Append a list (column) to the right end of a board. Use the returned
`id` as the `listId` for a `kanbini_manage_card` create.

| Argument  | Type     | Required | Notes         |
|-----------|----------|----------|---------------|
| `boardId` | `string` | yes      |               |
| `name`    | `string` | yes      | Min length 1. |

##### `update`
Patch a list. Omit fields you don't want to change.

| Field            | Type                  | Notes |
|------------------|-----------------------|-------|
| `id`             | `string`              | List id. |
| `patch.name`     | `string`              | Rename. |
| `patch.color`    | colour `\| null`      | Header band + border; `null` clears it. |
| `patch.wipLimit` | positive int `\| null` | Work-in-progress cap; `null` removes it. The app blocks drags past it, but writes are NOT capped - check the card count before adding. |
| `patch.sortMode` | see below             | How the list orders its cards. |
| `patch.onEnter`  | `"complete" \| "uncomplete" \| null` | Runs when a card is moved in from another list. `null` removes the rule. |
| `patch.cardDensity` | `"full" \| "compact"` | `compact` draws every card in the list compact; a card opts out with `collapsed: false`. |
| `patch.visibleCardLimit` | 0-1000 `\| null` | Show at most this many cards, then "Show N more". `0` always shows every card. `null` (the default) is automatic: the app shows the first 20 cards of a list with more than 30 (Settings > Cards can turn that off). |

`cardDensity`, `visibleCardLimit`, and a card's `collapsed` are **display
settings**. The board view always returns every card with its full
content, so a limit never means the list is shorter than it looks. They
also stay out of the undo log, like Group by: Ctrl+Z never reverts a
collapse.

`sortMode` values: `manual` (drag order, the default), `created-asc` /
`created-desc`, `added-asc` / `added-desc` (when the card entered this
list), `due-asc` (soonest first, undated last), `title-asc` /
`title-desc`, `priority-desc` (urgent first). Switching back to
`manual` keeps the sorted order that was on screen as the new drag
order.

##### `move`
Reorder a list on its board.

| Argument   | Type             | Notes |
|------------|------------------|-------|
| `id`       | `string`         | The list to move. |
| `beforeId` | `string \| null` | List that will sit directly to its **left**. |
| `afterId`  | `string \| null` | List that will sit directly to its **right**. |

One neighbour is enough (the server fills in the other). Omit both for
the far right; pass only `afterId` = the first list for the far left.

##### `archive`
Archive or restore a whole list with its cards (`id`, `archived`).
Nothing is deleted, and restoring brings it back in its original slot.
Find archived lists with `kanbini_list_archived`.

#### `kanbini_manage_board`
One board, chosen with `action`: `create`, `update`, `archive`. `id`
is the board's id or exact name.

##### `create`
Create a new empty board (no lists, no cards). Auto-assigned to
Kanbini's default project (projects are hidden in the UI).
`id` and `boardId` in the result both equal the new board's id.

| Argument      | Type     | Required | Notes                                       |
|---------------|----------|----------|---------------------------------------------|
| `name`        | `string` | yes      | Min length 1.                               |
| `description` | `string` | no       | Optional short blurb shown on the home grid.|

##### `update`
Patch a board. Omit fields you don't want to change.

| Field         | Type                 | Notes                                        |
|---------------|----------------------|----------------------------------------------|
| `id`          | `string`             | Board id.                                    |
| `patch.name`        | `string`       | Rename.                                      |
| `patch.description` | `string \| null` | Home-picker blurb; `null` clears it.       |
| `patch.color`       | colour `\| null` | Accent on the home card + header; `null` clears it. |
| `patch.pinned`      | `boolean`      | Favourite to the top of the home picker.     |

##### `archive`
Archive or restore a board (`id`, `archived`). An archived board is
hidden from the home picker (still reachable with "Show archived") and
its cards drop out of search. Nothing is deleted.

#### `kanbini_manage_checklist`
A card's checklists and their items, chosen with `action`: `create`,
`rename`, `add_item`, `update_item`, `move_item`. Ids are in the card's
`checklists` (`kanbini_get_card`).

##### `create`
Add a checklist to a card, with its items in the same call.

| Argument | Type       | Required |
|----------|------------|----------|
| `cardId` | `string`   | yes      |
| `name`   | `string`   | yes      |
| `items`  | `string[]` | no (up to 200, in order) |

##### `rename`
Rename a checklist (`id`, `name`).

##### `add_item`
Append one item to an existing checklist.

| Argument       | Type     | Required |
|----------------|----------|----------|
| `checklistId`  | `string` | yes      |
| `text`         | `string` | yes      |

##### `update_item`
Change an item: its `text`, and/or tick it with `completed` (`true`
done, `false` open); pass at least one. Name the item by its `id`, or by
`cardId` (+ `boardId`) with its current text as `item` or its place as
`position` (1 = first); add `checklist` (its name) when the card has
more than one. So "tick Features on #3" is one call, without reading
the card first.

##### `move_item`
Move an item within its checklist or to another checklist
(`toChecklistId`, possibly on another card). `beforeId` / `afterId` are
the items that will sit directly above / below it, like a card move;
omit both for the end.

#### `kanbini_manage_comment`
Comments on a card, chosen with `action`: `post`, `update`.

##### `post`
Post a comment **as the AI** - author is forced to `'ai'`, so the
UI renders it with the AI badge.

| Argument | Type     | Required |
|----------|----------|----------|
| `cardId` | `string` | yes      |
| `body`   | `string` | yes      |

Body is Markdown.

##### `update`
Replace a comment's `body` (Markdown). Ids are in the card's
`comments`. The tool descriptions ask the AI to change a comment the
user wrote (author `null`) only when asked.

#### `kanbini_manage_label`
A board's labels, chosen with `action`: `create`, `update`.
Labels belong to one board.

##### `create`
`boardId`, `name`, `color` (required). Returns `{ id, boardId }`; put it
on cards with `kanbini_manage_card` set_labels. Check the board's existing
`labels[]` first to avoid near-duplicates.

##### `update`
`id` plus a `patch` of `name` and/or `color`. The change shows on
every card with the label.

#### `kanbini_add_attachment`
Attach a file to a card from **one** of two sources. Not a batch step:
it moves a file.

| Argument   | Type                 | Notes |
|------------|----------------------|-------|
| `cardId`   | `string`             | Required. |
| `path`     | `string`             | Absolute path to a local file; the app copies it in. Up to 100 MB. |
| `filename` | `string`             | With `content`: the name to store it under. Its extension sets the file type. |
| `content`  | `string`             | Inline data. |
| `encoding` | `"utf8" \| "base64"` | For `content`. Default `utf8` (text); `base64` for small binaries, up to 10 MB decoded. |

Relative paths are rejected (the app resolves the path in its own
process, where a relative path means something else). Inline filenames
are made safe as one path segment before touching disk, so a name like
`../../x` can't escape the attachment folder.

Returns the stored attachment (`id`, `filename`, `relPath`, `mime`,
`size`, ...) plus `boardId`. To make an image the card's cover, pass its
`id` as `coverAttachmentId` to a `kanbini_manage_card` update.

#### `kanbini_delete`
Deletes one thing for good, chosen with `what`; `id` names it (`#142`
for a card, or a list / label / board by name, with `boardId`). The
description steers the AI to archiving a card, list or board instead,
unless the user asks for a delete, and to say what goes first. Every
delete can be undone in the app with Ctrl+Z (on the board, or from the
boards home for a board), except an attachment's file.

| `what`           | Deletes |
|------------------|---------|
| `card`           | The card, its checklists, comments and attachment rows. The attachment files stay on disk until the app's startup cleanup sweep (after an hour). |
| `list`           | The list and every card in it. |
| `board`          | The board with every list, card and label. |
| `label`          | The label, which comes off every card that has it. |
| `checklist`      | The checklist and its items. |
| `checklist_item` | One item. |
| `comment`        | One comment. |
| `attachment`     | The attachment **and its file**; clears the card's cover if it pointed there. Not a batch step. |

#### `kanbini_batch`
Many changes in one call, applied as one: all of them or none, and one
Ctrl+Z in the app takes them all back.

| Argument  | Type     | Required | Notes |
|-----------|----------|----------|-------|
| `boardId` | `string` | no  | The default board for every step (id or name). |
| `steps`   | `array`  | yes | Up to 200 `{ tool, action, ...arguments }`. `tool` is a manage tool's name without `kanbini_` (`manage_card`, `manage_list`, ...) or `delete` (with `what` in place of `action`); the arguments are that action's. |

A create step can take `ref: "name"`; later steps pass `"$name"`
wherever an id goes. Lists and labels made earlier in the batch can also
be named by name.

```json
{"boardId":"Dice Inc","steps":[
  {"tool":"manage_list","action":"create","name":"Sprint 4","ref":"s4"},
  {"tool":"manage_card","action":"create","listId":"$s4","title":"Profile drags","labels":["Perf"],"ref":"prof"},
  {"tool":"manage_card","action":"add_blocker","id":"$prof","blockerId":"#142"},
  {"tool":"manage_card","action":"archive","id":"#97","archived":true},
  {"tool":"delete","what":"label","id":"Old"}]}
```

Every step is checked (arguments, names, numbers) before anything
changes; a step the app then refuses rolls the whole batch back. Either
way the error starts with `Step N (tool action)`. Returns `{ changes,
steps: [{ step, tool, action, id, ref? }] }`. Attachments can't be batched (they move
files). Up to 500 underlying changes per batch (a card with labels and a
checklist is several).

### Colours
Every tool that takes a colour accepts either a **palette name** -
`red`, `orange`, `amber`, `yellow`, `lime`, `green`, `teal`, `cyan`,
`sky`, `blue`, `indigo`, `purple`, `pink`, `rose` (case-insensitive) -
or a raw CSS colour string (32 characters max). Names resolve to the
exact swatch the app's colour pickers offer, so prefer them; a raw
colour still works, and the picker shows it as an extra swatch.

---

## Prompts

Two MCP prompts give clients that list prompts (Claude Desktop's prompt
picker, Claude Code's slash menu) a one-click start:

- `plan_my_day`: reads `kanbini_get_agenda` and suggests an order for
  today's work, without changing anything.
- `log_work` (optional `summary`, `board`): records the work just done
  as a completed card with a short write-up, asking which board when it
  isn't clear.

---

## Direct HTTP API (without MCP)

The same 127.0.0.1 control channel the MCP server speaks to is also a
documented local HTTP API, for consumers that don't talk MCP: your own
scripts, automation, a future mobile companion, etc. It's the *same*
dispatch table behind the MCP tools - no second server, no second
implementation.

Same rules as the MCP hop apply:

- **Loopback only** (`127.0.0.1`) and **bearer-token authenticated** on
  every request. Read `port` + `token` from `<userData>/mcp.json` (see
  Troubleshooting for where userData lives).
- **App must be running.** Unlike the MCP read tools (which fall back to
  the on-disk export when the app is closed, see Architecture), the HTTP
  API needs the live DB - reads and writes both require the app open.
- Writes land on the **same global undo stack** as everything else, so a
  user can Ctrl+Z an API-driven change. Writes over this channel (the AI
  and scripts alike) also form **one undo group per board**: everything
  sent since the user last changed something on that board (or since 5
  minutes of silence, or 500 changes) is undone by a single Ctrl+Z.
- The open board **glows the cards** each write touched, so a user
  watching sees what changed.

### Endpoints

| Method + path            | Maps to        | Body / query                          |
|--------------------------|----------------|---------------------------------------|
| `GET  /boards`           | `boards.list`  | -                                     |
| `GET  /boards/:id`       | `board.getView`| -                                     |
| `GET  /boards/:id/archived` | `board.archived` | -                                |
| `GET  /cards/:id`        | `card.get`     | `?boardId=` with a card number (`%23142`) |
| `GET  /search?query=&limit=` | `search.cards` | query string                      |
| `GET  /agenda?upcomingDays=&completedDays=&limit=` | `agenda.get` | query string (all optional) |
| `POST /mutate`           | `mutate`       | one mutation (the `zMutation` union)  |
| `POST /mutate/batch`     | `mutate.batch` | `zMutation[]` or `{ "mutations": [] }`|
| `POST /attachments`      | `attachment.add` | `{ cardId, path }` or `{ cardId, filename, content, encoding? }` |
| `POST /rpc`              | any method     | `{ "method": "...", "params": {} }`   |

`POST /rpc` is the original JSON-RPC envelope (what the bundled MCP
server uses); the REST routes are ergonomic aliases over the identical
methods. A mutation's shape is the discriminated union documented under
**Tools → Write** above (e.g. `{ "type": "card.create", "listId": "...",
"title": "..." }`).

`/mutate/batch` applies every mutation in **one transaction** recorded
as a **single undo group** - one round trip, atomic, and one Ctrl+Z
reverses the whole gesture. It rejects `restore` and `attachment.delete`
(the latter removes a file as well as a row, which is done per call).
A single `attachment.delete` through `POST /mutate` (or the
`attachment.delete` RPC method) deletes the file too.

Request bodies are capped at 16 MB, which leaves room for a 10 MB inline
attachment encoded as base64.

### Example

```sh
# discover (jq optional)
PORT=$(jq -r .port  "$APPDATA/Kanbini/mcp.json")   # Windows path shown
TOK=$(jq -r .token "$APPDATA/Kanbini/mcp.json")
H="Authorization: Bearer $TOK"

# read
curl -s -H "$H" "http://127.0.0.1:$PORT/boards"
curl -s -H "$H" "http://127.0.0.1:$PORT/search?query=design&limit=10"

# write one card
curl -s -H "$H" -H 'Content-Type: application/json' \
  -d '{"type":"card.create","listId":"<id>","title":"From a script"}' \
  "http://127.0.0.1:$PORT/mutate"

# write several atomically (one undo group)
curl -s -H "$H" -H 'Content-Type: application/json' \
  -d '[{"type":"card.create","listId":"<id>","title":"A"},
       {"type":"card.create","listId":"<id>","title":"B"}]' \
  "http://127.0.0.1:$PORT/mutate/batch"
```

Errors are JSON `{ "error": "..." }` with `400` (validation / unknown
method / bad body), `401` (missing or wrong token), `404` (no such
route), or `500` (unexpected). The view + mutation **schemas are a
stability contract** once you build on them - they're shared from
`@kanbini/shared`.

---

## Troubleshooting

### "Kanbini app is not running"
The MCP server couldn't find `<userData>/mcp.json` or the port was
unreachable, **and** no on-disk export exists yet - so the headless
fallback had nothing to read either. Start the desktop
app once to create the first export; thereafter reads work even
when it's closed. Where userData lives:

- Windows: `%APPDATA%\Kanbini`
- macOS: `~/Library/Application Support/Kanbini`
- Linux: `${XDG_CONFIG_HOME:-~/.config}/Kanbini`

### Tools don't appear in Claude Desktop
- Did you fully **quit** Claude Desktop (not just close the window)
  before reopening? Configuration loads on launch.
- Check the path in `claude_desktop_config.json` resolves to the
  bundled file. Run it directly - `node /path/to/dist/index.js` -
  and you should see no output and no exit (the server waits on
  stdin).
- Tail Claude Desktop's MCP logs:
  - macOS: `~/Library/Logs/Claude/mcp*.log`
  - Windows: `%APPDATA%\Claude\logs\mcp*.log`

### "control channel: HTTP 401"
The bearer token in `mcp.json` doesn't match `mcp-token`. This
shouldn't normally happen - both files live in the same userData
directory. If they're out of sync, delete both and relaunch the
app; main will regenerate them.

### Connection refused
The app's listener has shut down (e.g. the process crashed) but
`mcp.json` wasn't cleaned up. The MCP server treats this the same
as "app offline". Restart the desktop app.

---

## What's next

- **MCP resource subscriptions**: today Claude has to re-read the
  board to see human-side changes. The SDK supports server-push
  via resources; main already broadcasts `changed`, so wiring it
  into the control channel as a long-poll or SSE stream is a
  natural follow-up. Nice-to-have, not blocking.
