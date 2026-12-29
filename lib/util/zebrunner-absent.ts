/**
* Fork (Zebrunner): a unit that stops says its devices are gone. Without it the device stayed present
* and ready with no unit behind it until the reaper missed its heartbeat (30 s): a reservation then
* got no answer (504) and the device was marked not-responding, often while its next unit was
* starting.
**/

import Promise from 'bluebird'

import wire from '../wire/index.js'
import wireutil from '../wire/util.js'

interface Pushable {
  send(message: Array<string | Buffer>, flags?: number, callback?: (err?: Error) => void): unknown
}

// How long the sent messages get to leave the process, which exits right after
export const FLUSH_DELAY = 500

// announceAbsent <push> <serials> [flushDelay]: a DeviceAbsentMessage of each device, resolved once
// they are handed to ZeroMQ and flushed, or after a bounded wait when the socket does not take them
export function announceAbsent(
  push: Pushable
, serials: string[]
, flushDelay = FLUSH_DELAY
): Promise<void> {
  if (!serials.length) {
    return Promise.resolve()
  }
  return Promise.all(serials.map(function(serial) {
    return new Promise<void>(function(resolve) {
      try {
        push.send([
          wireutil.global
        , wireutil.envelope(new wire.DeviceAbsentMessage(serial))
        ], 0, function() {
          resolve()
        })
      }
      catch (err) {
        resolve()
      }
    })
  }))
    .timeout(4 * flushDelay)
    .catch(Promise.TimeoutError, function() {
      return []
    })
    .delay(flushDelay)
    .then(function() {})
}

export default {FLUSH_DELAY, announceAbsent}
