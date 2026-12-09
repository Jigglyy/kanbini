# Kanbini

[![CI](https://github.com/Jigglyy/kanbini/actions/workflows/ci.yml/badge.svg)](https://github.com/Jigglyy/kanbini/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Jigglyy/kanbini MCP server](https://glama.ai/mcp/servers/Jigglyy/kanbini/badges/score.svg)](https://glama.ai/mcp/servers/Jigglyy/kanbini)

> **A kanban board that lives on your machine - and lets your AI move the cards.**
> Offline-first. Plain text on disk. No cloud, no accounts, no telemetry.

<p align="center">
  <img src="docs/screenshots/board.png" alt="A Kanbini board with colour-coded lists and labelled cards showing priorities, due dates, card numbers, a cover image, a checklist, a repeating card, and a card waiting on another" width="900">
</p>

Kanbini is a free, open-source, Trello-style kanban app for one person
and their AI. Your boards live in a file on your own computer, export to
plain Markdown + JSON, and need no internet, login or subscription. When
you want a hand, any AI that speaks MCP (Claude, ChatGPT, Cursor, your
own agent) can read and rearrange your boards while you watch the cards
move.

The name mashes **kanban** with **konbini**, the Japanese corner store
that never closes: a board that's yours, local, and always on.

## Let your AI work the board

Ask your AI things like "what's overdue?", "turn this plan into cards on
my Launch board" or "write up what we did today as a finished card". Its
changes show up on the open board as it works, every card it touched
glows, and one Ctrl+Z takes back its whole run.

1. Open **Settings → AI integration** in Kanbini.
2. Copy the snippet there into your AI client's MCP config. The same
   snippet works for Claude Desktop, Claude Code, ChatGPT desktop, Cursor
   and anything else that speaks MCP.
3. Ask away. With Kanbini closed, the AI can still read the copy saved
   when you last quit.

The AI gets 15 tools for cards, lists, boards, labels, checklists,
comments, attachments, search and the agenda. It can name a card by its
title or `#number`, so most changes take a single call.

- **Claude Code plugin:** `/plugin marketplace add Jigglyy/kanbini`, then
  `/plugin install kanbini@kanbini`. Nothing to configure, and it adds
  `/kanbini:agenda`, `/kanbini:new-card` and `/kanbini:log`.
- **Not using MCP?** The same connection is a plain local HTTP API for
  scripts and automation.

It only listens on your own machine and needs a token. Everything else is
in [`docs/MCP.md`](docs/MCP.md).

## Features

**Boards and cards**
- Drag-and-drop lists and cards, colour-coded lists, labels, priorities,
  due dates, and swimlanes grouped by priority.
- Rich cards: a description editor that saves Markdown, checklists,
  comments, attachments (drop or paste files in; images and videos open
  in a viewer), covers, card numbers and an activity log.
- Select several cards with Ctrl/Cmd-click or Shift-click, then change,
  move or drag them all at once. Move or copy cards to any board.
- Repeating cards, and "waiting on" links that mark a card blocked until
  another is done, even one on a different board.
- Copy buttons: your AI can put one-click buttons on a card that copy a
  caption, a prompt or the card's images, ready to paste.

**Staying on top of things**
- An agenda on the home screen: overdue, due today, coming up and
  recently completed, across every board.
- Ctrl/Cmd+F search across every board.
- Long lists stay readable: each list scrolls on its own, cards can go
  compact, long lists shorten to their first 20 cards, and completed
  cards can be hidden.
- Undo and redo for everything, deletes included.
- An Archived view per board, and a lock that stops a board being edited
  by accident.

**Your data**
- Everything in one local SQLite file, with a lossless plain-text export
  (Markdown + JSON) and Backup / Restore in Settings.
- Daily backups (the last 7 days), plus a safety copy before any restore.
- Export a board to a `.kanbini` file and import it on any Kanbini.
- Import boards from Trello.

**Make it yours**
- Light and dark themes, board backgrounds (colour, gradient or image)
  and zoom.
- Customizable keyboard shortcuts, and templates for boards and lists.
- Keep it running in the system tray (Windows and Linux).
- Optional, off by default: link previews and a one-way push to an
  Obsidian vault.

## Screenshots

| Agenda + all your boards | Card detail, with where the card lives |
| :---: | :---: |
| [![Boards home with the agenda](docs/screenshots/home.png)](docs/screenshots/home.png) | [![Card detail](docs/screenshots/card-detail.png)](docs/screenshots/card-detail.png) |
| **Waiting on, comments (one from the AI) + activity** | **Right-click menus with fly-outs** |
| [![Card comments and activity](docs/screenshots/card-activity.png)](docs/screenshots/card-activity.png) | [![Card menu with the Labels fly-out open](docs/screenshots/card-menu.png)](docs/screenshots/card-menu.png) |
| **Select several cards, act on all of them** | **Ctrl+F search across every board** |
| [![Multi-select with the bulk action bar](docs/screenshots/multi-select.png)](docs/screenshots/multi-select.png) | [![Command palette](docs/screenshots/command-palette.png)](docs/screenshots/command-palette.png) |
| **Swimlanes - group by priority** | **Light theme** |
| [![Swimlanes](docs/screenshots/swimlanes.png)](docs/screenshots/swimlanes.png) | [![The board in the light theme](docs/screenshots/board-light.png)](docs/screenshots/board-light.png) |

## Install

Download the latest version from
[Releases](https://github.com/Jigglyy/kanbini/releases). Each release
lists which file to pick.

- **Windows:** the installer (no admin rights needed) or one of the
  portable versions. Builds are unsigned, so SmartScreen warns the first
  time: click "More info", then "Run anyway".
- **macOS:** the universal `.dmg` (Apple Silicon and Intel). The app
  isn't notarized, so the first launch is blocked: click "Done", then
  System Settings → Privacy & Security → "Open Anyway". You only do this
  once.
- **Linux (x64):** the `.deb` for Debian and Ubuntu, or the AppImage for
  any distro (needs `libfuse2`; on Ubuntu 24.04 and newer, start it with
  `--no-sandbox` or use the `.deb`).

Windows is the platform used day to day. The macOS and Linux builds are
newer, so please [open an issue](https://github.com/Jigglyy/kanbini/issues)
if something's off there.

### Web edition (Docker)

To share boards with other people, run the **web edition**: the same app
in a browser, served from a Docker container on a machine you control,
with accounts, optional 2FA and shared workspaces. It's separate from the
desktop app, which stays offline and single-user. See
[`apps/web/README.md`](apps/web/README.md).

## Build from source and contribute

```sh
pnpm install
pnpm --filter @kanbini/desktop rebuild:native   # once after cloning
pnpm --filter @kanbini/desktop dev              # opens on a sample board
```

`pnpm verify` runs the typecheck, unit tests and a launch smoke (about
20 s); `pnpm e2e` runs the Playwright suite against the real app.

```
/apps
  /desktop      Electron main process, preload and the AI connection
  /renderer     React UI
  /mcp          the MCP server
  /desktop-e2e  Playwright end-to-end tests
  /web          the web edition
/packages
  /shared       schemas and helpers used everywhere
  /db           database schema, migrations and data access
/plugins        the Claude Code plugin
```

More in [`docs/DESIGN.md`](docs/DESIGN.md) (architecture),
[`docs/MCP.md`](docs/MCP.md) and [`docs/PACKAGING.md`](docs/PACKAGING.md)
(building the installers).

Issues and pull requests are welcome. Please have `pnpm verify` green
before you push, add tests with new features, and add a regression test
with bug fixes.

## License

[MIT](LICENSE) © Jigglyy and Kanbini contributors.
