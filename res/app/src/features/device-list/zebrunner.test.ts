// Fork (Zebrunner): the remembered filter of the device list
import {renderHook} from '@testing-library/react'
import {beforeEach, describe, expect, it} from 'vitest'
import {canEditNote, readStoredDeviceFilter, useStoredDeviceFilter} from './zebrunner'

describe('device list filter (Zebrunner)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('reads the stored filter', () => {
    window.localStorage.setItem('deviceFilter', 'platform: iOS')
    expect(readStoredDeviceFilter()).toBe('platform: iOS')
  })

  it('starts without a filter when nothing is stored', () => {
    expect(readStoredDeviceFilter()).toBe('')
  })

  it('stores the filter and forgets it when it is cleared', () => {
    const {rerender} = renderHook(({search}) => useStoredDeviceFilter(search), {
      initialProps: {search: 'serial: abc'}
    })
    expect(window.localStorage.getItem('deviceFilter')).toBe('serial: abc')
    rerender({search: ''})
    expect(window.localStorage.getItem('deviceFilter')).toBe(null)
  })
})

describe('device notes (Zebrunner)', () => {
  it('lets an admin or the user of the device edit its note', () => {
    expect(canEditNote({using: true}, false)).toBe(true)
    expect(canEditNote({using: false}, true)).toBe(true)
    expect(canEditNote({}, true)).toBe(true)
    expect(canEditNote({using: false}, false)).toBe(false)
    expect(canEditNote({}, false)).toBe(false)
  })
})
