// Fork (Zebrunner): the identifiers, secrets and proofs of the enrolled nodes
// (lib/util/zebrunner-nodes.ts) and the node binding of the processor
// (lib/units/processor/zebrunner-nodes.ts)
import {expect} from 'chai'

import zebrunnerNodes from '../../../lib/util/zebrunner-nodes.js'
import processorNodes, {
  type Registration
, type Sender
} from '../../../lib/units/processor/zebrunner-nodes.js'
import {type NodeDocument, wireguardPeers} from '../../../lib/db/zebrunner-nodes.js'

var TOKEN = zebrunnerNodes.generateNodeToken('node-1')

function node(fields: Partial<NodeDocument> = {}): NodeDocument {
  return Object.assign({
    label: 'node-1'
  , address: '10.0.0.5'
  , publicKey: 'a'.repeat(64)
  , tokenHash: zebrunnerNodes.sha256(TOKEN)
  , status: 'active'
  , createdAt: new Date()
  , revokedAt: null
  , lastSeenAt: null
  , generation: 2
  }, fields) as NodeDocument
}

function registration(fields: Partial<Registration> = {}, token = TOKEN): Registration {
  var base = {
    serial: 'serial1'
  , screenPort: 7404
  , connectPort: 7405
  , providerHost: '10.0.0.5'
  }
  var binding = zebrunnerNodes.deviceBinding(token, base)
  return Object.assign({}, base, {node: binding.node, nodeProof: binding.nodeProof}, fields)
}

describe('zebrunner: nodes', function() {
  describe('labels, tokens and invites', function() {
    it('should accept the labels of the contract only', function() {
      ['a', 'node-1', '0', 'a'.repeat(40), 'mac-mini-2'].forEach(function(label) {
        expect(zebrunnerNodes.isLabel(label), label).to.equal(true)
      })
      var invalid = ['', '-a', 'A', 'node_1', 'node.1', 'a'.repeat(41), ' a', 'a ', 5, null]
      invalid.forEach(function(label) {
        expect(zebrunnerNodes.isLabel(label), String(label)).to.equal(false)
      })
    })

    it('should not take the labels of the static paths of /nodes', function() {
      ['enroll', 'invites', 'relay', 'verify'].forEach(function(label) {
        expect(zebrunnerNodes.isLabel(label), label).to.equal(false)
      })
    })

    it('should make node tokens and invites of 32 random bytes', function() {
      expect(TOKEN).to.match(/^mcn1\.node-1\.[A-Za-z0-9_-]{43}$/)
      expect(zebrunnerNodes.generateNodeToken('node-1')).to.not.equal(TOKEN)
      var invite = zebrunnerNodes.generateInvite()
      expect(invite).to.match(/^mci1\.[A-Za-z0-9_-]{43}$/)
      expect(zebrunnerNodes.isInvite(invite)).to.equal(true)
      expect(zebrunnerNodes.isInvite(invite + 'x')).to.equal(false)
      expect(zebrunnerNodes.isInvite(TOKEN)).to.equal(false)
    })

    it('should read the label of a node token only', function() {
      expect(zebrunnerNodes.tokenLabel(TOKEN)).to.equal('node-1')
      ;[
        'mcn1.node-1.short'
      , TOKEN + 'x'
      , TOKEN.replace('mcn1', 'mcn2')
      , TOKEN.replace('node-1', 'Node-1')
      , 'legacy-shared-token'
      , null
      ].forEach(function(token) {
        expect(zebrunnerNodes.tokenLabel(token), String(token)).to.equal(null)
      })
    })

    it('should compare secrets through their hashes', function() {
      expect(zebrunnerNodes.sha256('a')).to.match(/^[0-9a-f]{64}$/)
      expect(zebrunnerNodes.sameSecret('secret', 'secret')).to.equal(true)
      expect(zebrunnerNodes.sameSecret('secret', 'secreT')).to.equal(false)
      expect(zebrunnerNodes.sameSecret('secret', 'secret-longer')).to.equal(false)
      expect(zebrunnerNodes.sameSecret('', '')).to.equal(false)
      expect(zebrunnerNodes.sameSecret('', 'secret')).to.equal(false)
      expect(zebrunnerNodes.sameSecret(['secret'], 'secret')).to.equal(false)
      expect(zebrunnerNodes.sameHash('a'.repeat(64), 'a'.repeat(64))).to.equal(true)
      expect(zebrunnerNodes.sameHash('a'.repeat(64), 'b'.repeat(64))).to.equal(false)
      expect(zebrunnerNodes.sameHash('a', 'a')).to.equal(false)
    })
  })

  describe('addresses', function() {
    it('should accept IPv4 addresses and host names, in lower case', function() {
      expect(zebrunnerNodes.normalizeAddress('10.0.0.5')).to.equal('10.0.0.5')
      expect(zebrunnerNodes.normalizeAddress('192.168.1.255')).to.equal('192.168.1.255')
      expect(zebrunnerNodes.normalizeAddress('Mac-Mini-1.LAN')).to.equal('mac-mini-1.lan')
      expect(zebrunnerNodes.normalizeAddress('host-2')).to.equal('host-2')
      expect(zebrunnerNodes.normalizeAddress('8.8.8.8')).to.equal('8.8.8.8')
    })

    it('should refuse a scheme, a port, a path, IPv6 and the like', function() {
      [
        'http://10.0.0.5', '10.0.0.5:7400', '10.0.0.5/24', 'host/path', '::1', 'fe80::1', '[::1]'
      , '10.0.0.256', '10.0.0', '1.2.3.4.5', '010.0.0.5', 'host_name', '-host', 'host-', 'a..b'
      , 'host.', ' host', 'host ', '', 'a'.repeat(254), 'a'.repeat(64) + '.lan', 'user@host'
      , '1.2.3', null, 5
      ].forEach(function(value) {
        expect(zebrunnerNodes.normalizeAddress(value), String(value)).to.equal(null)
      })
    })

    it('should refuse loopback, link-local, metadata, 0.0.0.0, multicast, broadcast', function() {
      [
        '127.0.0.1', '127.1.2.3', '0.0.0.0', '0.1.2.3', '169.254.169.254', '169.254.0.1'
      , '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', 'localhost', 'LOCALHOST'
      , 'a.localhost'
      , 'metadata', 'metadata.google.internal', 'instance-data.ec2.internal'
      ].forEach(function(value) {
        expect(zebrunnerNodes.normalizeAddress(value), value).to.equal(null)
      })
      expect(zebrunnerNodes.normalizeAddress('169.253.0.1')).to.equal('169.253.0.1')
    })

    it('should accept loopback for stf node-add only', function() {
      var loopback = {loopback: true}
      expect(zebrunnerNodes.normalizeAddress('127.0.0.1', loopback)).to.equal('127.0.0.1')
      expect(zebrunnerNodes.normalizeAddress('LocalHost', loopback)).to.equal('localhost')
      expect(zebrunnerNodes.normalizeAddress('0.0.0.0', loopback)).to.equal(null)
      expect(zebrunnerNodes.normalizeAddress('169.254.169.254', loopback)).to.equal(null)
      expect(zebrunnerNodes.normalizeAddress('metadata', loopback)).to.equal(null)
      expect(zebrunnerNodes.normalizeAddress('223.255.255.255')).to.equal('223.255.255.255')
    })
  })

  describe('WireGuard tunnel', function() {
    var KEY = Buffer.alloc(32, 7).toString('base64')
    var OPTIONS = {
      endpoint: 'MCloud.example.com:51820'
    , publicKey: KEY
    , serverAddress: '10.234.0.1'
    , network: '10.234.0.0/24'
    }

    it('should take the WireGuard keys of `wg pubkey` only', function() {
      expect(zebrunnerNodes.isWgPublicKey(KEY)).to.equal(true)
      expect(zebrunnerNodes.isWgPublicKey('xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg='))
        .to.equal(true)
      ;[
        '', KEY.slice(0, -1), KEY + '=', KEY.slice(1), Buffer.alloc(31).toString('base64')
      , Buffer.alloc(33).toString('base64'), Buffer.alloc(32).toString('base64url')
      , 'xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dh=', 'a'.repeat(64), null, 5
      ].forEach(function(value) {
        expect(zebrunnerNodes.isWgPublicKey(value), String(value)).to.equal(false)
      })
    })

    it('should read IPv4 networks without host bits', function() {
      expect(zebrunnerNodes.parseCidr('10.234.0.0/24'))
        .to.eql({network: 0x0aea0000, prefix: 24, cidr: '10.234.0.0/24'})
      expect(zebrunnerNodes.parseCidr('0.0.0.0/0')).to.include({network: 0, prefix: 0})
      expect(zebrunnerNodes.parseCidr('255.255.255.255/32')).to.include({network: 0xffffffff})
      ;[
        '10.234.0.1/24', '10.234.0.0', '10.234.0.0/33', '10.234.0.0/024', '10.234.0/24'
      , '010.234.0.0/24', '10.234.0.256/24', ' 10.234.0.0/24', 'fd00::/64', '', null
      ].forEach(function(value) {
        expect(zebrunnerNodes.parseCidr(value), String(value)).to.equal(null)
      })
    })

    it('should tell the addresses in a network and its hosts', function() {
      expect(zebrunnerNodes.inCidr('10.234.0.7', '10.234.0.0/24')).to.equal(true)
      expect(zebrunnerNodes.inCidr('10.234.0.0', '10.234.0.0/24')).to.equal(true)
      expect(zebrunnerNodes.inCidr('10.234.1.7', '10.234.0.0/24')).to.equal(false)
      expect(zebrunnerNodes.inCidr('10.233.0.7', '10.233.0.0/16')).to.equal(true)
      expect(zebrunnerNodes.inCidr('200.1.2.3', '128.0.0.0/1')).to.equal(true)
      expect(zebrunnerNodes.inCidr('127.1.2.3', '128.0.0.0/1')).to.equal(false)
      expect(zebrunnerNodes.inCidr('node.lan', '10.234.0.0/24')).to.equal(false)
      expect(zebrunnerNodes.inCidr('10.234.0.7', 'bad')).to.equal(false)
      expect(zebrunnerNodes.isHostOf('10.234.0.1', '10.234.0.0/24')).to.equal(true)
      expect(zebrunnerNodes.isHostOf('10.234.0.254', '10.234.0.0/24')).to.equal(true)
      expect(zebrunnerNodes.isHostOf('10.234.0.0', '10.234.0.0/24')).to.equal(false)
      expect(zebrunnerNodes.isHostOf('10.234.0.255', '10.234.0.0/24')).to.equal(false)
      expect(zebrunnerNodes.isHostOf('10.234.0.1', '10.234.0.0/31')).to.equal(true)
    })

    it('should be off without any of the options', function() {
      expect(zebrunnerNodes.wireguardSettings(null)).to.eql({settings: null, error: null})
      expect(zebrunnerNodes.wireguardSettings({})).to.eql({settings: null, error: null})
      expect(zebrunnerNodes.wireguardSettings({endpoint: '', publicKey: null}))
        .to.eql({settings: null, error: null})
    })

    it('should take all the options of the tunnel', function() {
      expect(zebrunnerNodes.wireguardSettings(OPTIONS)).to.eql({
        settings: {
          endpoint: 'mcloud.example.com:51820'
        , publicKey: KEY
        , serverAddress: '10.234.0.1'
        , network: '10.234.0.0/24'
        }
      , error: null
      })
      ;['203.0.113.7:51820', '[2001:db8::1]:51820', 'localhost:1'].forEach(function(endpoint) {
        var options = Object.assign({}, OPTIONS, {endpoint: endpoint})
        expect(zebrunnerNodes.wireguardSettings(options).error, endpoint).to.equal(null)
      })
    })

    it('should refuse a part of the options, naming the missing ones', function() {
      var result = zebrunnerNodes.wireguardSettings({endpoint: OPTIONS.endpoint, publicKey: KEY})
      expect(result.settings).to.equal(null)
      expect(result.error).to.include('missing: --nodes-wg-server-address, --nodes-wg-network')
    })

    var invalid: Array<[string, object, string]> = [
      ['an endpoint without a port', {endpoint: 'mcloud.example.com'}, '--nodes-wg-endpoint']
    , ['an endpoint with port 0', {endpoint: 'mcloud.example.com:0'}, '--nodes-wg-endpoint']
    , ['an endpoint URL', {endpoint: 'udp://mcloud.example.com:51820'}, '--nodes-wg-endpoint']
    , ['a key in hex', {publicKey: 'a'.repeat(64)}, '--nodes-wg-public-key']
    , ['a network with host bits', {network: '10.234.0.1/24'}, '--nodes-wg-network']
    , ['a network of one address', {network: '10.234.0.1/32'}, '--nodes-wg-network']
    , ['a network too large', {network: '10.0.0.0/7'}, '--nodes-wg-network']
    , ['a head outside the network', {serverAddress: '10.234.1.1'}, '--nodes-wg-server-address']
    , ['a head at the network address', {serverAddress: '10.234.0.0'}, '--nodes-wg-server-address']
    , ['a head that is a host name', {serverAddress: 'head.lan'}, '--nodes-wg-server-address']
    ]

    invalid.forEach(function([what, fields, option]) {
      it(`should refuse ${what}`, function() {
        var result = zebrunnerNodes.wireguardSettings(Object.assign({}, OPTIONS, fields))
        expect(result.settings).to.equal(null)
        expect(result.error).to.include(option)
        Object.values(fields).forEach(function(value) {
          expect(result.error).to.not.include(value)
        })
      })
    })

    it('should give the nodes the hosts of the network but the head', function() {
      var settings = zebrunnerNodes.wireguardSettings(OPTIONS).settings!
      expect(zebrunnerNodes.isWgNodeAddress('10.234.0.2', settings)).to.equal(true)
      ;['10.234.0.1', '10.234.0.0', '10.234.0.255', '10.0.0.5', 'node.lan', null]
        .forEach(function(address) {
          expect(zebrunnerNodes.isWgNodeAddress(address, settings), String(address))
            .to.equal(false)
        })
    })

    it('should give the head the active nodes with a WireGuard key as its peers', function() {
      expect(wireguardPeers([
        node({label: 'a', address: '10.234.0.2', wgPublicKey: KEY})
      , node({label: 'b', address: '10.234.0.3', wgPublicKey: KEY, status: 'revoked'})
      , node({label: 'c', address: '10.234.0.4'})
      , node({label: 'd', address: '10.234.0.5', wgPublicKey: null})
      ])).to.eql([{label: 'a', publicKey: KEY, address: '10.234.0.2'}])
    })
  })

  describe('node proof', function() {
    var fields = {serial: 'serial1', providerHost: '10.0.0.5', screenPort: 7404, connectPort: 7405}

    it('should be the HMAC-SHA256 of the fields keyed with the token hash', async function() {
      var crypto = await import('node:crypto')
      var key = crypto.createHash('sha256').update(TOKEN).digest()
      var expected = crypto.createHmac('sha256', key)
        .update('v1|serial1|10.0.0.5|7404|7405')
        .digest('hex')
      expect(zebrunnerNodes.proofMessage(fields)).to.equal('v1|serial1|10.0.0.5|7404|7405')
      expect(zebrunnerNodes.nodeProof(TOKEN, fields)).to.equal(expected)
    })

    it('should be verified with the token hash of the server', function() {
      var hash = zebrunnerNodes.sha256(TOKEN)
      var proof = zebrunnerNodes.nodeProof(TOKEN, fields)
      expect(zebrunnerNodes.verifyNodeProof(hash, proof, fields)).to.equal(true)
      expect(zebrunnerNodes.verifyNodeProof(hash, proof.toUpperCase(), fields)).to.equal(false)
      function changed(fields2: object) {
        return Object.assign({}, fields, fields2)
      }
      var verify = zebrunnerNodes.verifyNodeProof
      expect(verify(hash, proof, changed({screenPort: 7408}))).to.equal(false)
      expect(verify(hash, proof, changed({serial: 'other'}))).to.equal(false)
      expect(zebrunnerNodes.verifyNodeProof(hash, proof, Object.assign({}, fields, {
        providerHost: '10.0.0.6'
      }))).to.equal(false)
      var other = zebrunnerNodes.sha256(zebrunnerNodes.generateNodeToken('node-1'))
      expect(zebrunnerNodes.verifyNodeProof(other, proof, fields)).to.equal(false)
      expect(zebrunnerNodes.verifyNodeProof(hash, null, fields)).to.equal(false)
      expect(zebrunnerNodes.verifyNodeProof(hash, 'x', fields)).to.equal(false)
    })

    it('should be sent by a device unit with a node token and its host only', function() {
      expect(zebrunnerNodes.deviceBinding(TOKEN, fields)).to.eql({
        node: 'node-1'
      , nodeProof: zebrunnerNodes.nodeProof(TOKEN, fields)
      , providerHost: '10.0.0.5'
      })
      var none = zebrunnerNodes.deviceBinding(null, fields)
      expect([none.node, none.nodeProof, none.providerHost]).to.eql([null, null, '10.0.0.5'])
      expect(none.warning).to.match(/STF_NODE_TOKEN is not set/)
      var other = zebrunnerNodes.deviceBinding('shared-secret', fields)
      expect([other.node, other.nodeProof]).to.eql([null, null])
      expect(other.warning).to.match(/not a node token/)
      expect(other.warning).to.not.include('shared-secret')
      var hostless = zebrunnerNodes.deviceBinding(TOKEN, Object.assign({}, fields, {
        providerHost: ''
      }))
      expect([hostless.node, hostless.nodeProof]).to.eql([null, null])
    })
  })

  describe('screen URIs', function() {
    it('should read the host, serial and port of /d/<host>/<serial>/<port>/', function() {
      expect(zebrunnerNodes.parseScreenUri('/d/10.0.0.5/emulator-5554/7404/'))
        .to.eql({host: '10.0.0.5', serial: 'emulator-5554', port: 7404})
      expect(zebrunnerNodes.parseScreenUri('/d/Node-1.LAN/192.168.1.5%3A5555/7404/?x=1'))
        .to.eql({host: 'node-1.lan', serial: '192.168.1.5:5555', port: 7404})
    })

    it('should refuse anything else', function() {
      [
        '/d/host/serial/7404', '/d/host/serial/port/', '/d/host/serial/7404/more', '/x/host/s/1/'
      , '/d//serial/7404/', '/d/host/serial/0/', '/d/host/serial/70000/', '/d/h%2Fx/s/1/'
      , '/d/%E0%A4%A/s/1/', '', null, ['/d/host/serial/7404/']
      ].forEach(function(uri) {
        expect(zebrunnerNodes.parseScreenUri(uri), String(uri)).to.equal(null)
      })
    })
  })

  describe('processor binding', function() {
    it('should bind a device proved by the active node at its address', function() {
      expect(processorNodes.decide(registration(), node())).to.eql({
        result: 'bound', binding: {node: 'node-1', nodeGeneration: 2, nodeSealed: false}
      })
      expect(processorNodes.decide(registration({providerHost: 'NODE-1.lan'}), node({
        address: 'node-1.lan'
      })).result).to.equal('rejected')
    })

    var refusals: Array<[string, Registration, NodeDocument | null, RegExp]> = [
      ['no proof', registration({node: null, nodeProof: null}), null, /^no node proof/]
    , ['an unknown node', registration(), null, /^unknown node$/]
    , ['a revoked node', registration(), node({status: 'revoked'}), /^revoked node$/]
    , ['another host', registration({providerHost: '10.0.0.6'}), node()
      , /^the host of the provider/]
    , ['another token', registration({}, zebrunnerNodes.generateNodeToken('node-1')), node()
      , /^invalid node proof/]
    , ['other ports', registration({screenPort: 7408}), node(), /^invalid node proof/]
    , ['another label', registration({node: 'node-2'}), node(), /^unknown node$/]
    ]

    refusals.forEach(function([what, reg, labelNode, reason]) {
      it(`should reject ${what}, from any host`, function() {
        var decision = processorNodes.decide(reg, labelNode)
        expect(decision.result).to.equal('rejected')
        expect((decision as {reason: string}).reason).to.match(reason)
      })
    })

    describe('a device of another node', function() {
      var now = Date.now()
      var other = node({label: 'node-2', address: '10.0.0.6'})
      function device(fields: Record<string, unknown> = {}) {
        return Object.assign({
          node: 'node-2'
        , nodeGeneration: 2
        , present: true
        , presenceChangedAt: new Date(now - 3600000)
        }, fields)
      }

      it('should stay with the active node that has it', function() {
        expect(processorNodes.heldElsewhere(registration(), device(), other, now))
          .to.equal('the device is bound to the active node "node-2"')
        // absent a moment ago: a forged absence, or the real node sends its heartbeat again soon
        expect(processorNodes.heldElsewhere(registration(), device({
          present: false, presenceChangedAt: new Date(now - 5000)
        }), other, now)).to.match(/^the device is bound/)
        // no proof at all: refused, the binding of the device is kept all the same
        expect(processorNodes.heldElsewhere(registration({node: null, nodeProof: null}), device()
          , other, now)).to.match(/^the device is bound/)
      })

      it('should move to another node once absent a while, or once its node is gone', function() {
        expect(processorNodes.heldElsewhere(registration(), device({
          present: false, presenceChangedAt: new Date(now - processorNodes.REBIND_AFTER)
        }), other, now)).to.equal(null)
        expect(processorNodes.heldElsewhere(registration(), device(), node({
          label: 'node-2', status: 'revoked'
        }), now)).to.equal(null)
        expect(processorNodes.heldElsewhere(registration(), device(), null, now)).to.equal(null)
        // enrolled again since: the binding is of an old generation
        var old = device({nodeGeneration: 1})
        expect(processorNodes.heldElsewhere(registration(), old, other, now)).to.equal(null)
        // its own node, or no binding
        expect(processorNodes.heldElsewhere(registration(), device({node: 'node-1'}), node(), now))
          .to.equal(null)
        expect(processorNodes.heldElsewhere(registration(), device({node: null}), other, now))
          .to.equal(null)
        expect(processorNodes.heldElsewhere(registration(), null, other, now)).to.equal(null)
      })
    })

    it('should keep the node a registration claims, a label only', function() {
      expect(processorNodes.claimOf({node: 'node-1'})).to.equal('node-1')
      expect(processorNodes.claimOf({node: 'Not A Label'})).to.equal(null)
      expect(processorNodes.claimOf({node: null})).to.equal(null)
      expect(processorNodes.claimOf({})).to.equal(null)
    })

    describe('binder', function() {
      var warnings: string[]
       , nodes: Record<string, NodeDocument>
       , devices: Record<string, {
           node?: string | null
           nodeGeneration?: number | null
           present?: boolean
           presenceChangedAt?: Date
         }>
       , broken: boolean
      var db = {
        loadNode: function(label: string) {
          if (broken) {
            return Promise.reject(new Error('database down'))
          }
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

      beforeEach(function() {
        warnings = []
        broken = false
        nodes = {'node-1': node()}
        devices = {}
      })

      it('should make ready only a device bound to an active node', async function() {
        var binder = processorNodes.createNodeBinder(db, log, {bindingWait: 50, bindingPoll: 10})
        var ready: string[] = []
        var handler = binder.whenAccepted(function(channel, message: {serial: string}) {
          ready.push(message.serial)
        })

        // the ready message comes while the check of the registration runs
        var forged = binder.bind(registration({serial: 'forged', nodeProof: 'f'.repeat(64)}))
        handler('channel', {serial: 'forged'}, Buffer.alloc(0))
        var good = binder.bind(registration())
        handler('channel', {serial: 'serial1'}, Buffer.alloc(0))
        // a device without a registration of its node
        handler('channel', {serial: 'unknown'}, Buffer.alloc(0))
        expect((await forged).result).to.equal('rejected')
        expect((await good).result).to.equal('bound')
        await new Promise(function(resolve) {
          setTimeout(resolve, 10)
        })
        expect(ready.sort()).to.eql(['serial1'])
        expect(warnings[0])
          .to.match(/^Rejected the registration of device "%s".* forged 10\.0\.0\.5 node-1 /)
        expect(warnings.join('\n')).to.not.include(TOKEN)

        // a later valid registration of the device makes it ready
        var proved = Object.assign(registration(), {serial: 'forged'})
        proved.nodeProof = zebrunnerNodes.nodeProof(TOKEN, {
          serial: 'forged', providerHost: '10.0.0.5', screenPort: 7404, connectPort: 7405
        })
        expect((await binder.bind(proved)).result).to.equal('bound')
        expect(await binder.accepted('forged')).to.equal(true)
      })

      it('should check in the database a device it did not register', async function() {
        var binder = processorNodes.createNodeBinder(db, log, {bindingWait: 50, bindingPoll: 10})
        devices = {
          bound: {node: 'node-1', nodeGeneration: 2}
        , rotated: {node: 'node-1', nodeGeneration: 1}
        , unbound: {node: null}
        }
        expect(await binder.accepted('bound')).to.equal(true)
        expect(await binder.accepted('rotated')).to.equal(false)
        expect(await binder.accepted('unbound')).to.equal(false)
        expect(await binder.accepted('missing')).to.equal(false)
        nodes = {'node-1': node({status: 'revoked'})}
        expect(await binder.accepted('bound')).to.equal(false)
      })

      // stf local runs two processors: the registration and the ready message of a device can go to
      // different ones
      it('should wait for the binding another processor writes', async function() {
        var binder = processorNodes.createNodeBinder(db, log, {bindingWait: 1000, bindingPoll: 10})
        setTimeout(function() {
          devices.late = {node: 'node-1', nodeGeneration: 2}
        }, 100)
        var started = Date.now()
        expect(await binder.accepted('late')).to.equal(true)
        expect(Date.now() - started).to.be.within(80, 900)
      })

      it('should leave a device of another active node to that node', async function() {
        var binder = processorNodes.createNodeBinder(db, log, {bindingWait: 50, bindingPoll: 10})
        nodes['node-2'] = node({label: 'node-2', address: '10.0.0.6'})
        devices = {serial1: {node: 'node-2', nodeGeneration: 2, present: true}}
        // a valid proof of node-1, and a forged one: neither takes nor clears the device of node-2
        expect(await binder.bind(registration())).to.eql({
          result: 'kept', reason: 'the device is bound to the active node "node-2"'
        })
        expect((await binder.bind(registration({nodeProof: 'f'.repeat(64)}))).result)
          .to.equal('kept')
        expect(warnings[0]).to.match(/^Rejected the registration of device .* bound to the active/)
        // its own node still has it
        expect(await binder.accepted('serial1')).to.equal(true)

        // unplugged there long enough: node-1 takes it
        devices.serial1 = {
          node: 'node-2'
        , nodeGeneration: 2
        , present: false
        , presenceChangedAt: new Date(Date.now() - processorNodes.REBIND_AFTER - 1000)
        }
        expect((await binder.bind(registration())).result).to.equal('bound')
      })

      // lib/units/processor/zebrunner-senders.ts: the sender of the message being handled
      it('should bind sealed a registration sealed by its own node', async function() {
        var sender: Sender | null = {kind: 'node', label: 'node-1'}
        var binder = processorNodes.createNodeBinder(db, log, {
          bindingWait: 50, bindingPoll: 10, sender: () => sender
        })
        expect(await binder.bind(registration())).to.eql({
          result: 'bound', binding: {node: 'node-1', nodeGeneration: 2, nodeSealed: true}
        })
        // a unit without a seal (a node of an earlier image)
        sender = {kind: 'unsealed'}
        expect(await binder.bind(registration())).to.eql({
          result: 'bound', binding: {node: 'node-1', nodeGeneration: 2, nodeSealed: false}
        })
        // sealed by another node: the proof of node-1 binds it, not sealed
        sender = {kind: 'node', label: 'node-2'}
        expect(await binder.bind(registration())).to.eql({
          result: 'bound', binding: {node: 'node-1', nodeGeneration: 2, nodeSealed: false}
        })
      })

      it('should make ready a device for a message of its own node only', async function() {
        var sender: Sender | null = null
        var binder = processorNodes.createNodeBinder(db, log, {
          bindingWait: 50, bindingPoll: 10, sender: () => sender
        })
        var ready: string[] = []
        var handler = binder.whenAccepted(function(channel, message: {serial: string}) {
          ready.push(message.serial)
        })
        function send(from: Sender | null, serial: string) {
          sender = from
          handler('channel', {serial: serial}, Buffer.alloc(0))
          sender = null
        }

        devices = {
          sealed: {node: 'node-1', nodeGeneration: 2, nodeSealed: true}
        , legacy: {node: 'node-1', nodeGeneration: 2, nodeSealed: false}
        } as typeof devices
        send({kind: 'node', label: 'node-2'}, 'sealed')
        send({kind: 'unsealed'}, 'sealed')
        send({kind: 'node', label: 'node-2'}, 'legacy')
        send({kind: 'node', label: 'node-1'}, 'sealed')
        send({kind: 'unsealed'}, 'legacy')
        send({kind: 'server'}, 'sealed')
        await new Promise(function(resolve) {
          setTimeout(resolve, 20)
        })
        expect(ready.sort()).to.eql(['legacy', 'sealed', 'sealed'])
        expect(warnings.filter(function(warning) {
          return /the message is not of its node/.test(warning)
        })).to.have.length(3)
        expect(processorNodes.sentByBoundNode(null, {node: 'node-1', nodeSealed: true}))
          .to.equal(true)
      })

      it('should reject a registration when the database fails', async function() {
        var binder = processorNodes.createNodeBinder(db, log, {bindingWait: 50, bindingPoll: 10})
        broken = true
        var decision = await binder.bind(registration())
        expect(decision.result).to.equal('rejected')
        expect(await binder.accepted('serial1')).to.equal(false)
      })
    })
  })

  describe('screen tickets', function() {
    var NOW = Date.UTC(2026, 0, 1)
    var HASH = zebrunnerNodes.sha256(TOKEN)
    var TTL = zebrunnerNodes.SCREEN_TICKET_TTL_SECONDS * 1000
    var SKEW = zebrunnerNodes.SCREEN_TICKET_SKEW_SECONDS * 1000
    var OWNER = {email: 'alice@example.com', admin: false}
    var ADMIN = {email: 'admin@example.com', admin: true}

    function ticketAt(now: number, port = 7404, user = OWNER): string {
      return zebrunnerNodes.screenTicket(HASH, 'serial1', port, user, now, false)!
    }

    function verify(ticket: string, now = NOW, serial = 'serial1', port = 7404, token = TOKEN) {
      return zebrunnerNodes.verifyScreenTicket(token, ticket, serial, port, now)
    }

    function client(ticket: string | null, address = '10.0.0.9') {
      var headers: Record<string, string> = {}
      if (ticket !== null) {
        headers[zebrunnerNodes.SCREEN_TICKET_HEADER] = ticket
      }
      return {headers: headers, socket: {remoteAddress: address}}
    }

    function refusal(
      req: ReturnType<typeof client>
    , owner: string | null = OWNER.email
    , token: string | null = TOKEN
    , now = Date.now()
    ) {
      return zebrunnerNodes.screenClientRefusal(req, token, 'serial1', 7404, owner, now, false)
    }

    function allowed(req: ReturnType<typeof client>, token: string | null = TOKEN) {
      return refusal(req, OWNER.email, token) === null
    }

    it('should take the ticket of STF for the screen of the device only', function() {
      var ticket = ticketAt(NOW)
      expect(ticket).to.match(/^v2\.[0-9]+\.[0-9a-f]{32}\.o[0-9a-f]{64}\.[0-9a-f]{64}$/)
      expect(verify(ticket)).to.equal(true)
      expect(verify(ticket, NOW, 'serial2')).to.equal(false)
      expect(verify(ticket, NOW, 'serial1', 7405)).to.equal(false)
      var other = zebrunnerNodes.generateNodeToken('node-1')
      expect(verify(ticket, NOW, 'serial1', 7404, other)).to.equal(false)
    })

    it('should live 30 s and refuse an expired, a far future or a forged ticket', function() {
      expect(TTL).to.equal(30000)
      var ticket = ticketAt(NOW)
      expect(verify(ticket, NOW + TTL)).to.equal(true)
      expect(verify(ticket, NOW + TTL + 1000)).to.equal(false)
      // the clock of the node may be behind the one of the head by SKEW
      expect(verify(ticketAt(NOW + SKEW))).to.equal(true)
      expect(verify(ticketAt(NOW + SKEW + 1000))).to.equal(false)
      var parts = ticket.split('.')
      expect(verify([parts[0], String(Number(parts[1]) + 10)].concat(parts.slice(2)).join('.')))
        .to.equal(false)
      // another user, the admin flag or another nonce: the MAC does not match
      var subject = parts[3]!
      expect(verify(parts.slice(0, 3).concat(['a' + subject.slice(1), parts[4]!]).join('.')))
        .to.equal(false)
      expect(verify(parts.slice(0, 3).concat(['o' + 'b'.repeat(64), parts[4]!]).join('.')))
        .to.equal(false)
      expect(verify([parts[0], parts[1], 'c'.repeat(32)].concat(parts.slice(3)).join('.')))
        .to.equal(false)
      var forged = ['', 'v2', 'v2.1.' + 'g'.repeat(64), ticket + '0', ticket.toUpperCase()]
      forged.forEach(function(bad) {
        expect(verify(bad), bad).to.equal(false)
      })
    })

    it('should make a new ticket every time', function() {
      expect(ticketAt(NOW)).not.to.equal(ticketAt(NOW))
    })

    it('should make no ticket without the hash of a node token or a user', function() {
      expect(zebrunnerNodes.screenTicket(null, 'serial1', 7404, OWNER, NOW)).to.equal(null)
      expect(zebrunnerNodes.screenTicket('x', 'serial1', 7404, OWNER, NOW)).to.equal(null)
      expect(zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, null, NOW, false)).to.equal(null)
      expect(zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, {email: '', admin: false}, NOW
      , false)).to.equal(null)
    })

    it('should take a ticket once only', function() {
      var ticket = ticketAt(Date.now())
      expect(refusal(client(ticket))).to.equal(null)
      expect(refusal(client(ticket))).to.equal('the screen ticket was used before')
      expect(refusal(client(ticketAt(Date.now())))).to.equal(null)
    })

    it('should take the ticket of a user while the user uses the device only', function() {
      var ticket = ticketAt(Date.now())
      expect(refusal(client(ticket), 'bob@example.com'))
        .to.equal('the screen ticket is for a user who does not use the device now')
      expect(refusal(client(ticket), null))
        .to.equal('the screen ticket is for a user who does not use the device now')
      // refused, not used up
      expect(refusal(client(ticket), OWNER.email)).to.equal(null)
    })

    it('should take the ticket of an admin whoever uses the device', function() {
      expect(refusal(client(ticketAt(Date.now(), 7404, ADMIN)), 'bob@example.com')).to.equal(null)
      expect(refusal(client(ticketAt(Date.now(), 7404, ADMIN)), null)).to.equal(null)
    })

    it('should make a v1 ticket with STF_SCREEN_TICKET_V1=true only, and take it', function() {
      var v1 = zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, null, NOW, true)!
      expect(v1).to.match(/^v1\.[0-9]+\.[0-9a-f]{64}$/)
      expect(zebrunnerNodes.readScreenTicket(TOKEN, v1, 'serial1', 7404, NOW, false)).to.equal(null)
      expect(zebrunnerNodes.readScreenTicket(TOKEN, v1, 'serial1', 7404, NOW))
        .to.include({version: 1})
      expect(zebrunnerNodes.readScreenTicket(TOKEN, v1, 'serial1', 7405, NOW)).to.equal(null)
      var env = process.env[zebrunnerNodes.SCREEN_TICKET_V1]
      try {
        delete process.env[zebrunnerNodes.SCREEN_TICKET_V1]
        expect(zebrunnerNodes.v1Tickets()).to.equal(false)
        expect(zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, OWNER)).to.match(/^v2\./)
        process.env[zebrunnerNodes.SCREEN_TICKET_V1] = 'true'
        expect(zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, OWNER)).to.match(/^v1\./)
      }
      finally {
        if (typeof env === 'undefined') {
          delete process.env[zebrunnerNodes.SCREEN_TICKET_V1]
        }
        else {
          process.env[zebrunnerNodes.SCREEN_TICKET_V1] = env
        }
      }
      // the device units take a v1 ticket of an earlier head: reusable and for any user, as before
      var v1Now = zebrunnerNodes.screenTicket(HASH, 'serial1', 7404, null, Date.now(), true)!
      var legacy = client(v1Now)
      expect(refusal(legacy, null)).to.equal(null)
      expect(refusal(legacy, null)).to.equal(null)
    })

    it('should open the screen to the ticket of STF and the container itself only', function() {
      expect(allowed(client(ticketAt(Date.now())))).to.equal(true)
      expect(allowed(client(null))).to.equal(false)
      expect(allowed(client('v1.1.' + 'a'.repeat(64)))).to.equal(false)
      ;['127.0.0.1', '::ffff:127.0.0.1', '::1'].forEach(function(address) {
        expect(allowed(client(null, address)), address).to.equal(true)
      })
      expect(allowed(client(null, '::ffff:10.0.0.9'))).to.equal(false)
    })

    it('should open the screen to any host with STF_SCREEN_WITHOUT_TICKET only', function() {
      var req = client(null)
      var now = Date.now()
      expect(zebrunnerNodes.screenClientAllowed(req, null, 'serial1', 7404, null, now, true))
        .to.equal(true)
      expect(zebrunnerNodes.screenClientAllowed(req, null, 'serial1', 7404, null, now, false))
        .to.equal(false)
    })

    it('should open the screen to no other host without a node token', function() {
      var tokens = [null, '', 'legacy-shared-token']
      tokens.forEach(function(token) {
        expect(allowed(client(ticketAt(Date.now())), token), String(token)).to.equal(false)
        expect(allowed(client(null, '127.0.0.1'), token)).to.equal(true)
      })
    })

    describe('screenVerifier', function() {
      var NODE_TOKEN = process.env.STF_NODE_TOKEN
      var warned: string[]

      beforeEach(function() {
        process.env.STF_NODE_TOKEN = TOKEN
        warned = []
      })

      afterEach(function() {
        if (typeof NODE_TOKEN === 'undefined') {
          delete process.env.STF_NODE_TOKEN
        }
        else {
          process.env.STF_NODE_TOKEN = NODE_TOKEN
        }
      })

      function verifyWith(group: {get(): PromiseLike<{email: string}>}, req: object) {
        var verifyClient = zebrunnerNodes.screenVerifier('serial1', 7404, group
        , function(format: string, ...args: unknown[]) {
            warned.push([format].concat(args.map(String)).join(' '))
          })
        return new Promise<string>(function(resolve) {
          verifyClient({req: req as ReturnType<typeof client>}, function(result, code) {
            resolve(result ? 'open' : String(code))
          })
        })
      }

      it('should take a ticket for the owner of the device once', async function() {
        var group = {
          get: function() {
            return Promise.resolve({email: OWNER.email})
          }
        }
        var ticket = ticketAt(Date.now())
        expect(await verifyWith(group, client(ticket))).to.equal('open')
        expect(await verifyWith(group, client(ticket))).to.equal('401')
        expect(warned.join('\n')).to.include('the screen ticket was used before')
      })

      it('should refuse the ticket of a user when the device has no owner', async function() {
        var group = {
          get: function() {
            return Promise.reject(new Error('no group'))
          }
        }
        expect(await verifyWith(group, client(ticketAt(Date.now())))).to.equal('401')
        expect(await verifyWith(group, client(ticketAt(Date.now(), 7404, ADMIN))))
          .to.equal('open')
        expect(await verifyWith(group, client(null, '127.0.0.1'))).to.equal('open')
      })
    })

    it('should tell the screens of the users from the one of the container', function() {
      expect(zebrunnerNodes.screenClientOfUser(client(null, '10.0.0.9'))).to.equal(true)
      expect(zebrunnerNodes.screenClientOfUser(client(null, '::ffff:10.0.0.9'))).to.equal(true)
      ;['127.0.0.1', '::ffff:127.0.0.1', '::1'].forEach(function(address) {
        expect(zebrunnerNodes.screenClientOfUser(client(null, address)), address).to.equal(false)
      })
    })
  })
})
