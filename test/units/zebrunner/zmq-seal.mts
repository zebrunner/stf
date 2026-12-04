// Fork (Zebrunner): the seal of the messages the units push and the encryption of the messages to the
// devices of a node, lib/util/zebrunner-seal.ts
import net from 'net'

import {expect} from 'chai'
import zmq from 'zeromq/v5-compat.js'

import zebrunnerNodes from '../../../lib/util/zebrunner-nodes.js'
import zebrunnerSeal from '../../../lib/util/zebrunner-seal.js'
import zmqcurve from '../../../lib/util/zmqcurve.js'
import wire from '../../../lib/wire/index.js'
import wireutil from '../../../lib/wire/util.js'

var TOKEN_1 = zebrunnerNodes.generateNodeToken('node-1')
var TOKEN_2 = zebrunnerNodes.generateNodeToken('node-2')
var NODE_1 = zebrunnerSeal.nodeSigner(TOKEN_1)!
var NODE_2 = zebrunnerSeal.nodeSigner(TOKEN_2)!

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

function envelope() {
  return wireutil.envelope(new wire.TypeMessage('a password'))
}

describe('zebrunner: seal and encryption of the ZeroMQ messages', function() {
  describe('signers', function() {
    it('should seal as the node of STF_NODE_TOKEN, else as the server units', function() {
      var curve = zmqcurve.generateKeyPair()
      var node = zebrunnerSeal.signerOf({
        STF_NODE_TOKEN: TOKEN_1, STF_ZMQ_CURVE_SECRET_KEY: curve.secretKey
      })
      expect(node!.kind).to.equal('node')
      expect(node!.label).to.equal('node-1')
      var server = zebrunnerSeal.signerOf({STF_ZMQ_CURVE_SECRET_KEY: curve.secretKey})
      expect(server!.kind).to.equal('server')
      expect(server!.macKey.equals(zebrunnerSeal.serverKey(curve.secretKey)!)).to.equal(true)
      expect(zebrunnerSeal.signerOf({})).to.equal(null)
      // a malformed token seals nothing, not as the server either
      expect(zebrunnerSeal.signerOf({
        STF_NODE_TOKEN: 'mcn1.node-1.short', STF_ZMQ_CURVE_SECRET_KEY: curve.secretKey
      })).to.equal(null)
    })

    it('should derive the keys of a node from the hash of its token, none is the hash', function() {
      var hash = zebrunnerNodes.sha256(TOKEN_1)
      var keys = zebrunnerSeal.nodeKeys(hash)!
      expect(keys.macKey.equals(NODE_1.macKey)).to.equal(true)
      expect(keys.encKey.equals(NODE_1.encKey)).to.equal(true)
      expect(keys.macKey.toString('hex')).to.not.equal(hash)
      expect(keys.encKey.toString('hex')).to.not.equal(hash)
      expect(keys.macKey.equals(keys.encKey)).to.equal(false)
      expect(zebrunnerSeal.nodeKeys('not a hash')).to.equal(null)
    })
  })

  describe('seal', function() {
    it('should verify the frames it sealed with the key of the sender only', function() {
      var frames = ['channel', envelope()]
      var seal = zebrunnerSeal.parseSeal(zebrunnerSeal.seal(NODE_1, frames))!
      expect(seal.label).to.equal('node-1')
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, seal, frames)).to.equal(true)
      expect(zebrunnerSeal.verifySeal(NODE_2.macKey, seal, frames)).to.equal(false)
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, seal, ['other', frames[1]!])).to.equal(false)
      var other = wireutil.envelope(new wire.TypeMessage('another text'))
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, seal, [frames[0]!, other])).to.equal(false)
      // the label is sealed as well
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, {label: 'node-2', mac: seal.mac}, frames))
        .to.equal(false)
      // the frames cannot be split differently
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, seal, ['chan', 'nel', frames[1]!]))
        .to.equal(false)
    })

    it('should parse the seals of the nodes and of the server units only', function() {
      var server = zebrunnerSeal.signerOf({
        STF_ZMQ_CURVE_SECRET_KEY: zmqcurve.generateKeyPair().secretKey
      })!
      expect(zebrunnerSeal.parseSeal(zebrunnerSeal.seal(server, ['a']))!.label).to.equal('@')
      ;[null, '', 'mcs1.node-1.short', 'mcs1.Node.' + 'a'.repeat(43)
      , 'mcs2.node-1.' + 'a'.repeat(43), Buffer.alloc(200, 'a')].forEach(function(frame) {
        expect(zebrunnerSeal.parseSeal(frame), String(frame)).to.equal(null)
      })
    })
  })

  describe('encryption', function() {
    it('should be readable by the node it is for, on its channel only', function() {
      var data = envelope()
      var encrypted = zebrunnerSeal.encrypt('node-1', NODE_1.encKey, 'channel', data)
      expect(encrypted.includes(Buffer.from('a password'))).to.equal(false)
      expect(zebrunnerSeal.encryptedFor(encrypted)).to.equal('node-1')
      expect(zebrunnerSeal.decrypt(NODE_1, 'channel', encrypted)!.equals(data)).to.equal(true)
      expect(zebrunnerSeal.decrypt(NODE_2, 'channel', encrypted)).to.equal(null)
      expect(zebrunnerSeal.decrypt(NODE_1, 'other', encrypted)).to.equal(null)
      // for node-2, with the key of node-1: node-2 cannot read it either
      var relabelled = zebrunnerSeal.encrypt('node-2', NODE_1.encKey, 'channel', data)
      expect(zebrunnerSeal.decrypt(NODE_2, 'channel', relabelled)).to.equal(null)
      var tampered = Buffer.from(encrypted)
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1
      expect(zebrunnerSeal.decrypt(NODE_1, 'channel', tampered)).to.equal(null)
    })

    it('should never take a wire envelope for an encrypted message', function() {
      expect(zebrunnerSeal.isEncrypted(envelope())).to.equal(false)
      expect(zebrunnerSeal.isEncrypted(wireutil.envelope(new wire.ProbeMessage()))).to.equal(false)
    })
  })

  describe('sockets', function() {
    it('should seal what a socket pushes', function() {
      var sent: unknown[][] = []
      var sock = {
        send: function(message: unknown[]) {
          sent.push(message)
        }
      , emit: function() {
          return true
        }
      }
      zebrunnerSeal.wrap('push', sock, NODE_1)
      var data = envelope()
      sock.send(['channel', data])
      expect(sent[0]).to.have.length(3)
      var seal = zebrunnerSeal.parseSeal(sent[0]![2] as Buffer)!
      expect(zebrunnerSeal.verifySeal(NODE_1.macKey, seal, ['channel', data])).to.equal(true)
      // without a signer nothing changes
      var plain = {send: sock.send, emit: sock.emit}
      expect(zebrunnerSeal.wrap('push', plain, null)).to.equal(plain)
    })

    // the PUB socket of the triproxy sends to a subscriber what it subscribed to: a node that
    // subscribes to every channel gets the messages of the devices of the other nodes, it cannot
    // read them
    it('should not let a node read what a subscription to every channel gets', async function() {
      var port = await freePort()
      var endpoint = `tcp://127.0.0.1:${port}`
      var pub = zmq.socket('pub')
      pub.bindSync(endpoint)
      var subs = [NODE_1, NODE_2].map(function(signer) {
        var sub = zebrunnerSeal.wrap('sub', zmq.socket('sub'), signer)
        var received: string[] = []
        sub.on('message', function(channel: Buffer, data: Buffer) {
          var message = wire.Envelope.decode(data)
          received.push(`${String(channel)}:${message.type}`)
        })
        sub.connect(endpoint)
        sub.subscribe('')
        return {sub: sub, received: received}
      })
      await delay(300)
      try {
        var data = envelope()
        pub.send(['device-of-node-1', zebrunnerSeal.encrypt('node-1', NODE_1.encKey
        , 'device-of-node-1', data)])
        pub.send(['device-of-node-2', zebrunnerSeal.encrypt('node-2', NODE_2.encKey
        , 'device-of-node-2', data)])
        // an earlier processor: as it is
        pub.send([wireutil.global, data])
        await delay(300)
        var type = wire.MessageType.TypeMessage
        expect(subs[0]!.received).to.eql([`device-of-node-1:${type}`, `*ALL:${type}`])
        expect(subs[1]!.received).to.eql([`device-of-node-2:${type}`, `*ALL:${type}`])
      }
      finally {
        pub.close()
        subs.forEach(function(sub) {
          sub.sub.close()
        })
      }
    })
  })
})
