import { describe, expect, it } from 'vitest'
import {
  copyButtonChanges,
  isCopyableImage,
  parseCopyButtons,
  remapCopyButtons,
  visibleCopyButtons,
  zCopyButtons,
  zMutation,
  type CopyButton
} from '../index'

// Copy buttons (board card #11): the schema at the boundary and the pure
// rules both readers (the app, the MCP server's offline reader) share.

const text: CopyButton = { id: 't', label: 'Caption', kind: 'text', text: 'Hello' }
const files: CopyButton = { id: 'f', label: 'Images', kind: 'files', attachmentIds: ['a', 'b'] }

describe('zCopyButtons', () => {
  it('takes text and files buttons', () => {
    expect(zCopyButtons.parse([text, files])).toEqual([text, files])
  })

  it('trims labels and refuses an empty one, empty text, or no files', () => {
    expect(zCopyButtons.parse([{ ...text, label: '  Caption  ' }])[0]!.label).toBe('Caption')
    expect(zCopyButtons.safeParse([{ ...text, label: '   ' }]).success).toBe(false)
    expect(zCopyButtons.safeParse([{ ...text, text: '' }]).success).toBe(false)
    expect(zCopyButtons.safeParse([{ ...files, attachmentIds: [] }]).success).toBe(false)
  })

  it('refuses two buttons with one id, and more than 12', () => {
    expect(zCopyButtons.safeParse([text, { ...text, label: 'Other' }]).success).toBe(false)
    const many = Array.from({ length: 13 }, (_, i) => ({ ...text, id: `t${i}` }))
    expect(zCopyButtons.safeParse(many).success).toBe(false)
  })

  it('rides card.update, where null clears', () => {
    const ok = (copyButtons: unknown) =>
      zMutation.safeParse({ type: 'card.update', id: 'c', patch: { copyButtons } }).success
    expect(ok([text])).toBe(true)
    expect(ok(null)).toBe(true)
    expect(ok([{ id: 'x', label: 'x', kind: 'link', href: 'y' }])).toBe(false)
  })
})

describe('parseCopyButtons', () => {
  it('keeps the entries that parse and drops the rest', () => {
    expect(parseCopyButtons([text, { kind: 'future' }, files, 7])).toEqual([text, files])
    expect(parseCopyButtons(null)).toEqual([])
    expect(parseCopyButtons('nope')).toEqual([])
  })
})

describe('visibleCopyButtons', () => {
  it("narrows files buttons to the card's attachments and hides empty ones", () => {
    expect(visibleCopyButtons([text, files], ['b'])).toEqual([
      text,
      { ...files, attachmentIds: ['b'] }
    ])
    expect(visibleCopyButtons([text, files], [])).toEqual([text])
  })
})

describe('remapCopyButtons', () => {
  it("points files buttons at the copies' attachments", () => {
    const map = new Map([
      ['a', 'a2'],
      ['b', 'b2']
    ])
    expect(remapCopyButtons([text, files], map)).toEqual([
      text,
      { ...files, attachmentIds: ['a2', 'b2'] }
    ])
  })

  it('drops what has nothing left, and stores nothing as null', () => {
    expect(remapCopyButtons([files], new Map())).toBeNull()
    expect(remapCopyButtons(null, new Map())).toBeNull()
  })
})

describe('copyButtonChanges', () => {
  it('names the buttons added and removed, a relabel as both', () => {
    expect(copyButtonChanges([], [text])).toEqual({ added: ['Caption'], removed: [] })
    expect(copyButtonChanges([text, files], [files])).toEqual({ added: [], removed: ['Caption'] })
    expect(copyButtonChanges([text], [{ ...text, label: 'Prompt' }])).toEqual({
      added: ['Prompt'],
      removed: ['Caption']
    })
    expect(copyButtonChanges([text], [{ ...text, text: 'changed' }])).toEqual({
      added: [],
      removed: []
    })
  })
})

describe('isCopyableImage', () => {
  it('knows the pictures a clipboard takes', () => {
    expect(isCopyableImage('shot.PNG')).toBe(true)
    expect(isCopyableImage('photo.jpeg')).toBe(true)
    expect(isCopyableImage('clip.webp')).toBe(false)
    expect(isCopyableImage('notes.txt')).toBe(false)
  })
})
