import { fileURLToPath } from 'node:url'
import { clipboard } from 'electron'
import { fileUrisInUriList } from '@kanbini/shared'

// What a Ctrl+V on an open card can attach: files copied in Explorer, or
// a picture. Electron 44 replaced the clipboard's readImage / readBuffer
// with the W3C-style `read()`, which returns entries by MIME type; copied
// files arrive as one `text/uri-list` listing every file (the old API
// only exposed the first one, so this used to shell out to PowerShell for
// the rest), a screenshot or copied bitmap as `image/png`.

/** The files on the clipboard (copied in Explorer), in order; [] when
 *  there are none or off Windows. */
export async function clipboardFilePaths(): Promise<string[]> {
  if (process.platform !== 'win32') return []
  for (const item of await clipboard.read()) {
    if (!item.types.includes('text/uri-list')) continue
    const list = await (await item.getType('text/uri-list')).text()
    return fileUrisInUriList(list).flatMap((uri) => {
      try {
        return [fileURLToPath(uri)]
      } catch {
        return [] // not a local file (a URL with a host off Windows, say)
      }
    })
  }
  return []
}

/** The clipboard picture as PNG bytes, or null when there's none. */
export async function clipboardPng(): Promise<Buffer | null> {
  for (const item of await clipboard.read()) {
    if (!item.types.includes('image/png')) continue
    const png = Buffer.from(await (await item.getType('image/png')).arrayBuffer())
    return png.length > 0 ? png : null
  }
  return null
}
