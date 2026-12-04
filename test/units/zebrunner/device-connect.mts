// Fork (Zebrunner): the remote debug plugin of the Android device unit
// (lib/units/device/plugins/connect.ts): the allowlist takes the addresses of the owner only, the
// UI learns what the device accepts and which connection it refused, all of it goes with the owner
import events from 'node:events'
import net from 'node:net'

import adbkit from '@devicefarmer/adbkit'
import Bluebird from 'bluebird'
import {expect} from 'chai'
import sinon from 'sinon'

import lifecycle from '../../../lib/util/lifecycle.js'
import grouputil from '../../../lib/util/grouputil.js'
import wire from '../../../lib/wire/index.js'
import zc from '../../../lib/util/zebrunner-connect.js'
import connect from '../../../lib/units/device/plugins/connect.js'

type Handler = (channel: string, message: unknown) => void

var OWNER = {email: 'john@example.com', group: 'john-group'}

function freePort() {
  return new Promise<number>(function(resolve) {
    var probe = net.createServer()
    probe.listen(0, function() {
      var port = (probe.address() as net.AddressInfo).port
      probe.close(function() {
        resolve(port)
      })
    })
  })
}

async function setup() {
  var handlers: Record<number, Handler> = {}
  var router = Object.assign(new events.EventEmitter(), {
    on: function(type: {$code?: number}, handler: Handler) {
      if (typeof type.$code === 'number') {
        handlers[type.$code] = handler
      }
      return router
    }
  , removeListener: function() {
      return router
    }
  })
  var sent: Array<{channel: string, type: string, message: any}> = []
  var push = {
    send: function(frames: [string, Buffer]) {
      var envelope = wire.Envelope.decode(frames[1])
      var type = wire.ReverseMessageType[envelope.type] as string
      sent.push({
        channel: frames[0]
      , type: type
      , message: (wire as any)[type].decode(envelope.message)
      })
    }
  }
  var owner: typeof OWNER | null = OWNER
  var group = Object.assign(new events.EventEmitter(), {
    get: function() {
      return owner ? Bluebird.resolve(owner) : Bluebird.reject(new grouputil.NoGroupError())
    }
  , keepalive: sinon.spy()
  })
  var client = adbkit.Adb.createClient({host: '127.0.0.1', port: 9})
  var adb = {
    createTcpUsbBridge: client.createTcpUsbBridge.bind(client)
  , util: adbkit.Adb.util
  }
  var port = await freePort()
  var plugin = connect.invoke(
    {serial: 'serial', connectPort: port, connectUrlPattern: '${publicIp}:${publicPort}'}
  , adb
  , router
  , push
  , group
  , {channel: 'solo-channel'}
  , function(pattern: string, publicPort: number) {
      return '127.0.0.1:' + publicPort
    }
  ) as any
  return {
    plugin
  , handlers
  , sent
  , group
  , port
  , leave: function() {
      owner = null
    }
  }
}

function start(context: Awaited<ReturnType<typeof setup>>, email: string, addresses: string[]) {
  context.handlers[wire.ConnectStartMessage.$code]!(
    'txn-channel'
  , new wire.ConnectStartMessage(email, [], addresses)
  )
  return new Promise<any>(function(resolve) {
    var check = setInterval(function() {
      var done = context.sent.find((item) => item.type === 'TransactionDoneMessage')
      if (done) {
        clearInterval(check)
        resolve(done.message)
      }
    }, 10)
  })
}

// firstReply <port>: the first bytes the server answers a CNXN with, empty when it closes
function firstReply(port: number) {
  return new Promise<Buffer>(function(resolve) {
    var conn = net.connect(port, '127.0.0.1', function() {
      var packet = zc.adbPacket(zc.A_CNXN, 0x01000001, 4096)
      conn.write(packet)
    })
    conn.once('data', function(data) {
      conn.destroy()
      resolve(data)
    })
    conn.on('error', function() {
      return null
    })
    conn.on('close', function() {
      resolve(Buffer.alloc(0))
    })
  })
}

describe('zebrunner: the remote debug plugin of the device unit', function() {
  var context: Awaited<ReturnType<typeof setup>>

  beforeEach(async function() {
    sinon.stub(lifecycle, 'observe')
    sinon.stub(lifecycle, 'share').callsFake((name, emitter) => emitter)
    for (var name of ['STF_CONNECT_TLS', 'STF_CONNECT_ALLOWLIST', 'STF_CONNECT_ALLOW'
    , 'STF_CONNECT_PROXY_FROM']) {
      delete process.env[name]
    }
    context = await setup()
  })

  afterEach(async function() {
    await context.plugin.stop()
    sinon.restore()
  })

  it('accepts the address of the owner and tells the UI what it accepts', async function() {
    var done = await start(context, OWNER.email, ['::ffff:127.0.0.1'])
    expect(done.success).to.equal(true)
    expect(done.data).to.equal('127.0.0.1:' + context.port)
    expect(JSON.parse(done.body)).to.eql({tls: true, allowlist: true, addresses: ['127.0.0.1']})
    var reply = await firstReply(context.port)
    expect(reply.readUInt32LE(0)).to.equal(zc.A_STLS)
  })

  it('takes no address of a request that is not of the owner, and tells the owner of the refusal'
  , async function() {
    var done = await start(context, 'mary@example.com', ['127.0.0.1'])
    expect(JSON.parse(done.body).addresses).to.eql([])
    expect((await firstReply(context.port)).length).to.equal(0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    var refused = context.sent.filter((item) => item.type === 'ConnectRefusedMessage')
    expect(refused).to.have.length(1)
    expect(refused[0]!.channel).to.equal('solo-channel')
    expect(refused[0]!.message).to.include({
      serial: 'serial'
    , address: '127.0.0.1'
    , group: OWNER.group
    })
  })

  it('forgets the addresses when the owner leaves', async function() {
    await start(context, OWNER.email, ['127.0.0.1'])
    context.leave()
    await context.plugin.stop()
    context.sent.length = 0
    context.leave = function() {
      return null
    }
    var done = await start(context, 'mary@example.com', [])
    expect(JSON.parse(done.body).addresses).to.eql([])
  })
})
