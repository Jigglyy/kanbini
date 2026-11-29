import { z } from 'zod'

// Copy buttons (board card #11): one-click buttons on a card that put
// something on the clipboard, set up by an AI ("here are the 3 images,
// click to copy them"). A button copies text it carries, or some of the
// card's own attachments as files (on Windows; elsewhere a single image
// is copied as a picture). Stored as JSON on the card (migration 0018);
// the rules that read it live here so the app and the MCP server's
// offline reader agree by construction.

export const MAX_COPY_BUTTONS = 12
export const MAX_COPY_BUTTON_FILES = 50
export const MAX_COPY_BUTTON_TEXT = 100_000
export const MAX_COPY_BUTTON_LABEL = 60

const base = {
  id: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(MAX_COPY_BUTTON_LABEL)
}

export const zCopyButton = z.discriminatedUnion('kind', [
  z.object({ ...base, kind: z.literal('text'), text: z.string().min(1).max(MAX_COPY_BUTTON_TEXT) }),
  z.object({
    ...base,
    kind: z.literal('files'),
    attachmentIds: z.array(z.string().min(1)).min(1).max(MAX_COPY_BUTTON_FILES)
  })
])
export type CopyButton = z.infer<typeof zCopyButton>

export const zCopyButtons = z
  .array(zCopyButton)
  .max(MAX_COPY_BUTTONS)
  .refine((bs) => new Set(bs.map((b) => b.id)).size === bs.length, {
    message: 'Two copy buttons share an id.'
  })

/** A stored value, soft-narrowed: the entries that still parse, in
 *  order. Anything else (null, an older or newer shape) reads as none. */
export function parseCopyButtons(value: unknown): CopyButton[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): CopyButton[] => {
    const r = zCopyButton.safeParse(entry)
    return r.success ? [r.data] : []
  })
}

/** What a card shows: a files button keeps only the attachments the card
 *  still has (deleting an attachment leaves the stored id, so undoing the
 *  delete brings the button's file back too), and one left with none is
 *  hidden. */
export function visibleCopyButtons(
  stored: unknown,
  attachmentIds: Iterable<string>
): CopyButton[] {
  const have = new Set(attachmentIds)
  return parseCopyButtons(stored).flatMap((b): CopyButton[] => {
    if (b.kind === 'text') return [b]
    const ids = b.attachmentIds.filter((id) => have.has(id))
    return ids.length > 0 ? [{ ...b, attachmentIds: ids }] : []
  })
}

/** A copy of a card carries its buttons, pointed at the copies of its
 *  attachments (`idMap`: original attachment id -> copy's). Returns null
 *  when nothing is left to store. */
export function remapCopyButtons(
  stored: unknown,
  idMap: ReadonlyMap<string, string>
): CopyButton[] | null {
  const out = parseCopyButtons(stored).flatMap((b): CopyButton[] => {
    if (b.kind === 'text') return [b]
    const ids = b.attachmentIds.flatMap((id) => {
      const to = idMap.get(id)
      return to ? [to] : []
    })
    return ids.length > 0 ? [{ ...b, attachmentIds: ids }] : []
  })
  return out.length > 0 ? out : null
}

/** For the activity feed: the labels of buttons added and removed by a
 *  change (matched by id; a button whose label changed counts as both). */
export function copyButtonChanges(
  before: readonly CopyButton[],
  after: readonly CopyButton[]
): { added: string[]; removed: string[] } {
  const key = (b: CopyButton) => `${b.id}\u0000${b.label}`
  const was = new Set(before.map(key))
  const now = new Set(after.map(key))
  return {
    added: after.filter((b) => !was.has(key(b))).map((b) => b.label),
    removed: before.filter((b) => !now.has(key(b))).map((b) => b.label)
  }
}

/** `card:copyButton`: copy what one of a card's buttons holds. Main
 *  looks the button up itself, so the page can only ask for a copy a card
 *  already offers (never name a file to put on the clipboard). */
export const zCopyButtonRequest = z.object({ cardId: z.string(), buttonId: z.string() })
export type CopyButtonRequest = z.infer<typeof zCopyButtonRequest>

/** What one copy did (`count` files for 'files'), or why it couldn't. */
export const zCopyButtonResult = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    copied: z.enum(['text', 'files', 'image']),
    count: z.number().int().min(1)
  }),
  z.object({ ok: z.literal(false), error: z.string() })
])
export type CopyButtonResult = z.infer<typeof zCopyButtonResult>

/** An image the clipboard can hold as a picture (beside the file). */
export const isCopyableImage = (filename: string): boolean =>
  /\.(png|jpe?g|gif|bmp)$/i.test(filename)
