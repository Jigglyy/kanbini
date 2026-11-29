import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AttachmentView, BoardView, CardView, CopyButton, Mutation } from '@kanbini/shared'
import { CardCopyButtons, CopyButtonsSection } from '../copy-buttons'
import { kanbiniMock } from '../../__tests__/_kanbini-mock'
import { copyButtonSummary, copyResultText } from '../../lib/copy-buttons'

// Copy buttons (board card #11): the chips on a card and the card
// detail's section. The copy itself happens in main (ipc.copyButton).

const text: CopyButton = { id: 't', label: 'Copy caption', kind: 'text', text: 'Hello  world' }
const files: CopyButton = { id: 'f', label: 'Copy images', kind: 'files', attachmentIds: ['a1', 'a2'] }

function makeAttachment(id: string, filename: string): AttachmentView {
  return {
    id,
    filename,
    relPath: `attachments/${id}/${filename}`,
    mime: 'image/png',
    size: 10,
    sourceUrl: null,
    sourceTitle: null,
    createdAt: 0
  }
}

function makeCard(overrides: Partial<CardView> = {}): CardView {
  return {
    id: 'c1',
    number: 1,
    boardId: 'b1',
    title: 'Card',
    description: null,
    position: 'a',
    completed: false,
    dueAt: null,
    priority: null,
    labelIds: [],
    checklists: [],
    comments: [],
    attachments: [makeAttachment('a1', 'one.png'), makeAttachment('a2', 'two.png')],
    coverAttachmentId: null,
    copyButtons: [text, files],
    collapsed: null,
    activities: [],
    blockedBy: [],
    blocking: [],
    repeat: null,
    ...overrides
  }
}

describe('<CardCopyButtons>', () => {
  it('renders nothing for a card without buttons', () => {
    const { container } = render(<CardCopyButtons card={makeCard({ copyButtons: [] })} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('copies through main and says so for a moment', async () => {
    const user = userEvent.setup()
    const card = makeCard()
    render(<CardCopyButtons card={card} />)
    await user.click(screen.getByRole('button', { name: /copy caption/i }))
    expect(kanbiniMock().cardCopyButton).toHaveBeenCalledWith({ cardId: 'c1', buttonId: 't' }, text)
    expect(await screen.findByText('Copied')).toBeInTheDocument()
  })

  it('shows the count for several files, and an error when the copy fails', async () => {
    const user = userEvent.setup()
    kanbiniMock().cardCopyButton.mockResolvedValueOnce({ ok: true, copied: 'files', count: 2 })
    render(<CardCopyButtons card={makeCard()} />)
    await user.click(screen.getByRole('button', { name: /copy images/i }))
    expect(await screen.findByText('Copied 2 files')).toBeInTheDocument()

    kanbiniMock().cardCopyButton.mockResolvedValueOnce({ ok: false, error: 'The files are missing.' })
    await user.click(screen.getByRole('button', { name: /copy caption/i }))
    const failed = await screen.findByText("Couldn't copy")
    expect(failed.closest('button')).toHaveAttribute('title', 'The files are missing.')
  })

  it("doesn't let the click reach the card (which would open it)", async () => {
    const user = userEvent.setup()
    const onCardClick = vi.fn()
    render(
      <div onClick={onCardClick}>
        <CardCopyButtons card={makeCard()} />
      </div>
    )
    await user.click(screen.getByRole('button', { name: /copy caption/i }))
    await waitFor(() => expect(kanbiniMock().cardCopyButton).toHaveBeenCalled())
    expect(onCardClick).not.toHaveBeenCalled()
  })
})

describe('<CopyButtonsSection>', () => {
  it('lists what each button copies', () => {
    render(<CopyButtonsSection card={makeCard()} apply={vi.fn()} />)
    expect(screen.getByRole('region', { name: 'Copy buttons' })).toBeInTheDocument()
    expect(screen.getByText('Hello world')).toBeInTheDocument()
    expect(screen.getByText('one.png, two.png')).toBeInTheDocument()
  })

  it('removes one button with an optimistic update', async () => {
    const user = userEvent.setup()
    const apply = vi.fn<(m: Mutation, o: (b: BoardView) => BoardView) => void>()
    const card = makeCard()
    render(<CopyButtonsSection card={card} apply={apply} />)
    await user.click(screen.getByRole('button', { name: 'Remove the "Copy caption" button' }))
    const [m, project] = apply.mock.calls[0]!
    expect(m).toEqual({ type: 'card.update', id: 'c1', patch: { copyButtons: [files] } })
    const board = { lists: [{ cards: [card] }] } as unknown as BoardView
    expect(project(board).lists[0]!.cards[0]!.copyButtons).toEqual([files])
  })

  it('keeps the buttons but hides removing on a locked board', () => {
    render(<CopyButtonsSection card={makeCard()} apply={vi.fn()} readOnly />)
    expect(screen.getByRole('button', { name: /copy caption/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
  })
})

describe('copy button wording', () => {
  it('cuts long text short and names the files', () => {
    expect(copyButtonSummary({ ...text, text: 'x'.repeat(200) }, []).length).toBe(123)
    expect(copyButtonSummary(files, [makeAttachment('a2', 'two.png')])).toBe('two.png')
  })

  it('says what a copy did', () => {
    expect(copyResultText({ ok: true, copied: 'text', count: 1 })).toBe('Copied')
    expect(copyResultText({ ok: true, copied: 'files', count: 3 })).toBe('Copied 3 files')
    expect(copyResultText({ ok: false, error: 'x' })).toBe("Couldn't copy")
  })
})
