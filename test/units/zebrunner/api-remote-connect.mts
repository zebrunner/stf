// Fork (Zebrunner): POST /user/devices/{serial}/remoteConnect of lib/units/api/controllers/user.ts:
// the addresses the remote debug accepts (ZEBRUNNER.md#remote-debug), with the database stubbed and
// the ZeroMQ sockets faked
import {EventEmitter} from 'node:events'

import {expect} from 'chai'
import sinon from 'sinon'

import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'
import {importFresh, mockModule} from '../../helpers/module-mock.mts'

var dbapi = {
  loadDevice: sinon.stub()
, loadUserAdbPublicKeys: sinon.stub()
}

var restoreDb = mockModule(new URL('../../../lib/db/index.js', import.meta.url), {default: {}})
var restoreDbApi = mockModule(new URL('../../../lib/db/api.js', import.meta.url), {default: dbapi})
var user = await importFresh(new URL('../../../lib/units/api/controllers/user.js', import.meta.url))
restoreDbApi()
restoreDb()

var USER = {email: 'john@example.com', name: 'John', group: 'john-group', groups: {subscribed: []}}

interface Call {
  code: number
  body: any
  sent: any[]
}

// connect <peer> <headers> [body]: calls the route from the peer address; the device answers the
// ConnectStartMessage it gets with ConnectStartedMessage, as it would
function connect(peer: string, headers: object, body?: unknown): Promise<Call> {
  var sent: any[] = []
  var channelRouter = new EventEmitter()
  return new Promise<Call>(function(resolve) {
    var call: Call = {code: 200, body: null, sent: sent}
    var res = {
      status: function(code: number) {
        call.code = code
        return res
      }
    , json: function(json: unknown) {
        call.body = json
        resolve(call)
        return res
      }
    }
    var params: Record<string, {value: unknown}> = {serial: {value: 'serial'}}
    if (typeof body !== 'undefined') {
      params.options = {value: body}
    }
    var req = {
      swagger: {params: params}
    , user: USER
    , headers: headers
    , connection: {remoteAddress: peer}
    , socket: {remoteAddress: peer}
    , options: {
        sub: {
          subscribe: function() {
            return null
          }
        , unsubscribe: function() {
            return null
          }
        }
      , push: {
          send: function(frames: [string, Buffer]) {
            var envelope = wire.Envelope.decode(frames[1])
            sent.push(wire.ConnectStartMessage.decode(envelope.message))
            setImmediate(function() {
              channelRouter.emit(envelope.channel!, envelope.channel
              , wireutil.envelope(new wire.ConnectStartedMessage('serial', 'node:7401')))
            })
          }
        }
      , channelRouter: channelRouter
      }
    }
    user.remoteConnectUserDeviceBySerial(req, res)
  })
}

describe('zebrunner: the addresses of the remote debug of the API', function() {
  beforeEach(function() {
    dbapi.loadDevice.reset()
    dbapi.loadDevice.resolves({
      next: function(callback: (err: Error | null, device: object) => void) {
        callback(null, {
          serial: 'serial', channel: 'device-channel', present: true, ready: true, owner: USER
        })
      }
    })
    dbapi.loadUserAdbPublicKeys.reset()
    dbapi.loadUserAdbPublicKeys.resolves(['QAAAAKEY user@host'])
  })

  it('sends the device the address of the client stf-proxy saw', async function() {
    var call = await connect('172.18.0.4', {'x-forwarded-for': '198.51.100.1, 203.0.113.7'})
    expect(call.body).to.include({success: true, remoteConnectUrl: 'node:7401'})
    expect(call.sent).to.have.length(1)
    expect(call.sent[0].email).to.equal(USER.email)
    expect(call.sent[0].adbPublicKeys).to.eql(['QAAAAKEY user@host'])
    expect(call.sent[0].addresses).to.eql(['203.0.113.7'])
  })

  it('takes the peer, not an X-Forwarded-For of a client that reached the API directly'
  , async function() {
    var call = await connect('::ffff:198.51.100.20', {'x-forwarded-for': '203.0.113.7'})
    expect(call.sent[0].addresses).to.eql(['198.51.100.20'])
  })

  it('adds the addresses of the body, for a client that asks for another host', async function() {
    var call = await connect('172.18.0.4', {'x-forwarded-for': '203.0.113.7'}, {
      addresses: ['::ffff:192.0.2.10', '2001:DB8::5', '203.0.113.7']
    })
    expect(call.sent[0].addresses).to.eql(['203.0.113.7', '192.0.2.10', '2001:db8::5'])
  })

  it('refuses networks, names and too many addresses', async function() {
    for (var addresses of [['10.0.0.0/8'], ['example.com'], 'not a list'
    , Array.from({length: 9}, (_, i) => '192.0.2.' + (i + 1))]) {
      var call = await connect('172.18.0.4', {}, {addresses})
      expect(call.code, JSON.stringify(addresses)).to.equal(400)
      expect(call.sent).to.have.length(0)
    }
  })
})
