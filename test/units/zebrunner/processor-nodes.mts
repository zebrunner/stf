// Fork (Zebrunner): the processor with the seals of the nodes and the encryption of the messages to
// their devices (lib/units/processor/index.ts, zebrunner-senders.ts, zebrunner-recipients.ts),
// through ZeroMQ: a node cannot act on the devices of another node, nor read the messages to them
import net from 'net'

import {expect} from 'chai'
import sinon from 'sinon'
import zmq from 'zeromq/v5-compat.js'

import lifecycle from '../../../lib/util/lifecycle.js'
import zebrunnerNodes from '../../../lib/util/zebrunner-nodes.js'
import zebrunnerSeal, {type NodeSigner, type Signer} from '../../../lib/util/zebrunner-seal.js'
import zmqcurve from '../../../lib/util/zmqcurve.js'
import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'
import type {NodeDocument} from '../../../lib/db/zebrunner-nodes.js'
import {importFresh, mockModule} from '../../helpers/module-mock.mts'

var TOKENS: Record<string, string> = {
  'node-1': zebrunnerNodes.generateNodeToken('node-1')
, 'node-2': zebrunnerNodes.generateNodeToken('node-2')
}
var CURVE = zmqcurve.generateKeyPair()
var MALLORY = {email: 'mallory@example.com', name: 'Mallory', group: 'group-mallory'}
var ALICE = {email: 'alice@example.com', name: 'Alice', group: 'group-alice'}

function freePort(): Promise<number> {
  return new Promise(function(resolve, reject) {
    var server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', function() {
      var port = (server.address() as net.AddressInfo).port
      server.close(function() {
        resolve(port)
      })
    })
  })
}

function delay(ms: number) {
  return new Promise(function(resolve) {
    setTimeout(resolve, ms)
  })
}

function nodeDocument(label: string): NodeDocument {
  return {
    label: label
  , address: '10.0.0.5'
  , publicKey: 'a'.repeat(64)
  , tokenHash: zebrunnerNodes.sha256(TOKENS[label]!)
  , status: 'active'
  , createdAt: new Date()
  , revokedAt: null
  , lastSeenAt: null
  , generation: 1
  } as unknown as NodeDocument
}

function signer(label: string): Signer {
  return zebrunnerSeal.nodeSigner(TOKENS[label])!
}

function device(serial: string, node: string, owner: typeof ALICE | null) {
  return {
    serial: serial
  , channel: `channel-${serial}`
  , node: node
  , nodeGeneration: 1
  , nodeSealed: true
  , present: true
  , owner: owner
  , provider: {channel: `provider-${node}`}
  }
}

describe('zebrunner: processor and the nodes', function() {
  this.timeout(10000)

  var devices: Record<string, ReturnType<typeof device>>
    , owners: Array<[string, string]>
    , ready: Array<[string, string]>
    , ports: Array<[string, unknown]>
    , recovered: Array<[string, number, string]>
    , recovers: number
    , notResponding: Array<{serial: string, channel: string}>
    , lowBatteries: Array<[string, boolean]>
    , appSide: ReturnType<typeof zmq.socket>
    , devSide: ReturnType<typeof zmq.socket>
    , toApp: Array<Buffer[]>
    , toDevices: Array<Buffer[]>
    , processorDone: () => void

  var dbapi = {
    loadNode: function(label: string) {
      return Promise.resolve(TOKENS[label] ? nodeDocument(label) : null)
    }
  , loadNodes: function() {
      return Promise.resolve(Object.keys(TOKENS).map(nodeDocument))
    }
  , loadDeviceBySerial: function(serial: string) {
      return Promise.resolve(devices[serial] || null)
    }
  , loadDeviceRoutes: function() {
      return Promise.resolve(Object.values(devices))
    }
  , setDeviceOwner: function(serial: string, owner: {email: string}) {
      owners.push([serial, owner.email])
      return Promise.resolve({})
    }
  , setDeviceUsage: function() {
      return Promise.resolve({})
    }
  , unsetDeviceOwner: function() {
      return Promise.resolve({})
    }
  , unsetDeviceUsage: function() {
      return Promise.resolve({})
    }
  , setDeviceBattery: function() {
      return Promise.resolve({})
    }
  , setDeviceLowBattery: function(serial: string, lowBattery: boolean) {
      lowBatteries.push([serial, lowBattery])
      return Promise.resolve({replaced: 1})
    }
  , recoverDeviceStatus: function(serial: string, status: number, reason: string) {
      recovered.push([serial, status, reason])
      return Promise.resolve({replaced: recovers})
    }
  , loadDevicesOfStatus: function() {
      return Promise.resolve(notResponding || [])
    }
  , lookupUserByAdbFingerprint: function(fingerprint: string) {
      return Promise.resolve(fingerprint === 'key-of-mallory' ? MALLORY : null)
    }
  , saveDeviceStatus: function() {
      return Promise.resolve({replaced: 1})
    }
  , setDevicePorts: function(message: {serial: string}, binding: unknown) {
      ports.push([message.serial, binding])
      return Promise.resolve({})
    }
  , saveDeviceInitialState: function(
      serial: string
    , message: {provider: {channel: string}}
    ) {
      var saved = Object.assign(device(serial, '', null), {
        node: null, channel: null, provider: {channel: message.provider.channel}
      })
      devices[serial] = saved
      var now = new Date()
      return Promise.resolve(Object.assign({}, saved, {group: {
        id: 'g', name: 'g', owner: {email: 'a@example.com', name: 'a'}
      , lifeTime: {start: now, stop: now}, class: 'once', repetitions: 0, originName: 'g'
      }}))
    }
  , setDeviceReady: function(serial: string, channel: string) {
      ready.push([serial, channel])
      return Promise.resolve({changes: []})
    }
  }

  // what the node of the label reads of the messages to the devices
  function readBy(label: string) {
    var me = signer(label) as NodeSigner
    return toDevices
      .map(function([channel, data]) {
        var plain = zebrunnerSeal.isEncrypted(data) ?
          zebrunnerSeal.decrypt(me, channel!, data) :
          data!
        if (!plain) {
          return null
        }
        var envelope = wire.Envelope.decode(plain)
        return `${String(channel)}:${wire.ReverseMessageType[envelope.type]}`
      })
      .filter(Boolean)
  }

  async function until(check: () => boolean) {
    for (var i = 0; i < 100 && !check(); i++) {
      await delay(20)
    }
  }

  function fromNode(from: Signer | null, channel: string, message: {$code: number}) {
    var data = wireutil.envelope(message as never)
    var frames: Array<Buffer | string> = [channel, data]
    devSide.send(from ? frames.concat([zebrunnerSeal.seal(from, frames)]) : frames)
  }

  before(async function() {
    var observers: Array<() => unknown> = []
    sinon.stub(lifecycle, 'observe').callsFake(function(observer: () => unknown) {
      observers.push(observer)
      return lifecycle
    })
    // the processor checks the seals of the server units (CURVE)
    var key = zebrunnerSeal.serverKey(CURVE.secretKey)
    sinon.stub(zebrunnerSeal, 'serverKey').returns(key)
    var restoreDb = mockModule(new URL('../../../lib/db/index.js', import.meta.url), {
      default: {
        ensureConnectivity: function(fn: (options: unknown) => void) {
          return fn
        }
      }
    })
    var restoreDbApi = mockModule(new URL('../../../lib/db/api.js', import.meta.url), {
      default: dbapi
    })
    var processor = await importFresh(
      new URL('../../../lib/units/processor/index.js', import.meta.url)
    )
    restoreDbApi()
    restoreDb()

    var appPort = await freePort()
    var devPort = await freePort()
    appSide = zmq.socket('dealer')
    devSide = zmq.socket('dealer')
    appSide.bindSync(`tcp://127.0.0.1:${appPort}`)
    devSide.bindSync(`tcp://127.0.0.1:${devPort}`)
    appSide.on('message', function(...frames: Buffer[]) {
      toApp.push(frames)
    })
    devSide.on('message', function(...frames: Buffer[]) {
      toDevices.push(frames)
    })
    processor.default({
      name: 'proc-test'
    , autoRestoreOwner: false
    , publicIp: '127.0.0.1'
    , probeInterval: 100
    , endpoints: {
        appDealer: [`tcp://127.0.0.1:${appPort}`]
      , devDealer: [`tcp://127.0.0.1:${devPort}`]
      }
    })
    processorDone = function() {
      observers.forEach(function(observer) {
        observer()
      })
      appSide.close()
      devSide.close()
    }
    await delay(300)
  })

  after(function() {
    processorDone()
    sinon.restore()
  })

  beforeEach(function() {
    devices = {
      victim: device('victim', 'node-1', ALICE)
    , own: device('own', 'node-2', null)
    }
    owners = []
    ready = []
    ports = []
    recovered = []
    recovers = 0
    notResponding = []
    lowBatteries = []
    toApp = []
    toDevices = []
  })

  it('should not let a node take a device of another node for an account', async function() {
    fromNode(signer('node-2'), 'channel-victim', new wire.JoinGroupMessage(
      'victim', new wire.OwnerMessage(MALLORY.email, MALLORY.name, MALLORY.group)
    ))
    // without a seal: a node of an earlier image, the device is bound sealed
    fromNode(null, 'channel-victim', new wire.JoinGroupMessage(
      'victim', new wire.OwnerMessage(MALLORY.email, MALLORY.name, MALLORY.group)
    ))
    fromNode(signer('node-1'), 'channel-victim', new wire.JoinGroupMessage(
      'victim', new wire.OwnerMessage(ALICE.email, ALICE.name, ALICE.group)
    ))
    await until(function() {
      return toApp.length > 0
    })
    await delay(100)
    expect(owners).to.eql([['victim', ALICE.email]])
    expect(toApp).to.have.length(1)
  })

  it('should send an automatic join to the channel of the device of the key', async function() {
    // the device of node-2 names the channel of the device of node-1
    fromNode(signer('node-2'), 'channel-victim', new wire.JoinGroupByAdbFingerprintMessage(
      'own', 'key-of-mallory', 'comment'
    ))
    // and the device of node-1 itself
    fromNode(signer('node-2'), 'channel-victim', new wire.JoinGroupByAdbFingerprintMessage(
      'victim', 'key-of-mallory', 'comment'
    ))
    await until(function() {
      return toDevices.length > 0
    })
    await delay(100)
    expect(toDevices.map(function(frames) {
      return String(frames[0])
    })).to.eql(['channel-own'])
    expect(readBy('node-2')).to.eql(['channel-own:AutoGroupMessage'])
    expect(readBy('node-1')).to.eql([])
  })

  it('should let the node of a device only read the messages to it', async function() {
    var text = wireutil.envelope(new wire.TypeMessage('a password'))
    appSide.send(['channel-victim', text])
    appSide.send([ALICE.group, text])
    appSide.send([wireutil.global, wireutil.envelope(new wire.AdbKeysUpdatedMessage())])
    await until(function() {
      return toDevices.length >= 3
    })
    expect(toDevices.every(function(frames) {
      return !frames[1]!.includes(Buffer.from('a password'))
    })).to.equal(true)
    expect(readBy('node-1')).to.eql([
      'channel-victim:TypeMessage', 'group-alice:TypeMessage', '*ALL:AdbKeysUpdatedMessage'
    ])
    expect(readBy('node-2')).to.eql(['*ALL:AdbKeysUpdatedMessage'])
  })

  it('should make ready a device for its node, the replies for that node only', async function() {
    devices.fresh = Object.assign(device('fresh', 'node-1', null), {node: null, channel: null})
    var proof = zebrunnerNodes.deviceBinding(TOKENS['node-1'], {
      serial: 'fresh', providerHost: '10.0.0.5', screenPort: 7400, connectPort: 7401
    })
    fromNode(signer('node-1'), wireutil.global, new wire.DevicePortsMessage(
      'fresh', 7400, 7401, proof.node, proof.nodeProof, proof.providerHost
    ))
    // another node makes it ready on a channel of its own, before and after its registration
    var evil = new wire.DeviceReadyMessage('fresh', 'channel-evil')
    fromNode(signer('node-2'), wireutil.global, evil)
    await until(function() {
      return ports.length > 0
    })
    devices.fresh = Object.assign(device('fresh', 'node-1', null), {channel: null})
    fromNode(signer('node-2'), wireutil.global, evil)
    var good = new wire.DeviceReadyMessage('fresh', 'channel-fresh')
    fromNode(signer('node-1'), wireutil.global, good)
    await until(function() {
      return toDevices.length >= 2
    })
    await delay(100)
    expect(ports).to.eql([['fresh', {node: 'node-1', nodeGeneration: 1, nodeSealed: true}]])
    expect(ready).to.eql([['fresh', 'channel-fresh']])
    expect(readBy('node-1')).to.eql([
      'channel-fresh:DeviceRegisteredMessage', 'channel-fresh:ProbeMessage'
    ])
    expect(readBy('node-2')).to.eql([])
  })

  it('should acknowledge a new device of a node of an earlier image, as it is', async function() {
    var introduction = function(serial: string, provider: string) {
      return new wire.DeviceIntroductionMessage(
        serial, wire.DeviceStatus.ONLINE, new wire.ProviderMessage(provider, 'p'), Date.now()
      )
    }
    fromNode(null, wireutil.global, introduction('legacy-new', 'provider-legacy'))
    fromNode(signer('node-2'), wireutil.global, introduction('sealed-new', 'provider-node-2'))
    await until(function() {
      return toDevices.length >= 2
    })
    await delay(100)
    expect(toDevices.map(function(frames) {
      return [String(frames[0]), zebrunnerSeal.encryptedFor(frames[1]) || 'as it is']
    })).to.eql([['provider-legacy', 'as it is'], ['provider-node-2', 'node-2']])
    expect(readBy('node-1')).to.eql(['provider-legacy:DeviceRegisteredMessage'])
  })

  it('should not take the state of a device from another node', async function() {
    fromNode(signer('node-2'), 'channel-victim', new wire.DeviceStatusMessage(
      'victim', wire.DeviceStatus.OFFLINE, 1
    ))
    fromNode(signer('node-1'), 'channel-victim', new wire.DeviceStatusMessage(
      'victim', wire.DeviceStatus.ONLINE, 2
    ))
    await until(function() {
      return toApp.length > 0
    })
    await delay(100)
    expect(toApp.map(function(frames) {
      var envelope = wire.Envelope.decode(frames[1]!)
      return wire.DeviceStatusMessage.decode(envelope.message).status
    })).to.eql([wire.DeviceStatus.ONLINE])
  })

  it('should make a device online again when its unit answers after no answer', async function() {
    recovers = 1
    fromNode(signer('node-1'), 'channel-victim', new wire.LeaveGroupMessage(
      'victim', new wire.OwnerMessage(ALICE.email, ALICE.name, ALICE.group), 'automatic_timeout'
    ))
    await until(function() {
      return toApp.length >= 2
    })
    expect(recovered).to.eql([['victim', wire.DeviceStatus.UNHEALTHY, 'not-responding']])
    var statuses = toApp
      .map(function(frames) {
        return wire.Envelope.decode(frames[1]!)
      })
      .filter(function(envelope) {
        return envelope.type === wire.MessageType.DeviceStatusMessage
      })
      .map(function(envelope) {
        var message = wire.DeviceStatusMessage.decode(envelope.message)
        return [message.serial, message.status]
      })
    expect(statuses).to.eql([['victim', wire.DeviceStatus.ONLINE]])
  })

  it('should leave the status alone when it has no reason to recover', async function() {
    fromNode(signer('node-1'), 'channel-victim', new wire.JoinGroupMessage(
      'victim', new wire.OwnerMessage(ALICE.email, ALICE.name, ALICE.group)
    ))
    await until(function() {
      return recovered.length > 0
    })
    await delay(100)
    expect(recovered).to.have.length(1)
    expect(toApp).to.have.length(1)
  })

  // the probes of the devices marked not-responding the node of the label reads: [channel, tx]
  function probesReadBy(label: string) {
    var me = signer(label) as NodeSigner
    return toDevices
      .map(function([channel, data]) {
        var plain = zebrunnerSeal.isEncrypted(data) ?
          zebrunnerSeal.decrypt(me, channel!, data) :
          null
        var envelope = plain ? wire.Envelope.decode(plain) : null
        return envelope && envelope.type === wire.MessageType.RingerGetMessage ?
          [String(channel), envelope.channel] :
          null
      })
      .filter(Boolean) as Array<[string, string]>
  }

  it('should ask a device marked not-responding until it answers', async function() {
    recovers = 1
    notResponding = [{serial: 'victim', channel: 'channel-victim'}]
    await until(function() {
      return probesReadBy('node-1').length > 0
    })
    // for the node of the device only
    expect(probesReadBy('node-2')).to.eql([])
    var [channel, tx] = probesReadBy('node-1')[0]!
    expect(channel).to.equal('channel-victim')
    expect(recovered).to.eql([])

    fromNode(signer('node-1'), tx, new wire.TransactionDoneMessage(
      'victim', 0, false, 'Not supported on iOS'
    ))
    await until(function() {
      return recovered.length > 0
    })
    expect(recovered).to.eql([['victim', wire.DeviceStatus.UNHEALTHY, 'not-responding']])
    await until(function() {
      return toApp.length > 0
    })
    // the UI gets the new status, not the answer to the probe
    expect(toApp.map(function(frames) {
      return wire.Envelope.decode(frames[1]!).type
    })).to.eql([wire.MessageType.DeviceStatusMessage])
  })

  it('should not take the answer of another device for the one probed', async function() {
    notResponding = [{serial: 'victim', channel: 'channel-victim'}]
    await until(function() {
      return probesReadBy('node-1').length > 0
    })
    var tx = probesReadBy('node-1')[0]![1]
    notResponding = []
    fromNode(signer('node-2'), tx, new wire.TransactionDoneMessage('own', 0, true, ''))
    fromNode(signer('node-2'), 'tx-unknown', new wire.TransactionDoneMessage('victim', 0, true, ''))
    await until(function() {
      return toApp.length >= 2
    })
    await delay(100)
    expect(recovered).to.eql([])
    expect(toApp).to.have.length(2)
  })

  it('should tell the UI when a device of its node gets low on battery', async function() {
    var battery = function(level: number) {
      return new wire.BatteryEvent('victim', 'discharging', 'good', 'usb', level, 100, 30, 4.1)
    }
    fromNode(signer('node-1'), 'channel-victim', battery(10))
    // between the threshold and the release level: kept as it is, nothing written
    fromNode(signer('node-1'), 'channel-victim', battery(20))
    await until(function() {
      return toApp.length >= 3
    })
    await delay(100)
    expect(lowBatteries).to.eql([['victim', true]])
    var messages = toApp
      .map(function(frames) {
        return wire.Envelope.decode(frames[1]!)
      })
      .filter(function(envelope) {
        return envelope.type === wire.MessageType.DeviceLowBatteryMessage
      })
      .map(function(envelope) {
        var message = wire.DeviceLowBatteryMessage.decode(envelope.message)
        return [message.serial, message.lowBattery]
      })
    expect(messages).to.eql([['victim', true]])
  })
})
