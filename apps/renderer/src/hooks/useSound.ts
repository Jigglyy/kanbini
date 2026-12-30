import { useEffect, useRef, useState, type RefObject } from 'react'

/** The sound playing now. Starting another one pauses it. */
let nowPlaying: HTMLAudioElement | null = null

export interface Sound {
  /** Goes on the row's <audio>, along with `audioProps`. */
  ref: RefObject<HTMLAudioElement | null>
  audioProps: Pick<
    React.AudioHTMLAttributes<HTMLAudioElement>,
    'onPlay' | 'onPause' | 'onLoadedMetadata' | 'onDurationChange' | 'onTimeUpdate' | 'onError'
  >
  playing: boolean
  /** Where it is, in seconds. */
  time: number
  /** Its length in seconds; 0 until that is known. */
  duration: number
  /** The file is gone, or it's a format Chromium can't play. */
  failed: boolean
  toggle: () => void
  seek: (seconds: number) => void
}

/** Play / pause / seek for one <audio> element. */
export function useSound(): Sound {
  const ref = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [failed, setFailed] = useState(false)

  // `timeupdate` only fires about four times a second, which makes the
  // slider jump on a short sound. Follow it every frame while it plays.
  useEffect(() => {
    if (!playing) return
    let frame = requestAnimationFrame(function follow() {
      if (ref.current) setTime(ref.current.currentTime)
      frame = requestAnimationFrame(follow)
    })
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const readDuration = (e: React.SyntheticEvent<HTMLAudioElement>): void => {
    const d = e.currentTarget.duration
    // Infinity for a recording that never had its length written down.
    setDuration(Number.isFinite(d) ? d : 0)
  }

  return {
    ref,
    audioProps: {
      onPlay: (e) => {
        if (nowPlaying !== e.currentTarget) nowPlaying?.pause()
        nowPlaying = e.currentTarget
        setPlaying(true)
      },
      // Also fires when it reaches the end.
      onPause: (e) => {
        if (nowPlaying === e.currentTarget) nowPlaying = null
        setPlaying(false)
      },
      onLoadedMetadata: readDuration,
      onDurationChange: readDuration,
      onTimeUpdate: (e) => setTime(e.currentTarget.currentTime),
      onError: () => {
        setPlaying(false)
        setFailed(true)
      }
    },
    playing,
    time,
    duration,
    failed,
    toggle: () => {
      const el = ref.current
      if (!el) return
      // A play() cut short by a pause rejects; a broken file reports
      // itself through onError.
      if (el.paused) void el.play().catch(() => {})
      else el.pause()
    },
    seek: (seconds) => {
      if (ref.current) ref.current.currentTime = seconds
      setTime(seconds)
    }
  }
}
