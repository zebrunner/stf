// Fork (Zebrunner): what the processor sends to the devices of a node, that node reads only
// (lib/units/processor/zebrunner-recipients.ts)
import {expect} from 'chai'

import zebrunnerNodes from '../../../lib/util/zebrunner-nodes.js'
import zebrunnerSeal from '../../../lib/util/zebrunner-seal.js'
import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'
import zebrunnerRecipients from '../../../lib/units/processor/zebrunner-recipients.js'
import type {DeviceRoute, NodeDocument} from '../../../lib/db/zebrunner-nodes.js'

var TOKENS: Record<string, string> = {
  'node-1': zebrunnerNodes.generateNodeToken('node-1')
, 'node-2': zebrunnerNodes.generateNodeToken('node-2')
, 'node-3': zebrunnerNodes.generateNodeToken('node-3')
}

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

function route(
  serial: string
, node: string | null
, fields: Partial<DeviceRoute> = {}
): DeviceRoute {
  return Object.assign({
    serial: serial
  , channel: `channel-${serial}`
  , node: node
  , nodeGeneration: 1
  , nodeSealed: true
  , owner: null
  , provider: {channel: `provider-${node}`}
  }, fields)
}

var DATA = wireutil.envelope(new wire.TypeMessage('a password'))

// what the node of the label reads of the messages
function readBy(label: string, messages: Array<Array<Buffer | string>>): string[] {
  var signer = zebrunnerSeal.nodeSigner(TOKENS[label])!
  return messages
    .map(function([channel, data]) {
      if (!zebrunnerSeal.isEncrypted(data)) {
        return `${String(channel)}:plain`
      }
      var decrypted = zebrunnerSeal.decrypt(signer, channel!, data)
      if (decrypted) {
        expect(decrypted.equals(DATA)).to.equal(true)
      }
      return decrypted ? `${String(channel)}:read` : null
    })
    .filter(function(entry): entry is string {
      return entry !== null
    })
}

describe('zebrunner: recipients of the messages to the devices', function() {
  var nodes: NodeDocument[]
    , devices: DeviceRoute[]

  beforeEach(function() {
    nodes = ['node-1', 'node-2', 'node-3'].map(function(label) {
      return nodeDocument(label)
    })
    devices = [
      route('a1', 'node-1', {owner: {group: 'group-alice'}})
    , route('a2', 'node-1')
    , route('b1', 'node-2', {owner: {group: 'group-alice'}})
    , route('c1', 'node-3', {nodeSealed: false, owner: {group: 'group-carol'}})
    , route('d1', 'node-1', {owner: {group: 'group-carol'}})
    , route('u1', null, {owner: {group: 'group-dave'}, provider: null})
    ]
  })

  function framesFor(channel: string, data: Buffer = DATA) {
    return zebrunnerRecipients.framesFor(zebrunnerRecipients.tableOf(nodes, devices), channel, data)
  }

  it('should encrypt the messages to a device for its node only', function() {
    var messages = framesFor('channel-a1')
    expect(messages).to.have.length(1)
    expect(messages[0]![1]).to.not.equal(DATA)
    expect(readBy('node-1', messages)).to.eql(['channel-a1:read'])
    expect(readBy('node-2', messages)).to.eql([])
    expect(readBy('node-2', framesFor('provider-node-1'))).to.eql([])
    expect(readBy('node-1', framesFor('provider-node-1'))).to.eql(['provider-node-1:read'])
  })

  it('should encrypt a message to a group once per node of its devices', function() {
    var messages = framesFor('group-alice')
    expect(messages).to.have.length(2)
    expect(readBy('node-1', messages)).to.eql(['group-alice:read'])
    expect(readBy('node-2', messages)).to.eql(['group-alice:read'])
    expect(readBy('node-3', messages)).to.eql([])
  })

  // a node of an earlier image cannot decrypt
  it('should send as it is to a channel with a device of a node that does not seal', function() {
    expect(readBy('node-2', framesFor('channel-c1'))).to.eql(['channel-c1:plain'])
    expect(readBy('node-2', framesFor('group-carol'))).to.eql(['group-carol:plain'])
  })

  it('should send nothing to the channels of devices without a node', function() {
    expect(framesFor('channel-u1')).to.eql([])
    expect(framesFor('group-dave')).to.eql([])
    nodes[1] = nodeDocument('node-2', {status: 'revoked'})
    expect(framesFor('channel-b1')).to.eql([])
    // enrolled again: the binding of the earlier generation is not valid
    nodes[1] = nodeDocument('node-2', {generation: 2})
    expect(framesFor('channel-b1')).to.eql([])
  })

  it('should send as it is to all the devices and to the other channels', function() {
    expect(framesFor(wireutil.global)).to.eql([[wireutil.global, DATA]])
    expect(framesFor('tx.unknown')).to.eql([['tx.unknown', DATA]])
  })

  it('should send a reply to the node it is for', function() {
    var table = zebrunnerRecipients.tableOf(nodes, [])
    var messages = zebrunnerRecipients.framesFor(table, 'provider-new', DATA, [
      {node: 'node-2', sealed: true}
    ])
    expect(readBy('node-2', messages)).to.eql(['provider-new:read'])
    expect(readBy('node-1', messages)).to.eql([])
    // a node unknown to the table
    expect(zebrunnerRecipients.framesFor(table, 'provider-new', DATA, [
      {node: 'node-9', sealed: true}
    ])).to.eql([['provider-new', DATA]])
  })

  describe('sender', function() {
    var reads: number
      , sent: Array<Array<Buffer | string>>
    var socket = {
      send: function(message: Array<Buffer | string>) {
        sent.push(message)
      }
    }
    var db = {
      loadNodes: function() {
        reads++
        return Promise.resolve(nodes)
      }
    , loadDeviceRoutes: function() {
        return Promise.resolve(devices.slice())
      }
    }
    var log = {
      warn: function() {}
    , error: function() {}
    }

    beforeEach(function() {
      reads = 0
      sent = []
    })

    it('should read the devices again after a change, before the next message', async function() {
      var recipients = zebrunnerRecipients.createRecipients(db, log, {refreshInterval: 60000})
      recipients.send(socket, ['channel-new', DATA])
      await recipients.drained()
      expect(readBy('node-2', sent)).to.eql(['channel-new:plain'])

      devices.push(route('new', 'node-1'))
      // not read again before a change
      recipients.send(socket, ['channel-new', DATA])
      await recipients.drained()
      recipients.invalidate()
      recipients.send(socket, ['channel-new', DATA])
      await recipients.drained()
      expect(reads).to.equal(2)
      expect(readBy('node-2', sent)).to.eql(['channel-new:plain', 'channel-new:plain'])
      expect(readBy('node-1', sent.slice(2))).to.eql(['channel-new:read'])
    })

    it('should read the devices again for a channel it does not know', async function() {
      var clock = 0
      var recipients = zebrunnerRecipients.createRecipients(db, log, {
        refreshInterval: 60000
      , now: function() {
          return clock
        }
      })
      recipients.send(socket, ['channel-a1', DATA])
      await recipients.drained()
      devices.push(route('new', 'node-1'))
      // read a moment ago: as it is
      clock = zebrunnerRecipients.MISS_REFRESH - 1
      recipients.send(socket, ['channel-new', DATA])
      await recipients.drained()
      clock = zebrunnerRecipients.MISS_REFRESH
      recipients.send(socket, ['channel-new', DATA])
      await recipients.drained()
      expect(reads).to.equal(2)
      expect(readBy('node-1', sent)).to.eql([
        'channel-a1:read', 'channel-new:plain', 'channel-new:read'
      ])
    })

    it('should send to all the devices only until it read the devices once', async function() {
      var errors: string[] = []
      var broken = Object.assign({}, db, {
        loadNodes: function() {
          return Promise.reject(new Error('database down'))
        }
      })
      var recipients = zebrunnerRecipients.createRecipients(broken, {
        warn: function() {}
      , error: function(...args: unknown[]) {
          errors.push(String(args[0]))
        }
      })
      recipients.send(socket, ['channel-a1', DATA])
      recipients.send(socket, ['tx.unknown', DATA])
      recipients.send(socket, [wireutil.global, DATA])
      await recipients.drained()
      expect(sent).to.eql([[wireutil.global, DATA]])
      expect(errors.filter(function(error) {
        return /^Dropped a message/.test(error)
      })).to.have.length(2)
    })

    it('should keep the order of the messages and send the extra frames', async function() {
      var recipients = zebrunnerRecipients.createRecipients(db, log)
      for (var i = 0; i < 5; i++) {
        recipients.send(socket, [i % 2 ? 'channel-a1' : wireutil.global, DATA, String(i)])
        if (i === 2) {
          recipients.invalidate()
        }
      }
      await recipients.drained()
      expect(sent.map(function(message) {
        return String(message[2])
      })).to.eql(['0', '1', '2', '3', '4'])
    })
  })
})
