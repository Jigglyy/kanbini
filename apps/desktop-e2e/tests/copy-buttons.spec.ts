import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchKanbini, type E2EHandle } from './_launch.js'
import { mutate, rpc, waitForDiscovery, type Discovery } from './_channel.js'

// E2E: copy buttons (board card #11). An AI sets up one-click buttons on a
// card; clicking one puts its text, or the card's files, on the real
// system clipboard (main's copy-button.ts). Checks the clipboard itself,
// that a click on the card in its list copies without opening the card,
// and that the card detail can remove a button.

let handle: E2EHandle

// Both tests write the real system clipboard: one at a time.
test.describe.configure({ mode: 'serial' })

test.afterEach(async () => {
  await handle?.cleanup()
})

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

async function seed(d: Discovery) {
  const boardId = await mutate(d, { type: 'board.create', name: 'Posts' })
  const listId = await mutate(d, { type: 'list.create', boardId, name: 'To post' })
  const cardId = await mutate(d, { type: 'card.create', listId, title: 'Launch post' })
  return { boardId, listId, cardId }
}

test('a text button copies its text from the card in its list', async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kanbini-e2e-copy-'))
  handle = await launchKanbini({ userDataDir })
  const { page, app } = handle
  const d = await waitForDiscovery(userDataDir)
  const { cardId } = await seed(d)
  const caption = 'Kanbini 1.0 is out.\nGrab it from the releases page.'
  await mutate(d, {
    type: 'card.update',
    id: cardId,
    patch: { copyButtons: [{ id: 'caption', label: 'Copy caption', kind: 'text', text: caption }] }
  })
  await app.evaluate(({ clipboard }) => clipboard.writeText('before'))

  await page.getByText('Posts', { exact: true }).click()
  const chip = page.locator('[data-copy-button="caption"]')
  await expect(chip).toHaveText('Copy caption')
  await chip.click()
  await expect(chip).toHaveText('Copied')
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(caption)
  // The click stayed on the button: the card didn't open.
  await expect(page.getByRole('dialog', { name: 'Launch post' })).toHaveCount(0)
  await expect(chip).toHaveText('Copy caption', { timeout: 5_000 })
})

test('a files button puts the files on the clipboard, and the detail removes it', async () => {
  test.skip(process.platform !== 'win32', 'files go on the clipboard on Windows')
  const userDataDir = await mkdtemp(join(tmpdir(), 'kanbini-e2e-copy-files-'))
  handle = await launchKanbini({ userDataDir })
  const { page } = handle
  const d = await waitForDiscovery(userDataDir)
  const { cardId } = await seed(d)
  const add = (file: string) =>
    rpc<{ id: string }>(d, 'attachment.add', { cardId, path: join(fixtures, file) })
  const image = await add('big.png')
  const video = await add('tiny.mp4')
  await mutate(d, {
    type: 'card.update',
    id: cardId,
    patch: {
      copyButtons: [
        { id: 'media', label: 'Copy media', kind: 'files', attachmentIds: [image.id, video.id] }
      ]
    }
  })

  await page.getByText('Posts', { exact: true }).click()
  await page.getByText('Launch post', { exact: true }).click()
  const detail = page.getByRole('dialog', { name: 'Launch post' })
  const section = detail.getByRole('region', { name: 'Copy buttons' })
  await expect(section.getByText('big.png, tiny.mp4')).toBeVisible()
  const button = section.locator('[data-copy-button="media"]')
  await button.click()
  await expect(button).toHaveText('Copied 2 files', { timeout: 15_000 })

  const onClipboard = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-Command',
      'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }'
    ],
    { encoding: 'utf8' }
  )
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
  // The stored copies inside Kanbini's own attachment folder.
  expect(onClipboard.map((p) => basename(p))).toEqual(['big.png', 'tiny.mp4'])
  for (const p of onClipboard) expect(p.startsWith(join(userDataDir, 'attachments'))).toBe(true)

  await section.getByRole('listitem').hover()
  await section.getByRole('button', { name: 'Remove the "Copy media" button' }).click()
  await expect(detail.getByRole('region', { name: 'Copy buttons' })).toHaveCount(0)
  await expect
    .poll(async () => (await rpc<{ copyButtons: unknown[] }>(d, 'card.get', { id: cardId })).copyButtons)
    .toEqual([])
})
