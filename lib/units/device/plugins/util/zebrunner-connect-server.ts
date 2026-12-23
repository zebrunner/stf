/**
* Fork (Zebrunner): the server of the remote debug (`adb connect`) of a device, in front of the bridge of adbkit
* (TcpUsbServer), lib/util/zebrunner-connect.ts and ZEBRUNNER.md#remote-debug.
*
* Each connection goes through:
* 1. the client address: the peer, or the address of the PROXY protocol header the adb relay of MCloud sends
*    (from the addresses of STF_CONNECT_PROXY_FROM only, where the header is required);
* 2. the allowlist: the addresses of the user who holds the device and STF_CONNECT_ALLOW, else it is closed before
*    a byte of adb is read;
* 3. TLS (STF_CONNECT_TLS, on by default): the CNXN of the client is answered with STLS, the client upgrades to TLS
*    1.3 and its certificate is its adb key: a key of the user is accepted at once, another one goes through the
*    auth handler of the plugin (the confirmation of the key in the UI), as RSAPUBLICKEY does in the plain protocol;
* 4. the bridge of adbkit, which serves adb from then on: the TLS stream after the CNXN of the server, or the plain
*    stream with the CNXN of the client (STF_CONNECT_TLS=false, adbkit authenticates).
**/

import {EventEmitter} from 'events'
import type net from 'net'
import netModule from 'net'
import tls from 'tls'

import type {ExtendedPublicKey} from '@devicefarmer/adbkit'

import adbkeyutil from '../../../../util/adbkeyutil.js'
import type logger from '../../../../util/logger.js'
import zc from '../../../../util/zebrunner-connect.js'
import type {
  AdbPacket
, ConnectSettings
, RsaKey
, ServerIdentity
} from '../../../../util/zebrunner-connect.js'

type TcpUsbServer = import('@devicefarmer/adbkit/dist/src/adb/tcpusb/server.js').default
type Logger = ReturnType<typeof logger.createLogger>

// The socket of adbkit (tcpusb/socket.js), which is not exported: the fields a TLS connection sets before its CNXN
export interface RemoteAdbSocket extends EventEmitter {
  version: number
  maxPayload: number
  delayedAck: boolean
  end(): unknown
  remoteAddress?: string
}

interface AdbkitSocketInternals {
  _acceptConnection?: () => PromiseLike<unknown>
}

export interface ConnectServerOptions {
  settings: ConnectSettings
  // the bridge of adbkit with the same knownPublicKeys and auth: it is never listened on, it gets the connections
  bridge: TcpUsbServer
  knownKeys: () => ExtendedPublicKey[]
  auth: (key: ExtendedPublicKey) => PromiseLike<unknown>
  parsePublicKey: (key: string) => PromiseLike<ExtendedPublicKey>
  // the addresses of the user who holds the device, normalized
  addresses: () => string[]
  onRefused?: (address: string) => void
  log: Logger
  handshakeTimeout?: number
}

// the client sends its CNXN at once, the TLS handshake takes a round trip or two
var HANDSHAKE_TIMEOUT = 10000
// adb retries a closed connection every few seconds: a refusal of an address is logged once a minute
var REFUSAL_LOG_INTERVAL = 60000

export class ConnectServer extends EventEmitter {
  private options: ConnectServerOptions
  private server: net.Server
  private inner: EventEmitter
  private pending = new Set<net.Socket>()
  private identity: ServerIdentity | null = null
  private caCertificates = new Map<string, string>()
  private refusals = new Map<string, number>()

  constructor(options: ConnectServerOptions) {
    super()
    this.options = options
    // adbkit creates its socket for a connection of its net.Server: the connections are handed to it that way
    var inner = (options.bridge as unknown as {server?: unknown}).server
    if (!(inner instanceof EventEmitter)) {
      throw new Error('The adbkit bridge has no server to hand the connections to')
    }
    this.inner = inner
    // A failure of one connection is that connection's only (adbkit emits it on the bridge)
    options.bridge.on('error', function(err: Error) {
      options.log.warn('A remote ADB connection failed: %s', err.message)
    })
    this.server = netModule.createServer({allowHalfOpen: true}, (conn) => this.handle(conn))
    this.server.on('listening', () => this.emit('listening'))
    this.server.on('error', (err) => this.emit('error', err))
    this.server.on('close', () => this.emit('close'))
  }

  // listen <port>: with TLS, the identity of the server is made first (once)
  listen(port: number): this {
    if (!this.options.settings.tls || this.identity) {
      this.server.listen(port)
      return this
    }
    zc.serverIdentity().then((identity) => {
      this.identity = identity
      this.server.listen(port)
    }, (err: Error) => this.emit('error', err))
    return this
  }

  close(): this {
    this.server.close()
    return this
  }

  end(): this {
    this.pending.forEach(function(conn) {
      conn.destroy()
    })
    this.pending.clear()
    this.options.bridge.end()
    return this
  }

  // caCertificate <key>: the entry of the key in the client CA list, made once per key
  private caCertificate(key: RsaKey): string {
    var id = key.n.toString(16) + ':' + key.e.toString(16)
    var cert = this.caCertificates.get(id)
    if (!cert) {
      cert = zc.caCertificate(this.identity!, key)
      this.caCertificates.set(id, cert)
    }
    return cert
  }

  // logRefusal <address> <message>: a warning once a minute per address, debug otherwise
  private logRefusal(address: string, message: string) {
    var now = Date.now()
    if ((this.refusals.get(address) || 0) + REFUSAL_LOG_INTERVAL <= now) {
      if (this.refusals.size > 1000) {
        this.refusals.clear()
      }
      this.refusals.set(address, now)
      this.options.log.warn(message)
    }
    else {
      this.options.log.debug(message)
    }
  }

  private handle(conn: net.Socket) {
    var options = this.options
    var settings = options.settings
    var log = options.log
    var peer = zc.normalizeAddress(conn.remoteAddress)
    var viaProxy = zc.inList(settings.proxyFrom, peer)
    var client = viaProxy ? '' : peer
    var stage: 'proxy' | 'check' | 'cnxn' | 'stls' = viaProxy ? 'proxy' : 'check'
    var buffer = Buffer.alloc(0)
    var cnxn: AdbPacket | null = null
    var done = false
    var stream: net.Socket = conn
    var timer: NodeJS.Timeout | null = null

    var from = function() {
      return viaProxy ?
        `${client || 'an unknown client'} (through the adb relay ${peer})` :
        client || 'an unknown address'
    }

    var finish = () => {
      done = true
      if (timer) {
        clearTimeout(timer)
      }
      this.pending.delete(conn)
    }

    // drop <reason>: the connection is closed, the reason is logged (the client learns nothing
    // but the close)
    var drop = (reason: string, level: 'warn' | 'debug' | 'refusal' = 'warn') => {
      if (done) {
        return
      }
      finish()
      var message = `Closed the remote debug connection from ${from()}: ${reason}`
      if (level === 'refusal') {
        this.logRefusal(client || peer, message)
      }
      else {
        log[level](message)
      }
      stream.destroy()
      conn.destroy()
    }

    var onData: (chunk: Buffer) => void

    // release: the raw connection goes to TLS or adbkit with the bytes read past the handshake
    var release = function() {
      conn.removeListener('data', onData)
      conn.pause()
      if (buffer.length) {
        conn.unshift(buffer)
        buffer = Buffer.alloc(0)
      }
    }

    var handOver = (packet: AdbPacket | null) => {
      if (!packet) {
        release()
      }
      finish()
      this.accept(stream, from(), packet)
    }

    // authorize <key>: a key the user has not added yet: the auth handler of the plugin decides,
    // as for the RSAPUBLICKEY of the plain protocol (adb waits with the connection open)
    var authorize = function(key: RsaKey) {
      var encoded: string
      try {
        encoded = adbkeyutil.encodePublicKey(Object.assign(zc.forgeLike(key), {
          comment: 'adb-tls@' + (client || 'unknown')
        }) as unknown as ExtendedPublicKey)
      }
      catch (err) {
        drop(`the TLS client key is not an adb key: ${(err as Error).message}`)
        return
      }
      // a throw of the parser rejects as well
      Promise.resolve(encoded)
        .then(function(text) {
          return options.parsePublicKey(text)
        })
        .then(function(publicKey) {
          return options.auth(publicKey)
        })
        .then(function() {
          if (!done && !stream.destroyed) {
            handOver(cnxn)
          }
        }, function(err: Error) {
          drop(`the key was not accepted: ${err.message}`)
        })
    }

    // verify: the key of the TLS client certificate, a key of the user or one for the auth handler
    var verify = function(secure: tls.TLSSocket) {
      var cert = secure.getPeerX509Certificate()
      var key = cert ? zc.rsaOfCertificate(cert) : null
      if (!key) {
        drop('the TLS client certificate is not an adb key')
        return
      }
      var known = options.knownKeys().some(function(knownKey) {
        return zc.sameRsaKey(zc.rsaOfAdbKey(knownKey), key!)
      })
      if (known) {
        handOver(cnxn)
        return
      }
      authorize(key)
    }

    var startTls = () => {
      release()
      var keys = options.knownKeys().map(zc.rsaOfAdbKey)
      var contextOptions: tls.SecureContextOptions = {
        key: this.identity!.key
      , cert: this.identity!.cert
      , minVersion: 'TLSv1.3'
      , maxVersion: 'TLSv1.3'
      }
      if (keys.length) {
        // the names of the keys of the user (adb picks the matching key of its own)
        contextOptions.ca = keys.map((key) => this.caCertificate(key))
      }
      var secure = new tls.TLSSocket(conn, {
        isServer: true
      , secureContext: tls.createSecureContext(contextOptions)
      , requestCert: true
        // the client certificate is self-signed: its key is checked below
      , rejectUnauthorized: false
      })
      stream = secure
      secure.on('error', function(err: Error) {
        drop(`TLS failed: ${err.message}`, 'debug')
      })
      secure.once('secure', function() {
        if (timer) {
          clearTimeout(timer)
        }
        try {
          verify(secure)
        }
        catch (err) {
          drop(`the TLS client was not checked: ${(err as Error).message}`)
        }
      })
    }

    // check: the address of the client, before a byte of adb is read
    var check = function() {
      if (!viaProxy && zc.looksLikeProxyHeader(buffer)) {
        drop('a PROXY protocol header from an address that is not in STF_CONNECT_PROXY_FROM ' +
          '(set it to the address of the adb relay of MCloud)', 'refusal')
        return false
      }
      if (!zc.isAllowed(settings, options.addresses(), client)) {
        drop('not an address of the user of the device (ZEBRUNNER.md#remote-debug)', 'refusal')
        if (options.onRefused && client) {
          options.onRefused(client)
        }
        return false
      }
      return true
    }

    // packet: the CNXN of the client is answered with STLS, then its STLS starts TLS
    var packet = function() {
      var read = zc.readAdbPacket(buffer)
      if (read.state === 'incomplete') {
        return false
      }
      if (read.state === 'invalid') {
        drop(read.reason)
        return false
      }
      buffer = buffer.subarray(read.packet.length)
      if (stage === 'cnxn') {
        if (read.packet.command !== zc.A_CNXN) {
          drop('the adb client did not start with CNXN')
          return false
        }
        cnxn = read.packet
        conn.write(zc.adbPacket(zc.A_STLS, zc.STLS_VERSION, 0))
        stage = 'stls'
        return true
      }
      if (read.packet.command !== zc.A_STLS) {
        drop('the adb client did not upgrade to TLS: adb of platform-tools 30.0.0 or later ' +
          'is needed (or STF_CONNECT_TLS=false on the node)')
        return false
      }
      startTls()
      return false
    }

    // handshake: the bytes read so far go as far as they can; a failure closes this connection only (an
    // exception of a socket handler would end the unit)
    var handshake = function() {
      while (!done) {
        if (stage === 'proxy') {
          var header = zc.parseProxyHeader(buffer)
          if (header.state === 'incomplete') {
            return
          }
          if (header.state === 'invalid') {
            drop(`${header.reason} (a connection of STF_CONNECT_PROXY_FROM needs one)`)
            return
          }
          client = header.address
          buffer = buffer.subarray(header.length)
          stage = 'check'
        }
        else if (stage === 'check') {
          if ((!viaProxy && !buffer.length) || !check()) {
            return
          }
          if (!settings.tls) {
            handOver(null)
            return
          }
          stage = 'cnxn'
        }
        else if (!packet()) {
          return
        }
      }
    }

    onData = function(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk])
      try {
        handshake()
      }
      catch (err) {
        drop(`the handshake failed: ${(err as Error).message}`)
      }
    }

    timer = setTimeout(function() {
      drop('the handshake timed out', 'debug')
    }, options.handshakeTimeout || HANDSHAKE_TIMEOUT)
    this.pending.add(conn)
    conn.on('data', onData)
    conn.on('error', function(err: Error) {
      drop(`the connection failed: ${err.message}`, 'debug')
    })
    conn.on('close', function() {
      if (!done) {
        finish()
      }
    })
  }

  // accept <stream> <client> <cnxn>: adbkit serves the connection; a TLS connection is authenticated already and
  // gets the CNXN of the server at once (its own CNXN was read before the upgrade)
  private accept(stream: net.Socket, client: string, cnxn: AdbPacket | null) {
    var log = this.options.log
    var adbSocket: RemoteAdbSocket | null = null
    var capture = function(socket: RemoteAdbSocket) {
      adbSocket = socket
    }
    this.options.bridge.once('connection', capture)
    this.inner.emit('connection', stream)
    this.options.bridge.removeListener('connection', capture)
    var socket = adbSocket as RemoteAdbSocket | null
    if (!socket) {
      log.error('The adbkit bridge did not take the remote debug connection from %s', client)
      stream.destroy()
      return
    }
    socket.remoteAddress = client
    this.emit('connection', socket)
    if (!cnxn) {
      return
    }
    var accept = (socket as unknown as AdbkitSocketInternals)._acceptConnection
    if (typeof accept !== 'function') {
      log.error('This adbkit cannot serve a TLS connection (no _acceptConnection): ' +
        'set STF_CONNECT_TLS=false')
      socket.end()
      return
    }
    socket.version = zc.swap32(cnxn.arg0)
    socket.maxPayload = Math.min(zc.MAX_PAYLOAD, cnxn.arg1)
    socket.delayedAck = zc.hasFeature(cnxn.data, 'delayed_ack')
    Promise.resolve(accept.call(socket)).then(null, function(err: Error) {
      log.warn('Unable to answer the remote debug connection from %s: %s', client, err.message)
      socket!.end()
    })
  }
}

export default ConnectServer
