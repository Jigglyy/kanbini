import type { AttachmentView, CopyButton, CopyButtonResult } from '@kanbini/shared'

// Wording for copy buttons (board card #11), kept pure so it's testable.

/** The short word a button shows for a moment after a click. */
export function copyResultText(r: CopyButtonResult): string {
  if (!r.ok) return "Couldn't copy"
  if (r.copied === 'files' && r.count > 1) return `Copied ${r.count} files`
  return 'Copied'
}

/** What a button copies, in a few words: the text itself (cut short), or
 *  the names of the files. */
export function copyButtonSummary(
  b: CopyButton,
  attachments: readonly Pick<AttachmentView, 'id' | 'filename'>[]
): string {
  if (b.kind === 'text') {
    const flat = b.text.replace(/\s+/g, ' ').trim()
    return flat.length > 120 ? `${flat.slice(0, 120)}...` : flat
  }
  const names = b.attachmentIds.flatMap((id) => {
    const a = attachments.find((x) => x.id === id)
    return a ? [a.filename] : []
  })
  return names.join(', ')
}

/** The hover hint on a button. */
export function copyButtonHint(b: CopyButton): string {
  if (b.kind === 'text') return 'Copy the text to the clipboard'
  const n = b.attachmentIds.length
  return n === 1 ? 'Copy the file to the clipboard' : `Copy ${n} files to the clipboard`
}
