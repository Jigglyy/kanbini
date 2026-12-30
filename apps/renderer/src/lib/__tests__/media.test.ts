import { describe, expect, it } from 'vitest'
import { clockTime, isAudio } from '../media'

describe('isAudio', () => {
  it('goes by the stored type, then by the extension', () => {
    expect(isAudio({ mime: 'audio/mpeg', filename: 'theme' })).toBe(true)
    // Attached before Kanbini knew sound types: no stored type.
    expect(isAudio({ mime: null, filename: 'Theme.MP3' })).toBe(true)
    expect(isAudio({ mime: 'application/pdf', filename: 'doc.pdf' })).toBe(false)
    expect(isAudio({ mime: 'video/mp4', filename: 'clip.mp4' })).toBe(false)
  })
})

describe('clockTime', () => {
  it('shows minutes and seconds, and hours only when there are any', () => {
    expect(clockTime(0)).toBe('0:00')
    expect(clockTime(7.9)).toBe('0:07')
    expect(clockTime(220)).toBe('3:40')
    expect(clockTime(3725)).toBe('1:02:05')
  })
})
