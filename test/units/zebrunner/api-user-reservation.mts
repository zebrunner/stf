// Fork (Zebrunner): POST /user/devices of lib/units/api/controllers/user.ts: a device that does not
// answer the reservation is marked unhealthy for not responding (lib/util/zebrunner-device-status.ts),
// with the database stubbed and the ZeroMQ sockets faked
import {EventEmitter} from 'node:events'

import {expect} from 'chai'
import sinon from 'sinon'

import lockutil from '../../../lib/util/lockutil.js'
import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'
import {importFresh, mockModule} from '../../helpers/module-mock.mts'

var dbapi = {
  setDeviceStatusOverride: sinon.stub()
}

var DEVICE = {
  serial: 'serial', channel: 'device-channel', present: true, ready: true, owner: null, using: false
}

var restoreDb = mockModule(new URL('../../../lib/db/index.js', import.meta.url), {default: {}})
var restoreDbApi = mockModule(new URL('../../../lib/db/api.js', import.meta.url), {default: dbapi})
var user = await importFresh(new URL('../../../lib/units/api/controllers/user.js', import.meta.url))
restoreDbApi()
restoreDb()

var USER = {email: 'john@example.com', name: 'John', group: 'john-group', groups: {subscribed: []}}

interface Reply {
  code: number
  body: any
}

// reserve [join]: calls the route; with join the device answers the GroupMessage it gets, as it would
function reserve(join: boolean): Promise<Reply> {
  var channelRouter = new EventEmitter()
  return new Promise<Reply>(function(resolve) {
    var reply: Reply = {code: 200, body: null}
    var res = {
      status: function(code: number) {
        reply.code = code
        return res
      }
    , json: function(body: unknown) {
        reply.body = body
        resolve(reply)
        return res
      }
    }
    var req = {
      body: {serial: 'serial'}
    , swagger: {params: {}}
    , user: USER
    , options: {
        push: {
          send: function() {
            if (join) {
              setImmediate(function() {
                channelRouter.emit(wireutil.global, wireutil.global, wireutil.envelope(
                  new wire.JoinGroupMessage(
                    'serial'
                  , new wire.OwnerMessage(USER.email, USER.name, USER.group)
                  , 'automation'
                  )
                ))
              })
            }
          }
        }
      , channelRouter: channelRouter
      }
    }
    user.addUserDevice(req, res)
  })
}

describe('zebrunner: the reservation of a device that does not answer', function() {
  beforeEach(function() {
    dbapi.setDeviceStatusOverride.reset()
    dbapi.setDeviceStatusOverride.resolves({})
    // the lock of the device in the database, as lib/util/lockutil.ts takes it
    sinon.stub(lockutil, 'lockGenericDevice').callsFake(function(_req, _res, lock) {
      lock.device = Object.assign({}, DEVICE)
      return Promise.resolve(true) as never
    })
    sinon.stub(lockutil, 'unlockDevice')
  })

  afterEach(function() {
    sinon.restore()
  })

  it('should mark the device unhealthy for not responding with its 504', async function() {
    var clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    try {
      var reply = reserve(false)
      await clock.tickAsync(5000)
      expect((await reply).code).to.equal(504)
      expect(dbapi.setDeviceStatusOverride.firstCall.args).to.eql([
        'serial', wire.DeviceStatus.UNHEALTHY, 'not-responding'
      ])
    }
    finally {
      clock.restore()
    }
  })

  it('should not mark a device that answers', async function() {
    var reply = await reserve(true)
    expect(reply.code).to.equal(200)
    expect(dbapi.setDeviceStatusOverride.called).to.equal(false)
  })
})
