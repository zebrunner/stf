// Fork (Zebrunner): lib/util/zebrunner-absent.ts
import {expect} from 'chai'

import zebrunnerAbsent from '../../../lib/util/zebrunner-absent.js'
import wire from '../../../lib/wire/index.js'

describe('zebrunner: the devices of a unit that stops', function() {
  function serials(sent: Buffer[][]) {
    return sent.map(function(message) {
      var envelope = wire.Envelope.decode(message[1]!)
      expect(envelope.type).to.equal(wire.MessageType.DeviceAbsentMessage)
      return wire.DeviceAbsentMessage.decode(envelope.message).serial
    })
  }

  it('should say each device is gone and wait for the messages to leave', async function() {
    var sent: Buffer[][] = []
    var push = {
      send: function(message: Buffer[], _flags?: number, callback?: () => void) {
        sent.push(message)
        setTimeout(callback!, 20)
      }
    }
    var start = Date.now()
    await zebrunnerAbsent.announceAbsent(push as never, ['a', 'b'], 50)
    expect(serials(sent)).to.eql(['a', 'b'])
    expect(Date.now() - start).to.be.at.least(65)
  })

  it('should not wait for long on a socket that does not take them', async function() {
    var push = {
      send: function(_message: Buffer[], flags?: number) {
        if (flags === 0) {
          throw new Error('closed')
        }
      }
    }
    var silent = {
      send: function() {}
    }
    var start = Date.now()
    await zebrunnerAbsent.announceAbsent(push as never, ['a'], 20)
    await zebrunnerAbsent.announceAbsent(silent as never, ['a'], 20)
    expect(Date.now() - start).to.be.below(500)
  })
})
