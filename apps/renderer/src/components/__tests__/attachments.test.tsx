import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type {
  AttachmentView,
  CardView,
  Mutation
} from '@kanbini/shared'
import { Attachments, CardCoverThumb, CoverImage, FileDropZone } from '../attachments'
import { kanbiniMock } from '../../__tests__/_kanbini-mock'

// Tests for the attachments surface - three exported pieces:
//   - <Attachments>: list + add + delete + make/remove cover
//   - <CoverImage>: cover banner on the card-detail modal
//   - <CardCoverThumb>: in-list cover thumbnail with URL-domain chip

function makeAttachment(
  overrides: Partial<AttachmentView> = {}
): AttachmentView {
  return {
    id: 'a1',
    filename: 'doc.pdf',
    relPath: 'attachments/a1/doc.pdf',
    mime: 'application/pdf',
    size: 2048,
    sourceUrl: null,
    sourceTitle: null,
    createdAt: Date.now(),
    ...overrides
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
    attachments: [],
    coverAttachmentId: null,
    copyButtons: [],
    collapsed: null,
    activities: [],
    blockedBy: [],
    blocking: [],
    repeat: null,
    ...overrides
  }
}

describe('<Attachments>', () => {
  it('shows the "no attachments yet" hint when the list is empty', () => {
    render(<Attachments card={makeCard()} apply={vi.fn()} />)
    expect(screen.getByText(/no attachments yet/i)).toBeInTheDocument()
  })

  it('renders one row per attachment with size + filename', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'a1', filename: 'spec.md', size: 512 }),
        makeAttachment({ id: 'a2', filename: 'logo.png', size: 1024 ** 2 })
      ]
    })
    render(<Attachments card={card} apply={vi.fn()} />)
    expect(screen.getByText('spec.md')).toBeInTheDocument()
    expect(screen.getByText(/512 B/)).toBeInTheDocument()
    expect(screen.getByText('logo.png')).toBeInTheDocument()
    expect(screen.getByText(/1\.0 MB/)).toBeInTheDocument()
  })

  it('Add attachment fires ipc.attachmentAdd with the card id', async () => {
    const user = userEvent.setup()
    const mock = kanbiniMock()
    mock.attachmentAdd.mockResolvedValueOnce(makeAttachment())
    render(<Attachments card={makeCard()} apply={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /add attachment/i }))
    await waitFor(() => {
      expect(mock.attachmentAdd).toHaveBeenCalledWith('c1')
    })
  })

  it('Delete button fires attachment.delete with an optimistic remover', async () => {
    const user = userEvent.setup()
    const apply = vi.fn<(m: Mutation, o: unknown) => void>()
    const card = makeCard({
      attachments: [makeAttachment({ id: 'a1', filename: 'doc.pdf' })]
    })
    render(<Attachments card={card} apply={apply} />)
    await user.click(
      screen.getByRole('button', { name: /delete attachment/i })
    )
    expect(apply).toHaveBeenCalledTimes(1)
    const [mutation, optimistic] = apply.mock.calls[0]!
    expect(mutation).toEqual({ type: 'attachment.delete', id: 'a1' })
    expect(typeof optimistic).toBe('function')
  })

  it("Make cover fires card.update with the attachment id (for image rows)", async () => {
    const user = userEvent.setup()
    const apply = vi.fn<(m: Mutation, o: unknown) => void>()
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic-1', filename: 'pic.png', mime: 'image/png' })
      ]
    })
    render(<Attachments card={card} apply={apply} />)
    await user.click(screen.getByRole('button', { name: 'Make cover' }))
    expect(apply.mock.calls[0]![0]).toEqual({
      type: 'card.update',
      id: 'c1',
      patch: { coverAttachmentId: 'pic-1' }
    })
  })

  it("Remove cover fires card.update with coverAttachmentId: null", async () => {
    const user = userEvent.setup()
    const apply = vi.fn<(m: Mutation, o: unknown) => void>()
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic-1', filename: 'pic.png', mime: 'image/png' })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<Attachments card={card} apply={apply} />)
    await user.click(screen.getByRole('button', { name: 'Remove cover' }))
    expect(apply.mock.calls[0]![0]).toEqual({
      type: 'card.update',
      id: 'c1',
      patch: { coverAttachmentId: null }
    })
  })

  it('cover badge ("Cover") shows on the row that is the current cover', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic-1', filename: 'pic.png', mime: 'image/png' }),
        makeAttachment({ id: 'pic-2', filename: 'other.png', mime: 'image/png' })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<Attachments card={card} apply={vi.fn()} />)
    expect(screen.getByText('Cover')).toBeInTheDocument()
  })

  it('non-image attachments do NOT show Make cover (cover requires image)', () => {
    const card = makeCard({
      attachments: [makeAttachment({ filename: 'doc.pdf', mime: 'application/pdf' })]
    })
    render(<Attachments card={card} apply={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Make cover' })).toBeNull()
  })

  it('extension fallback treats .heic as image even without a MIME', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({ filename: 'beach.heic', mime: null })
      ]
    })
    render(<Attachments card={card} apply={vi.fn()} />)
    // Image-only path → Make cover should render.
    expect(
      screen.getByRole('button', { name: 'Make cover' })
    ).toBeInTheDocument()
  })

  it('clicking the image thumb opens the lightbox', async () => {
    const user = userEvent.setup()
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic-1', filename: 'pic.png', mime: 'image/png' })
      ]
    })
    render(<Attachments card={card} apply={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /preview image/i }))
    // The lightbox uses the filename as alt text on the full-size image.
    expect(screen.getByAltText('pic.png')).toBeInTheDocument()
  })
})

describe('sound attachments', () => {
  // jsdom has no media playback: stand in for play / pause and the length.
  function stubPlayback(): void {
    const paused = new WeakMap<HTMLMediaElement, boolean>()
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (
      this: HTMLMediaElement
    ) {
      return paused.get(this) ?? true
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
      this: HTMLMediaElement
    ) {
      paused.set(this, false)
      fireEvent.play(this)
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
      this: HTMLMediaElement
    ) {
      paused.set(this, true)
      fireEvent.pause(this)
    })
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(220)
  }
  afterEach(() => vi.restoreAllMocks())

  const sounds = makeCard({
    attachments: [
      makeAttachment({ id: 's1', filename: 'theme.mp3', mime: 'audio/mpeg' }),
      // Attached before sound types were known.
      makeAttachment({ id: 's2', filename: 'hit.wav', mime: null })
    ]
  })

  it('plays and pauses, one sound at a time', async () => {
    stubPlayback()
    const user = userEvent.setup()
    render(<Attachments card={sounds} apply={vi.fn()} />)
    const [first, second] = screen.getAllByRole('button', { name: 'Play sound' })
    await user.click(first!)
    expect(first).toHaveAccessibleName('Pause sound')
    await user.click(second!)
    expect(second).toHaveAccessibleName('Pause sound')
    expect(first).toHaveAccessibleName('Play sound')
    await user.click(second!)
    expect(second).toHaveAccessibleName('Play sound')
  })

  it('the slider shows the length and jumps to a time', () => {
    stubPlayback()
    const { container } = render(<Attachments card={sounds} apply={vi.fn()} />)
    const slider = screen.getByRole('slider', { name: 'Position in theme.mp3' })
    expect(slider).toBeDisabled()
    const audio = container.querySelector('audio')!
    fireEvent.loadedMetadata(audio)
    expect(slider).toBeEnabled()
    expect(screen.getByText('3:40')).toBeInTheDocument()
    fireEvent.change(slider, { target: { value: '65' } })
    expect(audio.currentTime).toBe(65)
    expect(slider).toHaveAttribute('aria-valuetext', '1:05 of 3:40')
  })

  it('a sound that will not play falls back to a plain file row', () => {
    const { container } = render(<Attachments card={sounds} apply={vi.fn()} />)
    fireEvent.error(container.querySelector('audio')!)
    expect(screen.queryByRole('slider', { name: 'Position in theme.mp3' })).toBeNull()
    expect(screen.getByText('theme.mp3')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Play sound' })).toHaveLength(1)
  })

  it('has no Make cover, and still plays on a locked board', () => {
    render(<Attachments card={sounds} apply={vi.fn()} readOnly />)
    expect(screen.queryByRole('button', { name: 'Make cover' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Play sound' })).toHaveLength(2)
  })
})

describe('<CoverImage>', () => {
  it('renders nothing when the card has no cover', () => {
    const { container } = render(<CoverImage card={makeCard()} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when the cover attachment is not an image', () => {
    const card = makeCard({
      attachments: [makeAttachment({ id: 'doc-1', filename: 'doc.pdf' })],
      coverAttachmentId: 'doc-1'
    })
    const { container } = render(<CoverImage card={card} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders the cover image when the cover is an image', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic-1',
          filename: 'banner.png',
          mime: 'image/png'
        })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<CoverImage card={card} />)
    expect(screen.getByAltText('banner.png')).toBeInTheDocument()
  })

  it('renders a source-URL footer with the title when sourceUrl is set', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic-1',
          filename: 'preview.jpg',
          mime: 'image/jpeg',
          sourceUrl: 'https://example.com/article',
          sourceTitle: 'Article title'
        })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<CoverImage card={card} />)
    const link = screen.getByRole('link', { name: 'Article title' })
    expect(link).toHaveAttribute('href', 'https://example.com/article')
    // Plus the domain chip on the right.
    expect(screen.getByText('example.com')).toBeInTheDocument()
  })

  it('decodes HTML entities in the source title (&#x26BD; → ⚽)', () => {
    // Regression (ADR-0057): a Roblox page title arrives HTML-escaped;
    // the footer used to show the raw "[&#x26BD;] …" entity.
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic-1',
          filename: 'preview.jpg',
          mime: 'image/jpeg',
          sourceUrl: 'https://www.roblox.com/games/1/Soccer-Incremental',
          sourceTitle: '[&#x26BD;] Soccer Incremental'
        })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<CoverImage card={card} />)
    expect(
      screen.getByRole('link', { name: '[⚽] Soccer Incremental' })
    ).toBeInTheDocument()
  })

  it('right-click → Copy link writes the source URL to the clipboard', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic-1',
          filename: 'preview.jpg',
          mime: 'image/jpeg',
          sourceUrl: 'https://example.com/article',
          sourceTitle: 'Article title'
        })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<CoverImage card={card} />)
    // contextmenu bubbles from the link up to the footer's onContextMenu.
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Article title' }))
    await user.click(await screen.findByText('Copy link'))
    expect(writeText).toHaveBeenCalledWith('https://example.com/article')
    // Menu closes after the action.
    await waitFor(() => expect(screen.queryByText('Copy link')).toBeNull())
  })

  it('clicking the image opens the lightbox', async () => {
    const user = userEvent.setup()
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic-1',
          filename: 'banner.png',
          mime: 'image/png'
        })
      ],
      coverAttachmentId: 'pic-1'
    })
    render(<CoverImage card={card} />)
    await user.click(
      screen.getByRole('button', { name: /expand cover image/i })
    )
    // The lightbox uses the filename as alt text - both the inline
    // cover img and the lightbox img carry it.
    expect(screen.getAllByAltText('banner.png').length).toBeGreaterThan(1)
  })
})

describe('<CardCoverThumb>', () => {
  it('returns null when there is no cover', () => {
    const { container } = render(<CardCoverThumb card={makeCard()} />)
    expect(container.firstChild).toBeNull()
  })

  it('returns null when the cover attachment is not an image', () => {
    const card = makeCard({
      attachments: [makeAttachment({ id: 'doc-1', filename: 'doc.pdf' })],
      coverAttachmentId: 'doc-1'
    })
    const { container } = render(<CardCoverThumb card={card} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders the thumb image when the cover is an image', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic', filename: 'thumb.png', mime: 'image/png' })
      ],
      coverAttachmentId: 'pic'
    })
    const { container } = render(<CardCoverThumb card={card} />)
    expect(container.querySelector('img')).toBeTruthy()
  })

  it('adds a domain chip when the cover came from a URL fetch', () => {
    const card = makeCard({
      attachments: [
        makeAttachment({
          id: 'pic',
          filename: 'thumb.png',
          mime: 'image/png',
          sourceUrl: 'https://news.example.com/story'
        })
      ],
      coverAttachmentId: 'pic'
    })
    render(<CardCoverThumb card={card} />)
    expect(screen.getByText('news.example.com')).toBeInTheDocument()
  })

  it('fires onClick when given (in-list mode)', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const card = makeCard({
      attachments: [
        makeAttachment({ id: 'pic', filename: 'thumb.png', mime: 'image/png' })
      ],
      coverAttachmentId: 'pic'
    })
    const { container } = render(
      <CardCoverThumb card={card} onClick={onClick} />
    )
    await user.click(container.firstChild as Element)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('<Attachments> on a locked board (ADR-0089)', () => {
  it('no add, no cover buttons, no delete; the file still previews', () => {
    render(
      <Attachments
        card={makeCard({
          attachments: [makeAttachment({ id: 'a1', filename: 'shot.png', mime: 'image/png' })]
        })}
        apply={vi.fn()}
        readOnly
      />
    )
    expect(screen.queryByRole('button', { name: /Add attachment/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Make cover' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete attachment' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Preview image' })).toBeInTheDocument()
  })
})

describe('videos, Open in default app and dropped files', () => {
  const clip = (over: Partial<AttachmentView> = {}) =>
    makeAttachment({
      id: 'v1',
      filename: 'clip.mp4',
      relPath: 'attachments/v1/clip.mp4',
      mime: 'video/mp4',
      ...over
    })

  it('a video row shows its first frame and plays in the viewer', async () => {
    const user = userEvent.setup()
    const { baseElement } = render(
      <Attachments card={makeCard({ attachments: [clip()] })} apply={vi.fn()} />
    )
    const thumb = screen.getByRole('button', { name: 'Play video' })
    expect(thumb.querySelector('video')?.getAttribute('src')).toBe(
      'kanbini-file://attachments/v1/clip.mp4#t=0.1'
    )
    await user.click(thumb)
    expect(screen.getByRole('dialog', { name: 'clip.mp4' })).toBeInTheDocument()
    const player = baseElement.querySelector('[data-overlay="media-viewer"] video')
    expect(player).toHaveAttribute('controls')
  })

  it('a video can be made the cover', async () => {
    const user = userEvent.setup()
    const apply = vi.fn<(m: Mutation, o: unknown) => void>()
    render(<Attachments card={makeCard({ attachments: [clip()] })} apply={apply} />)
    await user.click(screen.getByRole('button', { name: 'Make cover' }))
    expect(apply.mock.calls[0]?.[0]).toEqual({
      type: 'card.update',
      id: 'c1',
      patch: { coverAttachmentId: 'v1' }
    })
  })

  it('a video cover is a still frame on the board and a player in the detail', () => {
    const card = makeCard({ attachments: [clip()], coverAttachmentId: 'v1' })
    const { container, unmount } = render(<CardCoverThumb card={card} />)
    const still = container.querySelector('video')!
    expect(still).not.toHaveAttribute('controls')
    expect(still).not.toHaveAttribute('autoplay')
    unmount()
    render(<CoverImage card={card} />)
    expect(screen.getByLabelText('clip.mp4')).toHaveAttribute('controls')
    expect(screen.getByRole('button', { name: 'Expand cover video' })).toBeInTheDocument()
  })

  it('Open in default app asks main and shows why it failed', async () => {
    const user = userEvent.setup()
    kanbiniMock().attachmentOpen.mockResolvedValue({ ok: false, error: 'No app for .xyz files.' })
    render(
      <Attachments
        card={makeCard({ attachments: [makeAttachment({ id: 'f1', filename: 'odd.xyz' })] })}
        apply={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Open in default app' }))
    expect(kanbiniMock().attachmentOpen).toHaveBeenCalledWith('f1')
    expect(await screen.findByRole('alert')).toHaveTextContent('No app for .xyz files.')
  })

  it('Open in default app is there on a locked board too (it only reads)', () => {
    render(
      <Attachments card={makeCard({ attachments: [makeAttachment()] })} apply={vi.fn()} readOnly />
    )
    expect(screen.getByRole('button', { name: 'Open in default app' })).toBeInTheDocument()
  })

  it('the empty list says files can be dropped or pasted', () => {
    render(<Attachments card={makeCard()} apply={vi.fn()} />)
    expect(screen.getByText(/drop files here or paste them with ctrl\+v/i)).toBeInTheDocument()
  })

  function dropFiles(target: Element, files: File[]): void {
    const dataTransfer = { types: ['Files'], files, dropEffect: 'none' }
    fireEvent.dragEnter(target, { dataTransfer })
    fireEvent.dragOver(target, { dataTransfer })
    fireEvent.drop(target, { dataTransfer })
  }

  it('dropping files on the card attaches them', () => {
    render(
      <FileDropZone cardId="c1" disabled={false}>
        <p>card body</p>
      </FileDropZone>
    )
    const body = screen.getByText('card body')
    fireEvent.dragEnter(body, { dataTransfer: { types: ['Files'], files: [] } })
    expect(screen.getByText('Drop to attach')).toBeInTheDocument()
    const gif = new File(['GIF89a'], 'cat.gif', { type: 'image/gif' })
    dropFiles(body, [gif])
    expect(kanbiniMock().attachmentAddFiles).toHaveBeenCalledWith('c1', [gif])
    expect(screen.queryByText('Drop to attach')).toBeNull()
  })

  it('a locked card takes no drop', () => {
    render(
      <FileDropZone cardId="c1" disabled>
        <p>card body</p>
      </FileDropZone>
    )
    dropFiles(screen.getByText('card body'), [new File(['x'], 'a.txt')])
    expect(screen.queryByText('Drop to attach')).toBeNull()
    expect(kanbiniMock().attachmentAddFiles).not.toHaveBeenCalled()
  })

  it('a text drag (not files) is left alone', () => {
    render(
      <FileDropZone cardId="c1" disabled={false}>
        <p>card body</p>
      </FileDropZone>
    )
    fireEvent.dragEnter(screen.getByText('card body'), {
      dataTransfer: { types: ['text/plain'], files: [] }
    })
    expect(screen.queryByText('Drop to attach')).toBeNull()
  })
})
