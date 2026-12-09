import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import { clipboard, ClipboardItem, nativeImage } from 'electron'
import {
  isCopyableImage,
  zCopyButtonResult,
  type CopyButtonRequest,
  type CopyButtonResult
} from '@kanbini/shared'
import { attachmentFilePath, getCardView, type Db } from '@kanbini/db'

// Copy buttons (board card #11): put what a card's button holds on the
// system clipboard. Text goes through Electron's clipboard everywhere.
// Files need a file list on the clipboard, which Electron's clipboard
// couldn't write before its 44 rewrite (it now maps `text/uri-list` to
// one, not tried here), so on Windows a short PowerShell script builds
// it with .NET's DataObject: the file list
// (paste into Explorer, a chat, an upload box) and, for one image, the
// picture too (paste into an image editor). Elsewhere a button can copy
// one image, as a picture.

// The paths ride in an environment variable as JSON, never in the
// command line, so no file name can break out of the script.
const COPY_FILES = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  // Not @(...): PowerShell 5.1 would wrap the whole array as one item.
  '$paths = ConvertFrom-Json $env:KANBINI_COPY_FILES',
  '$list = New-Object System.Collections.Specialized.StringCollection',
  'foreach ($p in $paths) { [void]$list.Add([string]$p) }',
  '$data = New-Object System.Windows.Forms.DataObject',
  '$data.SetFileDropList($list)',
  // DROPEFFECT_COPY: a paste in Explorer copies the files, never moves
  // them out of Kanbini's attachment folder.
  "$data.SetData('Preferred DropEffect', (New-Object System.IO.MemoryStream (,[byte[]](1,0,0,0))))",
  'if ($env:KANBINI_COPY_IMAGE) {',
  '  $bytes = [System.IO.File]::ReadAllBytes($env:KANBINI_COPY_IMAGE)',
  '  $data.SetImage([System.Drawing.Image]::FromStream((New-Object System.IO.MemoryStream (,$bytes))))',
  // PNG keeps transparency for the apps that read it (browsers, chats).
  "  if ($env:KANBINI_COPY_IMAGE -match '\\.png$') { $data.SetData('PNG', (New-Object System.IO.MemoryStream (,$bytes))) }",
  '}',
  // true = keep it on the clipboard after this process exits.
  '[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)'
].join('; ')

function powershellCopyFiles(paths: string[], image: string | null): Promise<boolean> {
  return new Promise((done) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', COPY_FILES],
      {
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          KANBINI_COPY_FILES: JSON.stringify(paths),
          KANBINI_COPY_IMAGE: image ?? ''
        }
      },
      (err) => done(!err)
    )
  })
}

export async function copyCardButton(
  db: Db,
  userDataDir: string,
  req: CopyButtonRequest
): Promise<CopyButtonResult> {
  const result = (r: CopyButtonResult) => zCopyButtonResult.parse(r)
  const card = getCardView(db, req.cardId)
  const button = card?.copyButtons.find((b) => b.id === req.buttonId)
  if (!card || !button) return result({ ok: false, error: 'This copy button is gone.' })

  if (button.kind === 'text') {
    await clipboard.writeText(button.text)
    return result({ ok: true, copied: 'text', count: 1 })
  }

  // Each path is checked to sit inside the attachments folder.
  const paths = button.attachmentIds
    .map((id) => attachmentFilePath(db, userDataDir, id))
    .filter((p): p is string => p !== null && fs.existsSync(p))
  if (paths.length === 0) return result({ ok: false, error: 'The files are missing.' })
  const single = paths.length === 1 && isCopyableImage(paths[0]!) ? paths[0]! : null

  if (process.platform === 'win32') {
    if (!(await powershellCopyFiles(paths, single))) {
      return result({ ok: false, error: "Couldn't put the files on the clipboard." })
    }
    return result({ ok: true, copied: 'files', count: paths.length })
  }
  if (single) {
    const image = nativeImage.createFromPath(single)
    if (!image.isEmpty()) {
      const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' })
      await clipboard.write([new ClipboardItem({ 'image/png': png })])
      return result({ ok: true, copied: 'image', count: 1 })
    }
  }
  return result({
    ok: false,
    error: 'Copying files works on Windows. Here a button can copy text or one picture.'
  })
}
