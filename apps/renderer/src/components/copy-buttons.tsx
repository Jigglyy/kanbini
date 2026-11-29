import { useEffect, useRef, useState } from 'react'
import { Check, ClipboardCopy, Files, X } from 'lucide-react'
import type { BoardView, CardView, CopyButton, Mutation } from '@kanbini/shared'
import type { Optimistic } from '../hooks/useBoardMutation'
import { ipc } from '../lib/ipc'
import { copyButtonHint, copyButtonSummary, copyResultText } from '../lib/copy-buttons'
import { cn } from '../lib/utils'

// Copy buttons (board card #11): one-click buttons an AI sets up on a
// card, each copying some text or some of the card's files. They show on
// the card in its list and in the card detail, where the user can remove
// one. Copying isn't a change to the board, so it works on a locked board
// too; removing is hidden there.

type Apply = (m: Mutation, o: Optimistic) => void

/** How long "Copied" (or the error) shows before the label comes back. */
const FEEDBACK_MS = 1600

function useCopyAction(cardId: string, button: CopyButton) {
  const [phase, setPhase] = useState<
    { state: 'idle' } | { state: 'busy' } | { state: 'done' | 'error'; text: string; error?: string }
  >({ state: 'idle' })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  const run = async (): Promise<void> => {
    if (phase.state === 'busy') return
    setPhase({ state: 'busy' })
    const r = await ipc
      .copyButton(cardId, button)
      .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
    setPhase(
      r.ok
        ? { state: 'done', text: copyResultText(r) }
        : { state: 'error', text: copyResultText(r), error: r.error }
    )
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setPhase({ state: 'idle' }), FEEDBACK_MS)
  }
  return { phase, run }
}

/** One button. On a card in its list it's a small chip; `large` in the
 *  card detail. */
export function CopyButtonChip({
  cardId,
  button,
  large = false
}: {
  cardId: string
  button: CopyButton
  large?: boolean
}) {
  const { phase, run } = useCopyAction(cardId, button)
  const Icon = phase.state === 'done' ? Check : button.kind === 'files' ? Files : ClipboardCopy
  const text = phase.state === 'done' || phase.state === 'error' ? phase.text : button.label
  return (
    <button
      type="button"
      data-copy-button={button.id}
      title={phase.state === 'error' ? phase.error : copyButtonHint(button)}
      aria-label={`${button.label}: ${copyButtonHint(button).toLowerCase()}`}
      // Never starts a card drag, and the card's click (open / select)
      // skips buttons.
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        void run()
        ;(e.currentTarget as HTMLButtonElement).blur()
      }}
      className={cn(
        'inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-muted/40 font-medium text-foreground transition-colors hover:bg-muted',
        large ? 'px-2.5 py-1 text-sm' : 'px-1.5 py-0.5 text-xs',
        phase.state === 'busy' && 'opacity-60',
        phase.state === 'done' && 'border-primary/50 text-primary',
        phase.state === 'error' && 'border-danger/50 text-danger'
      )}
    >
      <Icon className={cn('shrink-0', large ? 'size-4' : 'size-3')} aria-hidden />
      <span className="min-w-0 truncate">{text}</span>
    </button>
  )
}

/** The buttons on a card in its list. */
export function CardCopyButtons({ card }: { card: CardView }) {
  if (card.copyButtons.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1">
      {card.copyButtons.map((b) => (
        <CopyButtonChip key={b.id} cardId={card.id} button={b} />
      ))}
    </div>
  )
}

/** The same row, drawn but not clickable: the drag overlay's clone. */
export function CardCopyButtonsFace({ card }: { card: CardView }) {
  if (card.copyButtons.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1" aria-hidden>
      {card.copyButtons.map((b) => {
        const Icon = b.kind === 'files' ? Files : ClipboardCopy
        return (
          <span
            key={b.id}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-xs font-medium"
          >
            <Icon className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{b.label}</span>
          </span>
        )
      })}
    </div>
  )
}

const mapCard = (b: BoardView, id: string, fn: (c: CardView) => CardView): BoardView => ({
  ...b,
  lists: b.lists.map((l) => ({ ...l, cards: l.cards.map((c) => (c.id === id ? fn(c) : c)) }))
})

/** The card detail's section: each button with what it copies, and a way
 *  to remove it. */
export function CopyButtonsSection({
  card,
  apply,
  readOnly = false
}: {
  card: CardView
  apply: Apply
  readOnly?: boolean
}) {
  if (card.copyButtons.length === 0) return null
  const remove = (id: string): void => {
    const rest = card.copyButtons.filter((b) => b.id !== id)
    apply({ type: 'card.update', id: card.id, patch: { copyButtons: rest } }, (b) =>
      mapCard(b, card.id, (c) => ({ ...c, copyButtons: rest }))
    )
  }
  return (
    <section className="flex flex-col gap-2" aria-label="Copy buttons">
      <h3 className="text-sm font-medium text-muted-foreground">Copy buttons</h3>
      <ul className="flex flex-col gap-1.5">
        {card.copyButtons.map((b) => (
          <li key={b.id} className="group/copy flex min-w-0 items-center gap-2">
            <CopyButtonChip cardId={card.id} button={b} large />
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {copyButtonSummary(b, card.attachments)}
            </span>
            {!readOnly && (
              <button
                type="button"
                aria-label={`Remove the "${b.label}" button`}
                title="Remove this button"
                onClick={() => remove(b.id)}
                className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/copy:opacity-100"
              >
                <X className="size-3.5" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
