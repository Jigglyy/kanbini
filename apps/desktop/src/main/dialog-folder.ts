import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Since Electron 43 a file dialog with no `defaultPath` opens in Downloads
// and the OS no longer remembers the last folder per app. Kanbini's open
// dialogs (attach a file, import a board, restore a backup, pick a
// background) used to reopen where you last were, so remember that folder
// here and hand it over as `defaultPath`. A dialog that names its own
// starting place (the board export's Documents/<name>.kanbini) keeps it,
// as it did before. Kept in <userData>/dialog-folder.json so it survives
// a restart, like the OS memory did.

const FILE = 'dialog-folder.json'

export function createDialogFolder(userDataDir: string) {
  const file = join(userDataDir, FILE)
  let folder: string | undefined
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { folder?: unknown }
    if (typeof stored.folder === 'string' && existsSync(stored.folder)) folder = stored.folder
  } catch {
    // None yet, or unreadable: start from the OS default.
  }

  return {
    /** The dialog's starting place: its own, else the last folder used. */
    startPath(defaultPath: string | undefined): string | undefined {
      if (defaultPath !== undefined) return defaultPath
      return folder !== undefined && existsSync(folder) ? folder : undefined
    },
    /** Remember where a pick was made: the folder itself when a folder
     *  was picked, else the picked file's folder. */
    remember(picked: string | undefined, isFolder: boolean): void {
      if (!picked) return
      folder = isFolder ? picked : dirname(picked)
      try {
        writeFileSync(file, JSON.stringify({ folder }))
      } catch {
        // Losing the memory only costs a click next time.
      }
    }
  }
}
