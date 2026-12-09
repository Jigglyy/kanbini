import { describe, expect, it } from 'vitest'
import { fileUrisInUriList } from '../clipboard-files'

describe('clipboard file paste', () => {
  it('lists every copied file, in clipboard order', () => {
    // What Electron 45 reports for two files copied in Explorer.
    expect(
      fileUrisInUriList('file:///C:/Pics/cat.gif\r\nfile:///C:/Docs/b%20c.pdf')
    ).toEqual(['file:///C:/Pics/cat.gif', 'file:///C:/Docs/b%20c.pdf'])
  })

  it('skips comments, blank lines and anything that is not a file', () => {
    expect(
      fileUrisInUriList(
        '# copied by some app\r\n\r\nhttps://example.com/x.png\r\nfile:///C:/a.txt\r\n\r\n'
      )
    ).toEqual(['file:///C:/a.txt'])
    expect(fileUrisInUriList('FILE:///C:/upper.txt\n')).toEqual(['FILE:///C:/upper.txt'])
  })

  it('returns nothing for an empty or file-less list', () => {
    expect(fileUrisInUriList('')).toEqual([])
    expect(fileUrisInUriList('https://example.com')).toEqual([])
  })
})
