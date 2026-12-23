// Fork (Zebrunner): the remote debug of the Android devices (ZEBRUNNER.md#remote-debug): the allowlist of the
// addresses of the user, the PROXY protocol of the adb relay of MCloud and the TLS upgrade (STLS) of adb, with
// lib/util/zebrunner-connect.ts and lib/units/device/plugins/util/zebrunner-connect-server.ts. The last part runs
// a real adb (platform-tools 30+) against the server when one is found ($PATH, $ANDROID_HOME): it is required on
// CI (CI=true), skipped elsewhere without one.
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {Duplex} from 'node:stream'
import tls from 'node:tls'

import adbkit from '@devicefarmer/adbkit'
import type {ExtendedPublicKey} from '@devicefarmer/adbkit'
import {expect} from 'chai'
import sinon from 'sinon'

import adbkeyutil from '../../../lib/util/adbkeyutil.js'
import logger from '../../../lib/util/logger.js'
import zc from '../../../lib/util/zebrunner-connect.js'
import {ConnectServer} from '../../../lib/units/device/plugins/util/zebrunner-connect-server.js'

var SERIAL = 'fake-serial'
var PROPS = '[ro.product.name]: [stfproduct]\n[ro.product.model]: [STF Model]\n' +
  '[ro.product.device]: [stfdevice]\n'

// fakeAdbServer: the adb server (port 5037) adbkit talks to, with one device: getprop, `shell:echo <x>`
function fakeAdbServer(): Promise<net.Server> {
  var server = net.createServer(function(conn) {
    var buffer = Buffer.alloc(0)
    conn.on('error', function() {
      return null
    })
    conn.on('data', function(chunk) {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 4) {
        var length = parseInt(buffer.subarray(0, 4).toString(), 16)
        if (buffer.length < 4 + length) {
          return
        }
        var request = buffer.subarray(4, 4 + length).toString()
        buffer = buffer.subarray(4 + length)
        if (request === 'host:transport:' + SERIAL) {
          conn.write('OKAY')
        }
        else if (request === 'shell:getprop') {
          conn.end('OKAY' + PROPS)
        }
        else if (/^shell:echo /.test(request)) {
          conn.end('OKAY' + request.slice('shell:echo '.length) + '\n')
        }
        else {
          var message = 'unknown request'
          conn.end('FAIL' + ('000' + message.length.toString(16)).slice(-4) + message)
        }
      }
    })
  })
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      resolve(server)
    })
  })
}

function portOf(server: net.Server) {
  return (server.address() as net.AddressInfo).port
}

// rsaKey: a key of an adb client: the RSA key pair, its self-signed certificate (openssl) and the key as adbkit
// parses it from the adb format (~/.android/adbkey.pub)
interface ClientKey {
  key: string
  cert: string
  adbKey: ExtendedPublicKey
}

function hasOpenssl() {
  try {
    childProcess.execFileSync('openssl', ['version'], {stdio: 'ignore'})
    return true
  }
  catch (err) {
    return false
  }
}

async function clientKey(dir: string, name: string): Promise<ClientKey> {
  var keyFile = path.join(dir, name + '.key')
  var certFile = path.join(dir, name + '.crt')
  childProcess.execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Adb', '-keyout', keyFile
  , '-out', certFile, '-days', '2'
  ], {stdio: 'ignore'})
  var cert = fs.readFileSync(certFile, 'utf8')
  var rsa = zc.rsaOfCertificate(new crypto.X509Certificate(cert))!
  var encoded = adbkeyutil.encodePublicKey(Object.assign(zc.forgeLike(rsa), {
    comment: name + '@test'
  }) as unknown as ExtendedPublicKey)
  var adbKey = await adbkit.Adb.util.parsePublicKey(encoded)
  return {key: fs.readFileSync(keyFile, 'utf8'), cert, adbKey}
}

interface Harness {
  server: ConnectServer
  port: number
  addresses: string[]
  knownKeys: ExtendedPublicKey[]
  refused: string[]
  authorized: ExtendedPublicKey[]
  connections: number
  close(): void
}

async function harness(
  adbPort: number
, env: NodeJS.ProcessEnv
, options: {
    auth?: (key: ExtendedPublicKey) => Promise<void>
    parsePublicKey?: (key: string) => Promise<ExtendedPublicKey>
  } = {}
): Promise<Harness> {
  var settings = zc.connectSettings(env)
  var client = adbkit.Adb.createClient({host: '127.0.0.1', port: adbPort})
  var h = {} as Harness
  h.addresses = []
  h.knownKeys = []
  h.refused = []
  h.authorized = []
  h.connections = 0
  var auth = function(key: ExtendedPublicKey) {
    h.authorized.push(key)
    return options.auth ? options.auth(key) : Promise.reject(new Error('unknown key'))
  }
  var bridge = client.createTcpUsbBridge(SERIAL, {knownPublicKeys: h.knownKeys, auth})
  h.server = new ConnectServer({
    settings
  , bridge
  , knownKeys: () => h.knownKeys
  , auth
  , parsePublicKey: options.parsePublicKey || ((key) => adbkit.Adb.util.parsePublicKey(key))
  , addresses: () => h.addresses
  , onRefused: (address) => h.refused.push(address)
  , log: logger.createLogger('test:remote-debug')
  , handshakeTimeout: 2000
  })
  h.server.on('connection', function() {
    h.connections += 1
  })
  await new Promise<void>(function(resolve, reject) {
    h.server.once('listening', resolve)
    h.server.once('error', reject)
    h.server.listen(0)
  })
  h.port = portOf((h.server as unknown as {server: net.Server}).server)
  h.close = function() {
    h.server.close()
    h.server.end()
  }
  return h
}

var CNXN = zc.adbPacket(zc.A_CNXN, 0x01000001, 256 * 1024)
function cnxn(banner = 'host::features=shell_v2,cmd,delayed_ack') {
  var data = Buffer.from(banner)
  var packet = Buffer.from(CNXN)
  packet.writeUInt32LE(data.length, 12)
  return Buffer.concat([packet, data])
}

// session <port> [first]: a raw TCP client: what it gets back until the server closes or 300 ms pass quietly
function exchange(port: number, first: Buffer, quiet = 300) {
  return new Promise<{data: Buffer, closed: boolean}>(function(resolve) {
    var data = Buffer.alloc(0)
    var conn = net.connect(port, '127.0.0.1', function() {
      conn.write(first)
    })
    var timer: NodeJS.Timeout
    function done(closed: boolean) {
      clearTimeout(timer)
      conn.destroy()
      resolve({data, closed})
    }
    function arm() {
      clearTimeout(timer)
      timer = setTimeout(function() {
        done(false)
      }, quiet)
    }
    conn.on('data', function(chunk) {
      data = Buffer.concat([data, chunk])
      arm()
    })
    conn.on('error', function() {
      return null
    })
    conn.on('close', function() {
      done(true)
    })
    arm()
  })
}

// adbOverTls <port> <key> [prefix]: an adb client in Node: CNXN, STLS and the TLS handshake (sent with the STLS in
// one write, the way the bytes may arrive), then the first adb packet of the server over TLS
function adbOverTls(port: number, key: ClientKey, prefix = Buffer.alloc(0)) {
  return new Promise<{command: number, banner: string} | {error: string}>(function(resolve) {
    var raw = net.connect(port, '127.0.0.1', function() {
      raw.write(Buffer.concat([prefix, cnxn()]))
    })
    var received = Buffer.alloc(0)
    raw.on('error', function(err) {
      resolve({error: err.message})
    })
    raw.on('close', function() {
      resolve({error: 'closed'})
    })
    raw.on('data', function onData(chunk) {
      received = Buffer.concat([received, chunk])
      var read = zc.readAdbPacket(received)
      if (read.state !== 'ok') {
        return
      }
      raw.removeListener('data', onData)
      if (read.packet.command !== zc.A_STLS) {
        resolve({error: 'no STLS'})
        return
      }
      // the STLS of the client and its ClientHello in one write: the TLS client writes through a stream
      var stls: Buffer | null = zc.adbPacket(zc.A_STLS, zc.STLS_VERSION, 0)
      var duplex = new Duplex({
        read() {
          return null
        }
      , write(data: Buffer, encoding, callback) {
          raw.write(stls ? Buffer.concat([stls, data]) : data, callback)
          stls = null
        }
      })
      raw.on('data', function(data) {
        duplex.push(data)
      })
      raw.on('end', function() {
        duplex.push(null)
      })
      var secure = tls.connect({
        socket: duplex
      , key: key.key
      , cert: key.cert
      , rejectUnauthorized: false
      , minVersion: 'TLSv1.3'
      })
      var packet = Buffer.alloc(0)
      secure.on('data', function(data: Buffer) {
        packet = Buffer.concat([packet, data])
        if (packet.length >= 24 && packet.length >= 24 + packet.readUInt32LE(12)) {
          resolve({
            command: packet.readUInt32LE(0)
          , banner: packet.subarray(24, 24 + packet.readUInt32LE(12)).toString()
          })
          secure.destroy()
        }
      })
      secure.on('error', function(err) {
        resolve({error: err.message})
      })
    })
  })
}

describe('zebrunner: remote debug, the helpers', function() {
  it('reads the settings: TLS and the allowlist on by default, the networks', function() {
    var defaults = zc.connectSettings({})
    expect(defaults.tls).to.equal(true)
    expect(defaults.allowlist).to.equal(true)
    expect(defaults.allowEntries).to.deep.equal([])
    var set = zc.connectSettings({
      STF_CONNECT_TLS: 'false'
    , STF_CONNECT_ALLOWLIST: 'no'
    , STF_CONNECT_ALLOW: '10.1.0.0/16, 192.168.1.5'
    , STF_CONNECT_PROXY_FROM: '10.234.0.1'
    })
    expect(set.tls).to.equal(false)
    expect(set.allowlist).to.equal(false)
    expect(zc.inList(set.allow, '10.1.2.3')).to.equal(true)
    expect(zc.inList(set.allow, '192.168.1.5')).to.equal(true)
    expect(zc.inList(set.allow, '192.168.1.6')).to.equal(false)
    expect(zc.inList(set.proxyFrom, '10.234.0.1')).to.equal(true)
  })

  it('stays secure for invalid settings', function() {
    var set = zc.connectSettings({
      STF_CONNECT_TLS: 'maybe'
    , STF_CONNECT_ALLOWLIST: 'off-ish'
    , STF_CONNECT_ALLOW: '10.1.0.0/16 not-a-network'
    })
    expect(set.tls).to.equal(true)
    expect(set.allowlist).to.equal(true)
    expect(zc.inList(set.allow, '10.1.2.3')).to.equal(false)
  })

  it('normalizes the addresses and checks the allowlist', function() {
    expect(zc.normalizeAddress('::ffff:203.0.113.7')).to.equal('203.0.113.7')
    expect(zc.normalizeAddress('[2001:DB8::1]')).to.equal('2001:db8::1')
    // one form for every spelling: the zeros of PROXY v2, leading zeros, the mapped IPv4 in hex
    expect(zc.normalizeAddress('2001:db8:0:0:0:0:0:1')).to.equal('2001:db8::1')
    expect(zc.normalizeAddress('2001:0db8::0001')).to.equal('2001:db8::1')
    expect(zc.normalizeAddress('0:0:0:0:0:ffff:cb00:7107')).to.equal('203.0.113.7')
    expect(zc.normalizeAddress('::FFFF:CB00:7107')).to.equal('203.0.113.7')
    expect(zc.normalizeAddress('fe80::1%eth0')).to.equal('')
    expect(zc.normalizeAddress('example.com')).to.equal('')
    expect(zc.normalizeAddress(null)).to.equal('')
    var settings = zc.connectSettings({STF_CONNECT_ALLOW: '10.0.0.0/8'})
    expect(zc.isAllowed(settings, ['203.0.113.7'], '203.0.113.7')).to.equal(true)
    expect(zc.isAllowed(settings, ['203.0.113.7'], '10.9.9.9')).to.equal(true)
    expect(zc.isAllowed(settings, ['203.0.113.7'], '198.51.100.1')).to.equal(false)
    expect(zc.isAllowed(settings, ['203.0.113.7'], '')).to.equal(false)
    var off = zc.connectSettings({STF_CONNECT_ALLOWLIST: 'false'})
    expect(zc.isAllowed(off, [], '198.51.100.1')).to.equal(true)
  })

  it('parses the PROXY protocol headers v1 and v2', function() {
    var v1 = Buffer.from('PROXY TCP4 203.0.113.7 10.0.0.2 51000 7401\r\nCNXN')
    expect(zc.parseProxyHeader(v1)).to.deep.equal({state: 'ok', address: '203.0.113.7', length: 44})
    var v6 = Buffer.from('PROXY TCP6 2001:db8::7 2001:db8::2 51000 7401\r\n')
    expect(zc.parseProxyHeader(v6)).to.include({state: 'ok', address: '2001:db8::7'})
    expect(zc.parseProxyHeader(Buffer.from('PROXY TCP4 203.0.113.7')).state).to.equal('incomplete')
    expect(zc.parseProxyHeader(Buffer.from('PRO')).state).to.equal('incomplete')
    expect(zc.parseProxyHeader(Buffer.from('PROXY UNKNOWN\r\n')).state).to.equal('invalid')
    var short = Buffer.from('PROXY TCP4 1.2.3 4.5.6.7 1 2\r\n')
    expect(zc.parseProxyHeader(short).state).to.equal('invalid')
    expect(zc.parseProxyHeader(Buffer.from('PROXY ' + 'x'.repeat(120))).state).to.equal('invalid')
    expect(zc.parseProxyHeader(cnxn()).state).to.equal('invalid')

    var v2 = Buffer.concat([
      Buffer.from('0d0a0d0a000d0a515549540a', 'hex')
    , Buffer.from([0x21, 0x11, 0, 12])
    , Buffer.from([198, 51, 100, 9, 10, 0, 0, 2, 0xc7, 0x38, 0x1c, 0xe9])
    ])
    expect(zc.parseProxyHeader(v2)).to.deep.equal({
      state: 'ok'
    , address: '198.51.100.9'
    , length: 28
    })
    expect(zc.parseProxyHeader(v2.subarray(0, 20)).state).to.equal('incomplete')
    // TCP over IPv6: the address in the form of the allowlist, a mapped IPv4 address (a dual-stack relay) as IPv4
    var v2v6 = function(source: number[]) {
      var addresses = Buffer.alloc(36)
      source.forEach(function(group, i) {
        addresses.writeUInt16BE(group, i * 2)
      })
      return Buffer.concat([
        Buffer.from('0d0a0d0a000d0a515549540a', 'hex')
      , Buffer.from([0x21, 0x21, 0, 36])
      , addresses
      ])
    }
    expect(zc.parseProxyHeader(v2v6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]))).to.deep.equal({
      state: 'ok'
    , address: '2001:db8::1'
    , length: 52
    })
    expect(zc.parseProxyHeader(v2v6([0, 0, 0, 0, 0, 0xffff, 0xcb00, 0x7107])))
      .to.include({state: 'ok', address: '203.0.113.7'})
    var local = Buffer.from(v2)
    local[12] = 0x20
    expect(zc.parseProxyHeader(local).state).to.equal('invalid')
    expect(zc.looksLikeProxyHeader(v2)).to.equal(true)
    expect(zc.looksLikeProxyHeader(cnxn())).to.equal(false)
  })

  it('reads and writes the adb packets of the handshake', function() {
    var read = zc.readAdbPacket(Buffer.concat([cnxn('host::'), Buffer.from('rest')]))
    expect(read.state).to.equal('ok')
    if (read.state === 'ok') {
      expect(read.packet.command).to.equal(zc.A_CNXN)
      expect(read.packet.data.toString()).to.equal('host::')
      expect(read.packet.length).to.equal(30)
    }
    expect(zc.readAdbPacket(cnxn().subarray(0, 30)).state).to.equal('incomplete')
    var broken = cnxn()
    broken.writeUInt32LE(0, 20)
    expect(zc.readAdbPacket(broken).state).to.equal('invalid')
    var stls = zc.adbPacket(zc.A_STLS, zc.STLS_VERSION, 0)
    expect(stls.toString('hex')).to.equal('53544c530000000100000000000000000000000' +
      '0acabb3ac')
    expect(zc.swap32(zc.swap32(0x01000001))).to.equal(0x01000001)
    var banner = Buffer.from('host::features=shell_v2,delayed_ack')
    expect(zc.hasFeature(banner, 'delayed_ack')).to.equal(true)
    expect(zc.hasFeature(Buffer.from('host::features=shell_v2'), 'delayed_ack')).to.equal(false)
  })

  it('makes a certificate OpenSSL reads, and the client CA names adb looks for', async function() {
    var identity = await zc.serverIdentity()
    var cert = new crypto.X509Certificate(identity.cert)
    expect(cert.subject).to.contain('CN=STF remote debug')
    expect(cert.checkPrivateKey(crypto.createPrivateKey(identity.key))).to.equal(true)
    expect(cert.verify(crypto.createPublicKey(identity.privateKey))).to.equal(true)

    var rsa = crypto.generateKeyPairSync('rsa', {modulusLength: 2048})
    var jwk = rsa.publicKey.export({format: 'jwk'})
    var key = {n: BigInt('0x' + Buffer.from(jwk.n!, 'base64url').toString('hex')), e: BigInt(65537)}
    var spki = rsa.publicKey.export({type: 'spki', format: 'der'})
    var issuer = new crypto.X509Certificate(zc.caCertificate(identity, key))
    expect(issuer.subject).to.equal('O=AdbKey-0\nCN=' +
      crypto.createHash('sha256').update(spki).digest('hex').toUpperCase())
  })

  it('encodes a serial number in the only DER form OpenSSL takes', async function() {
    // the serial of a leading zero byte was padded, OpenSSL refuses it ("illegal padding")
    async function withSerial(serial: string) {
      var bytes = Buffer.from(serial, 'hex')
      var randomBytes = sinon.stub(crypto, 'randomBytes').returns(bytes as never)
      try {
        return await zc.serverIdentity()
      }
      finally {
        randomBytes.restore()
      }
    }
    var serials = ['0012' + '34'.repeat(14), '80' + '11'.repeat(15), '0000' + '7f'.repeat(14)]
    for (var serial of serials) {
      var identity = await withSerial(serial)
      var options = {key: identity.key, cert: identity.cert}
      expect(tls.createSecureContext.bind(tls, options)).to.not.throw()
      expect(new crypto.X509Certificate(identity.cert).serialNumber.toLowerCase())
        .to.equal(serial.replace(/^(00)+/, ''))
    }
  })
})

describe('zebrunner: remote debug, the server', function() {
  this.timeout(20000)
  var adbServer: net.Server, dir: string
  var keys: ClientKey[] = []
  var open: Harness[] = []

  before(async function() {
    if (!hasOpenssl()) {
      this.skip()
    }
    adbServer = await fakeAdbServer()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stf-remote-debug-'))
    keys = [await clientKey(dir, 'one'), await clientKey(dir, 'two')]
  })

  after(function() {
    if (adbServer) {
      adbServer.close()
    }
    if (dir) {
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })

  afterEach(function() {
    open.forEach(function(h) {
      h.close()
    })
    open = []
  })

  async function start(env: NodeJS.ProcessEnv, options?: Parameters<typeof harness>[2]) {
    var h = await harness(portOf(adbServer), env, options)
    open.push(h)
    return h
  }

  it('closes a connection from an address of nobody before a byte of adb', async function() {
    var h = await start({})
    var result = await exchange(h.port, cnxn())
    expect(result.closed).to.equal(true)
    expect(result.data.length).to.equal(0)
    expect(h.refused).to.deep.equal(['127.0.0.1'])
    expect(h.connections).to.equal(0)
  })

  it('answers the CNXN of an address of the user with STLS', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    var result = await exchange(h.port, cnxn())
    expect(result.data.toString('hex')).to.equal(
      zc.adbPacket(zc.A_STLS, zc.STLS_VERSION, 0).toString('hex'))
    expect(h.refused).to.deep.equal([])
  })

  it('takes the networks of STF_CONNECT_ALLOW', async function() {
    var h = await start({STF_CONNECT_ALLOW: '127.0.0.0/8'})
    var result = await exchange(h.port, cnxn())
    expect(result.data.readUInt32LE(0)).to.equal(zc.A_STLS)
  })

  it('takes any address with STF_CONNECT_ALLOWLIST=false', async function() {
    var h = await start({STF_CONNECT_ALLOWLIST: 'false'})
    var result = await exchange(h.port, cnxn())
    expect(result.data.readUInt32LE(0)).to.equal(zc.A_STLS)
  })

  it('takes the client address of the PROXY header of the relay', async function() {
    var h = await start({STF_CONNECT_PROXY_FROM: '127.0.0.1'})
    h.addresses.push('203.0.113.7')
    var header = Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 51000 7401\r\n')
    var allowed = await exchange(h.port, Buffer.concat([header, cnxn()]))
    expect(allowed.data.readUInt32LE(0)).to.equal(zc.A_STLS)

    var other = Buffer.from('PROXY TCP4 198.51.100.9 127.0.0.1 51000 7401\r\n')
    var refused = await exchange(h.port, Buffer.concat([other, cnxn()]))
    expect(refused.closed).to.equal(true)
    expect(refused.data.length).to.equal(0)
    expect(h.refused).to.deep.equal(['198.51.100.9'])
  })

  it('requires the PROXY header from the relay, and refuses it from anyone else', async function() {
    var relay = await start({STF_CONNECT_PROXY_FROM: '127.0.0.1'})
    relay.addresses.push('127.0.0.1')
    var missing = await exchange(relay.port, cnxn())
    expect(missing.closed).to.equal(true)
    expect(missing.data.length).to.equal(0)

    var direct = await start({})
    direct.addresses.push('127.0.0.1', '203.0.113.7')
    var header = Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 51000 7401\r\n')
    var forged = await exchange(direct.port, Buffer.concat([header, cnxn()]))
    expect(forged.closed).to.equal(true)
    expect(forged.data.length).to.equal(0)
  })

  it('closes a client that does not take the TLS upgrade', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    var auth = zc.adbPacket(zc.A_AUTH, 2, 0)
    var result = await exchange(h.port, Buffer.concat([cnxn(), auth]), 1000)
    expect(result.closed).to.equal(true)
    expect(result.data.readUInt32LE(0)).to.equal(zc.A_STLS)
  })

  it('serves a known key over TLS: the CNXN of the device comes at once', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    h.knownKeys.push(keys[0]!.adbKey)
    var result = await adbOverTls(h.port, keys[0]!)
    expect(result).to.deep.equal({
      command: zc.A_CNXN
    , banner: 'device::ro.product.name=stfproduct;ro.product.model=STF Model;' +
        'ro.product.device=stfdevice;features=delayed_ack;\u0000'
    })
    expect(h.authorized).to.deep.equal([])
    expect(h.connections).to.equal(1)
  })

  it('serves TLS through the relay', async function() {
    var h = await start({STF_CONNECT_PROXY_FROM: '127.0.0.1'})
    h.addresses.push('203.0.113.7')
    h.knownKeys.push(keys[0]!.adbKey)
    var header = Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 51000 7401\r\n')
    var result = await adbOverTls(h.port, keys[0]!, header)
    expect(result).to.have.property('command', zc.A_CNXN)
  })

  it('asks the auth handler about an unknown key, and serves it once accepted', async function() {
    var h = await start({}, {auth: () => Promise.resolve()})
    h.addresses.push('127.0.0.1')
    h.knownKeys.push(keys[0]!.adbKey)
    var result = await adbOverTls(h.port, keys[1]!)
    expect(result).to.have.property('command', zc.A_CNXN)
    expect(h.authorized.map((key) => key.fingerprint)).to.deep.equal([keys[1]!.adbKey.fingerprint])
    expect(h.authorized[0]!.comment).to.equal('adb-tls@127.0.0.1')
  })

  it('closes an unknown key the auth handler rejects', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    var result = await adbOverTls(h.port, keys[1]!)
    expect(result).to.have.property('error')
    expect(h.connections).to.equal(0)
  })

  it('closes a connection whose TLS setup fails, and serves the next one', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    h.knownKeys.push(keys[0]!.adbKey)
    var createSecureContext = tls.createSecureContext
    var context = sinon.stub(tls, 'createSecureContext').callsFake(function(options) {
      // the one of the server, which sets the highest version (the client of the test makes one too)
      if (options && options.maxVersion) {
        throw new Error('illegal padding')
      }
      return createSecureContext(options)
    })
    var failed = await adbOverTls(h.port, keys[0]!).finally(function() {
      context.restore()
    })
    expect(failed).to.have.property('error')
    expect(context.called).to.equal(true)
    expect(h.connections).to.equal(0)
    expect(await adbOverTls(h.port, keys[0]!)).to.have.property('command', zc.A_CNXN)
  })

  it('closes an unknown key the key parser throws on, and serves the next one', async function() {
    var parse = sinon.stub().throws(new Error('not a key'))
    var h = await start({}, {
      auth: () => Promise.resolve()
    , parsePublicKey: (key) => parse.callCount ? adbkit.Adb.util.parsePublicKey(key) : parse(key)
    })
    h.addresses.push('127.0.0.1')
    expect(await adbOverTls(h.port, keys[1]!)).to.have.property('error')
    expect(h.connections).to.equal(0)
    expect(await adbOverTls(h.port, keys[1]!)).to.have.property('command', zc.A_CNXN)
  })

  it('keeps the plain protocol of adbkit with STF_CONNECT_TLS=false', async function() {
    var h = await start({STF_CONNECT_TLS: 'false'})
    h.addresses.push('127.0.0.1')
    var result = await exchange(h.port, cnxn())
    // adbkit asks for the signature of its token
    expect(result.data.readUInt32LE(0)).to.equal(zc.A_AUTH)
    expect(result.data.readUInt32LE(4)).to.equal(1)
    expect(h.connections).to.equal(1)
  })
})

// findAdb: adb of $PATH or of the Android SDK
function findAdb(): string | null {
  var candidates = ['adb']
  ;['ANDROID_HOME', 'ANDROID_SDK_ROOT'].forEach(function(name) {
    if (process.env[name]) {
      candidates.push(path.join(process.env[name]!, 'platform-tools', 'adb'))
    }
  })
  return candidates.find(function(candidate) {
    try {
      childProcess.execFileSync(candidate, ['version'], {stdio: 'ignore'})
      return true
    }
    catch (err) {
      return false
    }
  }) || null
}

describe('zebrunner: remote debug with a real adb', function() {
  this.timeout(60000)
  var adb = findAdb()
  var adbServer: net.Server, dir: string, home: string, serverPort: number
  var open: Harness[] = []

  // run <args>: adb with the adb server of the test; never synchronous, the server under test is in this process
  function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    var env = Object.assign({}, process.env, {HOME: home}, extraEnv)
    delete env.ANDROID_USER_HOME
    delete env.ANDROID_SDK_HOME
    delete env.ADB_SERVER_SOCKET
    if (!extraEnv.ADB_VENDOR_KEYS) {
      delete env.ADB_VENDOR_KEYS
    }
    return new Promise<string>(function(resolve) {
      childProcess.execFile(adb!, ['-P', String(serverPort)].concat(args), {
        env
      , encoding: 'utf8'
      , timeout: 30000
      }, function(err, stdout, stderr) {
        // adb tells its failures on its output
        resolve((stdout || '') + (stderr || '') + (err && !stdout && !stderr ? err.message : ''))
      })
    })
  }

  async function waitState(target: string, state: string) {
    for (var i = 0; i < 40; i += 1) {
      var devices = await run(['devices'])
      var line = new RegExp('^' + target.replace(/\./g, '\\.') + '\\s+' + state + '$', 'm')
      if (line.test(devices)) {
        return devices
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return await run(['devices'])
  }

  async function userKey(file: string) {
    var text = fs.readFileSync(file, 'utf8').trim()
    return adbkit.Adb.util.parsePublicKey(text)
  }

  before(async function() {
    if (!adb) {
      if (process.env.CI === 'true') {
        throw new Error('adb is needed on CI: $PATH or $ANDROID_HOME/platform-tools')
      }
      this.skip()
    }
    adbServer = await fakeAdbServer()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stf-remote-debug-adb-'))
    home = path.join(dir, 'home')
    fs.mkdirSync(home)
    var probe = net.createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    serverPort = portOf(probe)
    probe.close()
    // the adb server of this test makes the key of its HOME
    await run(['start-server'])
  })

  after(async function() {
    if (adb && home) {
      await run(['kill-server'])
    }
    if (adbServer) {
      adbServer.close()
    }
    if (dir) {
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })

  afterEach(async function() {
    open.forEach(function(h) {
      h.close()
    })
    open = []
    await run(['disconnect'])
  })

  async function start(env: NodeJS.ProcessEnv, options?: Parameters<typeof harness>[2]) {
    var h = await harness(portOf(adbServer), env, options)
    open.push(h)
    return h
  }

  it('connects over TLS without adb pair: adb connect, adb devices, adb shell', async function() {
    var h = await start({})
    h.addresses.push('127.0.0.1')
    h.knownKeys.push(await userKey(path.join(home, '.android', 'adbkey.pub')))
    var target = '127.0.0.1:' + h.port
    expect(await run(['connect', target])).to.contain('connected to ' + target)
    expect(await waitState(target, 'device')).to.match(/\sdevice$/m)
    expect(await run(['-s', target, 'shell', 'echo', 'over-tls'])).to.equal('over-tls\n')
    expect(h.connections).to.equal(1)
  })

  it('lets adb pick the key of the user from its keys (the client CA list)', async function() {
    var vendor = path.join(dir, 'vendor')
    fs.mkdirSync(vendor)
    childProcess.execFileSync('openssl', ['genrsa', '-out', path.join(vendor, 'adbkey'), '2048'], {
      stdio: 'ignore'
    })
    await run(['kill-server'])
    await run(['start-server'], {ADB_VENDOR_KEYS: path.join(vendor, 'adbkey')})
    try {
      var vendorPem = fs.readFileSync(path.join(vendor, 'adbkey'), 'utf8')
      var rsa = crypto.createPublicKey(vendorPem).export({format: 'jwk'})
      var key = {
        n: BigInt('0x' + Buffer.from(rsa.n!, 'base64url').toString('hex'))
      , e: BigInt('0x' + Buffer.from(rsa.e!, 'base64url').toString('hex'))
      }
      var encoded = adbkeyutil.encodePublicKey(Object.assign(zc.forgeLike(key), {
        comment: 'vendor@test'
      }) as unknown as ExtendedPublicKey)
      var h = await start({})
      h.addresses.push('127.0.0.1')
      // the user added the vendor key only, not the default key of this adb
      h.knownKeys.push(await adbkit.Adb.util.parsePublicKey(encoded))
      var target = '127.0.0.1:' + h.port
      expect(await run(['connect', target])).to.contain('connected to ' + target)
      expect(await waitState(target, 'device')).to.match(/\sdevice$/m)
      expect(h.authorized).to.deep.equal([])
    }
    finally {
      await run(['kill-server'])
      await run(['start-server'])
    }
  })

  it('offers an unknown key to the auth handler, as the plain protocol does', async function() {
    var h = await start({}, {auth: () => Promise.resolve()})
    h.addresses.push('127.0.0.1')
    var target = '127.0.0.1:' + h.port
    expect(await run(['connect', target])).to.contain('connected to ' + target)
    expect(await waitState(target, 'device')).to.match(/\sdevice$/m)
    var own = await userKey(path.join(home, '.android', 'adbkey.pub'))
    expect(h.authorized.map((key) => key.fingerprint)).to.deep.equal([own.fingerprint])
  })

  it('does not connect an address that is not one of the user', async function() {
    var h = await start({})
    h.knownKeys.push(await userKey(path.join(home, '.android', 'adbkey.pub')))
    var target = '127.0.0.1:' + h.port
    expect(await run(['connect', target])).to.match(/failed to connect|cannot connect/)
    var listed = new RegExp(target.replace(/\./g, '\\.') + '\\s+device')
    expect(await run(['devices'])).not.to.match(listed)
    expect(h.refused[0]).to.equal('127.0.0.1')
    expect(h.connections).to.equal(0)
  })
})
