// Fork (Zebrunner): an iOS unit that stops says its device is gone, after its group
// (lib/units/ios-device/plugins/group.ts, lib/util/zebrunner-absent.ts): the device stayed present
// and ready with no unit until the reaper missed its heartbeat, and a reservation then got a 504
import {EventEmitter} from 'node:events'

import syrup from '@devicefarmer/stf-syrup'
import {expect} from 'chai'

import wire from '../../../lib/wire/index.js'
import {importFresh, mockModule} from '../../helpers/module-mock.mts'

var lib = new URL('../../../lib/', import.meta.url)
var SERIAL = '00008110-000A1B2C3D4E0001'

describe('zebrunner: an iOS unit that stops', function() {
  var observers: Array<() => unknown>
    , pushed: Buffer[][]

  function module(file: string) {
    return new URL(file, lib)
  }

  async function group() {
    var router = {
      on: function() {
        return router
      }
    }
    var restores = [
      mockModule(module('util/lifecycle.js'), {default: {
        fatal: function() {}
      , observe: function(fn: () => unknown) {
          observers.push(fn)
        }
      }})
    , mockModule(module('units/ios-device/support/push.js'), {
        default: syrup.serial().define(function() {
          return {
            send: function(message: Buffer[], _flags?: number, callback?: () => void) {
              pushed.push(message)
              if (callback) {
                process.nextTick(callback)
              }
            }
          }
        })
      })
    , mockModule(module('units/ios-device/support/router.js'), {
        default: syrup.serial().define(function() {
          return router
        })
      })
    , mockModule(module('units/ios-device/support/sub.js'), {
        default: syrup.serial().define(function() {
          return {subscribe: function() {}, unsubscribe: function() {}}
        })
      })
    , mockModule(module('units/ios-device/support/channels.js'), {
        default: syrup.serial().define(function() {
          return Object.assign(new EventEmitter(), {
            register: function() {}
          , unregister: function() {}
          , keepalive: function() {}
          })
        })
      })
    , mockModule(module('units/ios-device/plugins/solo.js'), {
        default: syrup.serial().define(function() {
          return {channel: 'solo'}
        })
      })
    , mockModule(module('units/ios-device/plugins/devicestate.js'), {
        default: syrup.serial().define(function() {
          return {report: function() {}}
        })
      })
    ]
    try {
      return await (await importFresh(module('units/ios-device/plugins/group.js')))
        .default.consume({serial: SERIAL, groupTimeout: 900000})
    }
    finally {
      restores.forEach(function(restore) {
        restore()
      })
    }
  }

  function types() {
    return pushed.map(function(message) {
      var envelope = wire.Envelope.decode(message[1]!)
      return wire.ReverseMessageType[envelope.type]
    })
  }

  async function stop() {
    await Promise.all(observers.map(function(fn) {
      return fn()
    }))
  }

  beforeEach(function() {
    observers = []
    pushed = []
  })

  it('should say its device is gone', async function() {
    await group()
    await stop()
    expect(types()).to.eql(['DeviceAbsentMessage'])
    var envelope = wire.Envelope.decode(pushed[0]![1]!)
    expect(wire.DeviceAbsentMessage.decode(envelope.message).serial).to.equal(SERIAL)
  })

  it('should leave the group of its owner before', async function() {
    var plugin = await group()
    await plugin.join({email: 'alice@example.com', name: 'Alice', group: 'group-alice'})
    pushed = []
    await stop()
    expect(types()).to.eql(['LeaveGroupMessage', 'DeviceAbsentMessage'])
  })
})
