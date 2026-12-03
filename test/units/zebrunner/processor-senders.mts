// Fork (Zebrunner): a node acts on its own devices only, the sender guard of the processor
// (lib/units/processor/zebrunner-senders.ts)
import {expect} from 'chai'

import zebrunnerNodes from '../../../lib/util/zebrunner-nodes.js'
import zebrunnerSeal, {type Signer} from '../../../lib/util/zebrunner-seal.js'
import zmqcurve from '../../../lib/util/zmqcurve.js'
import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'
import processorNodes from '../../../lib/units/processor/zebrunner-nodes.js'
import zebrunnerSenders, {
  type DeviceState
, type Refusal
} from '../../../lib/units/processor/zebrunner-senders.js'
import type {NodeDocument} from '../../../lib/db/zebrunner-nodes.js'

var TOKENS: Record<string, string> = {
  'node-1': zebrunnerNodes.generateNodeToken('node-1')
, 'node-2': zebrunnerNodes.generateNodeToken('node-2')
}
var CURVE = zmqcurve.generateKeyPair()
var SERVER = zebrunnerSeal.signerOf({STF_ZMQ_CURVE_SECRET_KEY: CURVE.secretKey})!
var OWNER = new wire.OwnerMessage('mallory@example.com', 'Mallory', 'group-of-mallory')

function nodeDocument(label: string, fields: Partial<NodeDocument> = {}): NodeDocument {
  return Object.assign({
    label: label
  , address: '10.0.0.5'
  , publicKey: 'a'.repeat(64)
  , tokenHash: zebrunnerNodes.sha256(TOKENS[label]!)
  , status: 'active'
  , createdAt: new Date()
  , revokedAt: null
  , lastSeenAt: null
  , generation: 1
  }, fields) as NodeDocument
}

function signer(label: string): Signer {
  return zebrunnerSeal.nodeSigner(TOKENS[label])!
}

// frames <signer | null> <message>: what the processor gets from the triproxy of the devices
function frames(from: Signer | null, message: {$code: number, encode(): Buffer}, channel = 'ch') {
  var data = wireutil.envelope(message as never)
  var result: Array<Buffer | string> = [channel, data]
  return from ? result.concat([zebrunnerSeal.seal(from, result)]) : result
}

describe('zebrunner: senders of the messages of the devices', function() {
  var nodes: Record<string, NodeDocument>
    , devices: Record<string, DeviceState & {channel?: string}>
    , warnings: string[]
    , refusals: Refusal[]
    , handled: Array<{type: string, serial: string, sender: string}>
    , guard: ReturnType<typeof zebrunnerSenders.createSenderGuard>
    , handler: (channel: Buffer | string, data: Buffer, seal?: unknown) => void

  var db = {
    loadNode: function(label: string) {
      return Promise.resolve(nodes[label] || null)
    }
  , loadDeviceBySerial: function(serial: string) {
      return Promise.resolve(devices[serial] || null)
    }
  }
  var log = {
    warn: function(...args: unknown[]) {
      warnings.push(args.map(String).join(' '))
    }
  , error: function(...args: unknown[]) {
      warnings.push(args.map(String).join(' '))
    }
  }

  function create(serverKey: Buffer | null = zebrunnerSeal.serverKey(CURVE.secretKey)) {
    guard = zebrunnerSenders.createSenderGuard(db, log, {
      serverKey: serverKey
    , refused: function(refusal) {
        refusals.push(refusal)
      }
    })
    handler = guard.handler(function(channel, data) {
      var envelope = wire.Envelope.decode(data)
      var name = wire.ReverseMessageType[envelope.type]!
      var message = (wire as unknown as Record<string, {decode(data: unknown): {serial?: string}}>)[
        name
      ]!.decode(envelope.message)
      var sender = guard.current()
      var from = 'none'
      if (sender) {
        from = sender.kind === 'node' ? sender.label : sender.kind
      }
      handled.push({type: name, serial: message.serial || '', sender: from})
    })
  }

  async function send(from: Signer | null, message: {$code: number, encode(): Buffer}) {
    var [channel, data, seal] = frames(from, message)
    handler(channel!, data as Buffer, seal)
    await guard.drained()
  }

  beforeEach(function() {
    nodes = {'node-1': nodeDocument('node-1'), 'node-2': nodeDocument('node-2')}
    devices = {
      // a device of node-1 that runs this image, and one of a node of an earlier image
      sealed: {node: 'node-1', nodeGeneration: 1, nodeSealed: true, present: true}
    , legacy: {node: 'node-1', nodeGeneration: 1, nodeSealed: false, present: true}
    , mine: {node: 'node-2', nodeGeneration: 1, nodeSealed: true, present: true}
    }
    warnings = []
    refusals = []
    handled = []
    create()
  })

  it('should not let a node take a device of another node for an account', async function() {
    await send(signer('node-2'), new wire.JoinGroupMessage('sealed', OWNER))
    await send(signer('node-2'), new wire.JoinGroupByAdbFingerprintMessage('sealed', 'f', 'c'))
    await send(signer('node-2'), new wire.JoinGroupByVncAuthResponseMessage('sealed', 'r'))
    await send(signer('node-2'), new wire.JoinGroupMessage('legacy', OWNER))
    expect(handled).to.eql([])
    expect(refusals.map(function(refusal) {
      return refusal.reason
    })).to.eql(new Array(4).fill('the device is bound to the node "node-1"'))
    expect(warnings[0]).to.equal(
      'Dropped the %s of device "%s" from %s: %s JoinGroupMessage sealed node "node-2" ' +
      'the device is bound to the node "node-1"'
    )

    // its own node
    await send(signer('node-1'), new wire.JoinGroupMessage('sealed', OWNER))
    await send(signer('node-2'), new wire.JoinGroupMessage('mine', OWNER))
    expect(handled).to.eql([
      {type: 'JoinGroupMessage', serial: 'sealed', sender: 'node-1'}
    , {type: 'JoinGroupMessage', serial: 'mine', sender: 'node-2'}
    ])
  })

  it('should not let a node change the state of a device of another node', async function() {
    var status = new wire.DeviceStatusMessage('sealed', wire.DeviceStatus.ONLINE, 1)
    await send(signer('node-2'), status)
    await send(signer('node-2'), new wire.LeaveGroupMessage('sealed', OWNER, 'r'))
    await send(signer('node-2'), new wire.DeviceAbsentMessage('sealed'))
    await send(signer('node-2'), new wire.ConnectStartedMessage('sealed', 'evil:5555'))
    await send(signer('node-2'), new wire.SdkIosVersion('sealed', 'iPhone', '1'))
    expect(handled).to.eql([])
    expect(refusals[0]!.reason).to.equal('the device is bound to the active node "node-1"')

    // a device not bound yet, and one unplugged on its node long enough: any node may register it
    devices.fresh = {}
    devices.moved = {
      node: 'node-1', nodeGeneration: 1, nodeSealed: true, present: false
    , presenceChangedAt: new Date(Date.now() - processorNodes.REBIND_AFTER - 1000)
    }
    await send(signer('node-2'), new wire.DeviceStatusMessage('fresh', wire.DeviceStatus.ONLINE, 1))
    await send(signer('node-2'), new wire.DeviceStatusMessage('missing', 1, 1))
    await send(signer('node-2'), new wire.DeviceStatusMessage('moved', 1, 1))
    await send(signer('node-1'), status)
    expect(handled.map(function(entry) {
      return entry.serial
    })).to.eql(['fresh', 'missing', 'moved', 'sealed'])
  })

  it('should take a device of a node only when it is bound to that node', async function() {
    devices.fresh = {}
    await send(signer('node-2'), new wire.JoinGroupMessage('fresh', OWNER))
    await send(signer('node-2'), new wire.JoinGroupMessage('missing', OWNER))
    nodes['node-1'] = nodeDocument('node-1', {status: 'revoked'})
    await send(signer('node-2'), new wire.JoinGroupMessage('legacy', OWNER))
    expect(handled).to.eql([])
    expect(refusals.map(function(refusal) {
      return refusal.reason
    })).to.eql(new Array(3).fill('the device is not bound to an active node'))
  })

  // no better than no seal: what anyone could send
  it('should take a message with a seal that is not valid as one without a seal', async function() {
    // the seal of node-1 made with another token (not its current one), a revoked node, an
    // unknown node, a malformed seal
    var forged = zebrunnerSeal.nodeSigner(zebrunnerNodes.generateNodeToken('node-1'))!
    await send(forged, new wire.JoinGroupMessage('sealed', OWNER))
    await send(forged, new wire.DeviceStatusMessage('legacy', 1, 1))
    nodes['node-2'] = nodeDocument('node-2', {status: 'revoked'})
    await send(signer('node-2'), new wire.JoinGroupMessage('sealed', OWNER))
    delete nodes['node-2']
    await send(signer('node-2'), new wire.DeviceStatusMessage('sealed', 1, 1))
    var [channel, data] = frames(null, new wire.JoinGroupMessage('sealed', OWNER))
    handler(channel!, data as Buffer, 'mcs1.node-1.garbage')
    await guard.drained()
    await send(signer('node-1'), new wire.DeviceStatusMessage('sealed', 1, 1))
    expect(handled).to.eql([
      {type: 'DeviceStatusMessage', serial: 'legacy', sender: 'unsealed'}
    , {type: 'DeviceStatusMessage', serial: 'sealed', sender: 'node-1'}
    ])
    expect(refusals.map(function(refusal) {
      return refusal.sender
    })).to.eql(new Array(4).fill({kind: 'unsealed'}))
    expect(warnings.filter(function(warning) {
      return /^The seal "%s" of a message of device "%s" is not valid/.test(warning)
    // once a minute per label: node-1, node-2, a malformed one
    })).to.have.length(3)
    expect(warnings.join('\n')).to.not.include(TOKENS['node-1'])
  })

  it('should take the changes of the users and groups from the server units', async function() {
    await send(signer('node-1'), new wire.UpdateAccessTokenMessage())
    await send(null, new wire.DeleteUserMessage('alice@example.com'))
    await send(SERVER, new wire.DeleteUserMessage('alice@example.com'))
    await send(SERVER, new wire.DeviceAbsentMessage('sealed'))
    expect(handled).to.eql([
      {type: 'DeleteUserMessage', serial: '', sender: 'server'}
    , {type: 'DeviceAbsentMessage', serial: 'sealed', sender: 'server'}
    ])
    // the seal of the server units made with another key
    var other = zebrunnerSeal.signerOf({
      STF_ZMQ_CURVE_SECRET_KEY: zmqcurve.generateKeyPair().secretKey
    })!
    await send(other, new wire.DeleteUserMessage('alice@example.com'))
    expect(handled).to.have.length(2)
  })

  // a node of an earlier image does not seal
  it('should take a message without a seal for a device bound without one only', async function() {
    await send(null, new wire.JoinGroupMessage('legacy', OWNER))
    await send(null, new wire.DeviceStatusMessage('legacy', 1, 1))
    devices.fresh = {}
    await send(null, new wire.DeviceStatusMessage('fresh', 1, 1))
    await send(null, new wire.JoinGroupMessage('sealed', OWNER))
    await send(null, new wire.DeviceStatusMessage('sealed', 1, 1))
    await send(null, new wire.JoinGroupMessage('fresh', OWNER))
    expect(handled).to.eql([
      {type: 'JoinGroupMessage', serial: 'legacy', sender: 'unsealed'}
    , {type: 'DeviceStatusMessage', serial: 'legacy', sender: 'unsealed'}
    , {type: 'DeviceStatusMessage', serial: 'fresh', sender: 'unsealed'}
    ])
  })

  // no CURVE: anyone who reaches the triproxies is the server, as before
  it('should take a message without a seal as the server units without a key', async function() {
    create(null)
    await send(null, new wire.JoinGroupMessage('sealed', OWNER))
    await send(SERVER, new wire.DeleteUserMessage('alice@example.com'))
    // a node still acts on its own devices only
    await send(signer('node-2'), new wire.JoinGroupMessage('sealed', OWNER))
    expect(handled.map(function(entry) {
      return entry.sender
    })).to.eql(['server', 'server'])
  })

  it('should take a registration of a node for its own label only', async function() {
    var proof = new wire.DevicePortsMessage('sealed', 7400, 7401, 'node-1', 'f'.repeat(64), 'h')
    await send(signer('node-2'), proof)
    await send(signer('node-1'), proof)
    await send(null, proof)
    expect(handled.map(function(entry) {
      return entry.sender
    })).to.eql(['node-1', 'unsealed'])
  })

  it('should check a refusal again with the database', async function() {
    // cached: bound to node-1
    await send(signer('node-1'), new wire.DeviceStatusMessage('sealed', 1, 1))
    devices.sealed = {node: 'node-2', nodeGeneration: 1, nodeSealed: true, present: true}
    await send(signer('node-2'), new wire.JoinGroupMessage('sealed', OWNER))
    expect(handled.map(function(entry) {
      return entry.sender
    })).to.eql(['node-1', 'node-2'])
  })

  it('should handle the messages of a sender in their order', async function() {
    var slow = db.loadDeviceBySerial
    var calls = 0
    db.loadDeviceBySerial = function(serial: string) {
      calls++
      var value = devices[serial] || null
      return new Promise(function(resolve) {
        setTimeout(resolve, calls === 1 ? 30 : 0, value)
      })
    }
    try {
      for (var i = 0; i < 5; i++) {
        var [channel, data, seal] = frames(signer('node-1'), new wire.DeviceStatusMessage(
          i % 2 ? 'sealed' : 'legacy', 1, i
        ))
        handler(channel!, data as Buffer, seal)
      }
      await guard.drained()
    }
    finally {
      db.loadDeviceBySerial = slow
    }
    expect(handled.map(function(entry) {
      return entry.serial
    })).to.eql(['legacy', 'sealed', 'legacy', 'sealed', 'legacy'])
    expect(guard.current()).to.equal(null)
  })

  it('should pass a malformed message and a message of no device on', async function() {
    handler('ch', Buffer.from('not an envelope'))
    await guard.drained()
    await send(signer('node-2'), new wire.TransactionDoneMessage('sealed', 1, true))
    expect(handled).to.have.length(1)
    expect(handled[0]!.type).to.equal('TransactionDoneMessage')
  })
})
