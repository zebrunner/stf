// Fork (Zebrunner): the device list remembers its filter and its scroll position, and keeps its
// view tabs on phones (basic mode)
import {useEffect, type RefObject} from 'react'
import {basicMode} from '@/ui/modes'

export const viewTabsInBasicMode = true

export function readStoredDeviceFilter(): string {
  try {
    return window.localStorage.getItem('deviceFilter') || ''
  }
  catch {
    return ''
  }
}

function storeDeviceFilter(value: string): void {
  try {
    if (value) {
      window.localStorage.setItem('deviceFilter', value)
    }
    else {
      window.localStorage.removeItem('deviceFilter')
    }
  }
  catch {
    // localStorage can be disabled or full; filtering must still work.
  }
}

export function useStoredDeviceFilter(search: string): void {
  useEffect(() => {
    storeDeviceFilter(search)
  }, [search])
}

export function useStoredScrollPosition(ref: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const content = ref.current
    if (!content || basicMode) {
      content?.scrollTo(0, 0)
      return undefined
    }
    const stored = window.localStorage.getItem('scrollPosition')
    if (stored) {
      content.scrollTo(0, Number(stored))
    }
    function saveScroll() {
      window.localStorage.setItem('scrollPosition', String(content!.scrollTop))
    }
    content.addEventListener('scroll', saveScroll, {passive: true})
    return () => content.removeEventListener('scroll', saveScroll)
  }, [ref])
}

// The note of a device (lib/util/zebrunner-device-note.ts): an admin or the user of the device sets
// it, at most DEVICE_NOTE_MAX_LENGTH characters; the cell renders it as text
export const DEVICE_NOTE_MAX_LENGTH = 2000

export function canEditNote(device: {using?: boolean}, admin: boolean): boolean {
  return admin || Boolean(device.using)
}
