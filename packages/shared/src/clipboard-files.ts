// Files copied in the OS file manager, read off the clipboard so Ctrl+V
// on an open card attaches the real files (a copied GIF keeps its
// animation, a PDF arrives as a PDF). Since Electron 44's clipboard
// rewrite, copied files show up as a `text/uri-list` entry listing every
// file as a `file:` URL (RFC 2483: one per line, `#` lines are comments).
// Main turns each URL into a path with node's fileURLToPath. Pure helper
// here so it's testable without Electron.

/** The `file:` URLs in a `text/uri-list`, in clipboard order. */
export function fileUrisInUriList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#") && /^file:/i.test(l));
}
