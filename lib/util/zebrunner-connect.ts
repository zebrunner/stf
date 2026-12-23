// Fork (Zebrunner): the remote debug (`adb connect`) of an Android device, lib/units/device/plugins/connect.ts
// and lib/units/device/plugins/util/zebrunner-connect-server.ts (ZEBRUNNER.md#remote-debug).
//
// - TLS: the server answers the CNXN of the adb client with STLS, the way adbd of Android 11+ does for wireless
//   debugging. adb of platform-tools 30.0.0+ then upgrades the connection to TLS 1.3 by itself (no `adb pair`): it
//   takes any certificate of the server and sends its own adb key as its client certificate, the server checks that
//   key instead of the RSA signature of the plain protocol.
// - The allowlist: a connection is taken from the addresses of the user who holds the device only (the addresses
//   STF saw for the user: the browser of `connect.start`, the client of the remoteConnect API), and from the
//   networks of STF_CONNECT_ALLOW. Through the adb relay of MCloud the node sees the relay, so the relay sends the
//   address of the client in a PROXY protocol header, taken from the addresses of STF_CONNECT_PROXY_FROM only.
import crypto from 'crypto'
import net from 'net'

import type {ExtendedPublicKey} from '@devicefarmer/adbkit'

import logger from './logger.js'
import urlsafety from './urlsafety.js'

const log = logger.createLogger('util:zebrunner-connect')

// STF_CONNECT_TLS: `false` keeps the plain adb protocol (adb older than platform-tools 30.0.0), TLS by default
export const CONNECT_TLS = 'STF_CONNECT_TLS'
// STF_CONNECT_ALLOWLIST: `false` takes a connection from any address (the adb key is the only check), on by default
export const CONNECT_ALLOWLIST = 'STF_CONNECT_ALLOWLIST'
// STF_CONNECT_ALLOW: the networks always allowed besides the addresses of the user, `10.1.2.0/24` or `10.1.2.3`,
// separated by commas or spaces (e.g. the LAN of the users when STF sees them through a NAT)
export const CONNECT_ALLOW = 'STF_CONNECT_ALLOW'
// STF_CONNECT_PROXY_FROM: the addresses of the adb relay of MCloud as the node sees them (networks as above): a
// connection from them starts with a PROXY protocol header with the address of the client
export const CONNECT_PROXY_FROM = 'STF_CONNECT_PROXY_FROM'

export interface ConnectSettings {
  tls: boolean
  allowlist: boolean
  allow: net.BlockList
  allowEntries: string[]
  proxyFrom: net.BlockList
  proxyFromEntries: string[]
}

// flag <name> <value>: an on/off setting, on when empty; a value that is not one of them is on (logged)
function flag(name: string, value: string | undefined): boolean {
  var text = (value || '').trim()
  if (!text || /^(true|1|yes|on)$/i.test(text)) {
    return true
  }
  if (/^(false|0|no|off)$/i.test(text)) {
    return false
  }
  log.error('%s is "%s", neither true nor false: it stays on', name, text)
  return true
}

// networks <name> <value>: the networks of a setting; an invalid one leaves the list empty (logged), so it allows
// nothing it did not mean to
function networks(name: string, value: string | undefined) {
  var entries = (value || '').split(/[\s,]+/).filter(Boolean)
  try {
    return {list: urlsafety.createAllowList(entries), entries: entries}
  }
  catch (err) {
    log.error('%s is invalid, it allows no address: %s', name, (err as Error).message)
    return {list: urlsafety.createAllowList([]), entries: []}
  }
}

// connectSettings [env]: the settings of the remote debug of the device units
export function connectSettings(env: NodeJS.ProcessEnv = process.env): ConnectSettings {
  var allow = networks(CONNECT_ALLOW, env[CONNECT_ALLOW])
  var proxyFrom = networks(CONNECT_PROXY_FROM, env[CONNECT_PROXY_FROM])
  return {
    tls: flag(CONNECT_TLS, env[CONNECT_TLS])
  , allowlist: flag(CONNECT_ALLOWLIST, env[CONNECT_ALLOWLIST])
  , allow: allow.list
  , allowEntries: allow.entries
  , proxyFrom: proxyFrom.list
  , proxyFromEntries: proxyFrom.entries
  }
}

// normalizeAddress <address>: an IP address in one form, '' for anything else: an IPv6 address in its shortest
// lower-case form (RFC 5952, as the WHATWG URL writes it), an IPv4-mapped IPv6 address in any spelling as IPv4; the
// addresses of the user and of a connection are compared as these strings
export function normalizeAddress(address: unknown): string {
  if (typeof address !== 'string') {
    return ''
  }
  var text = address.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  var family = net.isIP(text)
  if (family === 4) {
    return text
  }
  if (family !== 6) {
    return ''
  }
  var canonical: string
  try {
    canonical = new URL('http://[' + text + ']/').hostname.replace(/^\[(.*)\]$/, '$1')
  }
  catch {
    return ''
  }
  var mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (mapped) {
    var high = parseInt(mapped[1]!, 16)
    var low = parseInt(mapped[2]!, 16)
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
  }
  return canonical
}

// inList <list> <address>: the (normalized) address is in the networks
export function inList(list: net.BlockList, address: string): boolean {
  var family = net.isIP(address)
  return family !== 0 && list.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

// isAllowed <settings> <addresses> <address>: a connection from the address is taken: one of the addresses of the
// user who holds the device, a network of STF_CONNECT_ALLOW, or any address with the allowlist off
export function isAllowed(
  settings: ConnectSettings
, addresses: string[]
, address: string
): boolean {
  if (!settings.allowlist) {
    return true
  }
  if (!address) {
    return false
  }
  return addresses.indexOf(address) !== -1 || inList(settings.allow, address)
}

// #### The PROXY protocol (https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt)

var PROXY_V1 = Buffer.from('PROXY ')
var PROXY_V2 = Buffer.from('0d0a0d0a000d0a515549540a', 'hex')
// the longest v1 header, CRLF included
var PROXY_V1_MAX = 107
// the longest v2 header this server takes: the addresses of TCP over IPv6 and room for a few TLVs
var PROXY_V2_MAX = 16 + 216

export type ProxyHeader =
  {state: 'incomplete'} |
  {state: 'invalid', reason: string} |
  {state: 'ok', address: string, length: number}

// startsLike <buffer> <signature>: the buffer is (the start of) the signature
function startsLike(buffer: Buffer, signature: Buffer) {
  var length = Math.min(buffer.length, signature.length)
  return buffer.subarray(0, length).equals(signature.subarray(0, length))
}

// looksLikeProxyHeader <buffer>: the first bytes of a connection are (the start of) a PROXY protocol header; an adb
// packet never starts like one
export function looksLikeProxyHeader(buffer: Buffer): boolean {
  return buffer.length > 0 && (startsLike(buffer, PROXY_V1) || startsLike(buffer, PROXY_V2))
}

// parseProxyHeader <buffer>: the PROXY protocol header (v1 or v2) at the start of a connection: the address of the
// client and the length of the header; a LOCAL or UNKNOWN header has no client, so it is invalid here
export function parseProxyHeader(buffer: Buffer): ProxyHeader {
  if (buffer.length < PROXY_V2.length && looksLikeProxyHeader(buffer)) {
    return {state: 'incomplete'}
  }
  if (startsLike(buffer, PROXY_V1)) {
    var end = buffer.indexOf('\r\n')
    if (end === -1) {
      return buffer.length < PROXY_V1_MAX ?
        {state: 'incomplete'} :
        {state: 'invalid', reason: 'a PROXY v1 header without its end'}
    }
    if (end + 2 > PROXY_V1_MAX) {
      return {state: 'invalid', reason: 'a PROXY v1 header that is too long'}
    }
    var fields = buffer.subarray(0, end).toString('latin1').split(' ')
    var family = {TCP4: 4, TCP6: 6}[fields[1] as 'TCP4' | 'TCP6'] || 0
    if (fields.length !== 6 || !family || net.isIP(fields[2]!) !== family) {
      return {state: 'invalid', reason: 'a PROXY v1 header without the address of a TCP client'}
    }
    return {state: 'ok', address: normalizeAddress(fields[2]), length: end + 2}
  }
  if (startsLike(buffer, PROXY_V2)) {
    if (buffer.length < 16) {
      return {state: 'incomplete'}
    }
    var length = 16 + buffer.readUInt16BE(14)
    if (length > PROXY_V2_MAX) {
      return {state: 'invalid', reason: 'a PROXY v2 header that is too long'}
    }
    if (buffer.length < length) {
      return {state: 'incomplete'}
    }
    var command = buffer[12]!
    var protocol = buffer[13]!
    if (command !== 0x21) {
      return {state: 'invalid', reason: 'a PROXY v2 header that is not a PROXY command'}
    }
    if (protocol === 0x11 && length >= 16 + 12) {
      var ipv4 = Array.from(buffer.subarray(16, 20)).join('.')
      return {state: 'ok', address: normalizeAddress(ipv4), length}
    }
    if (protocol === 0x21 && length >= 16 + 36) {
      var groups = []
      for (var i = 0; i < 8; i += 1) {
        groups.push(buffer.readUInt16BE(16 + i * 2).toString(16))
      }
      return {state: 'ok', address: normalizeAddress(groups.join(':')), length}
    }
    return {state: 'invalid', reason: 'a PROXY v2 header without the address of a TCP client'}
  }
  return {state: 'invalid', reason: 'no PROXY header'}
}

// #### The packets of the adb protocol before the TLS upgrade (adb's protocol.txt)

export var A_CNXN = 0x4e584e43
export var A_STLS = 0x534c5453
export var A_AUTH = 0x48545541
// the version of STLS of adbd (A_STLS_VERSION)
export var STLS_VERSION = 0x01000000
// adb's MAX_PAYLOAD, the largest payload adbkit takes after the connection
export var MAX_PAYLOAD = 1024 * 1024
// the CNXN of the client carries its banner only, adb's MAX_PAYLOAD_V1
var HANDSHAKE_PAYLOAD_MAX = 4096

export interface AdbPacket {
  command: number
  arg0: number
  arg1: number
  data: Buffer
  length: number
}

export type AdbPacketRead = {state: 'incomplete'} | {state: 'invalid', reason: string} |
  {state: 'ok', packet: AdbPacket}

// readAdbPacket <buffer>: the adb packet at the start of the buffer, before the TLS upgrade
export function readAdbPacket(buffer: Buffer): AdbPacketRead {
  if (buffer.length < 24) {
    return {state: 'incomplete'}
  }
  var command = buffer.readUInt32LE(0)
  var dataLength = buffer.readUInt32LE(12)
  if (buffer.readUInt32LE(20) !== (command ^ 0xffffffff) >>> 0) {
    return {state: 'invalid', reason: 'not an adb packet'}
  }
  if (dataLength > HANDSHAKE_PAYLOAD_MAX) {
    return {state: 'invalid', reason: 'an adb packet that is too long for the handshake'}
  }
  if (buffer.length < 24 + dataLength) {
    return {state: 'incomplete'}
  }
  return {
    state: 'ok'
  , packet: {
      command: command
    , arg0: buffer.readUInt32LE(4)
    , arg1: buffer.readUInt32LE(8)
    , data: Buffer.from(buffer.subarray(24, 24 + dataLength))
    , length: 24 + dataLength
    }
  }
}

// adbPacket <command> <arg0> <arg1>: an adb packet without data
export function adbPacket(command: number, arg0: number, arg1: number): Buffer {
  var header = Buffer.alloc(24)
  header.writeUInt32LE(command, 0)
  header.writeUInt32LE(arg0 >>> 0, 4)
  header.writeUInt32LE(arg1 >>> 0, 8)
  header.writeUInt32LE((command ^ 0xffffffff) >>> 0, 20)
  return header
}

// swap32 <n>: the byte swap adbkit applies to the version of the CNXN (both ways)
export function swap32(n: number): number {
  var buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(n >>> 0, 0)
  return buffer.readUInt32BE(0)
}

// hasFeature <banner> <feature>: the feature is in the features= of the banner of a CNXN
export function hasFeature(banner: Buffer, feature: string): boolean {
  // eslint-disable-next-line no-control-regex
  var features = /features=([^;\x00]*)/.exec(banner.toString('latin1'))
  return !!features && features[1]!.split(',').indexOf(feature) !== -1
}

// #### X.509 without a library: the self-signed certificate of the server and the names of the client CA list

function der(tag: number, ...parts: Buffer[]): Buffer {
  var body = Buffer.concat(parts)
  var length: Buffer
  if (body.length < 0x80) {
    length = Buffer.from([body.length])
  }
  else {
    var bytes = []
    for (var rest = body.length; rest > 0; rest = Math.floor(rest / 256)) {
      bytes.unshift(rest % 256)
    }
    length = Buffer.from([0x80 | bytes.length].concat(bytes))
  }
  return Buffer.concat([Buffer.from([tag]), length, body])
}

// integer <bytes>: the DER INTEGER of an unsigned big-endian number in its only valid form (X.690 8.3.2): no
// leading zero byte but the one a high first bit needs to stay positive; OpenSSL refuses another one ("illegal
// padding")
function integer(bytes: Buffer): Buffer {
  var start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start += 1
  }
  var value = bytes.subarray(start)
  return der(0x02, value[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value)
}

function oid(text: string): Buffer {
  var numbers = text.split('.').map(Number)
  var bytes = [numbers[0]! * 40 + numbers[1]!]
  numbers.slice(2).forEach(function(value) {
    var chunk = [value & 0x7f]
    for (var rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) {
      chunk.unshift(0x80 | (rest & 0x7f))
    }
    bytes = bytes.concat(chunk)
  })
  return der(0x06, Buffer.from(bytes))
}

function utcTime(date: Date): Buffer {
  var text = date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'
  return der(0x17, Buffer.from(text))
}

// name <entries>: an X.509 name of [oid, value] pairs, one per RDN, as UTF8String
function name(entries: Array<[string, string]>): Buffer {
  return der(0x30, ...entries.map(function(entry) {
    return der(0x31, der(0x30, oid(entry[0]), der(0x0c, Buffer.from(entry[1], 'utf8'))))
  }))
}

var OID_ORGANIZATION = '2.5.4.10'
var OID_COMMON_NAME = '2.5.4.3'
var OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2'
var DAY = 24 * 3600 * 1000

export interface ServerIdentity {
  key: string
  cert: string
  privateKey: crypto.KeyObject
}

// certificate <identity key> <subject> [public key]: a v3 certificate without extensions issued by the key of the
// server, of its own key unless another public key is given; adb takes any certificate of the server, the names of
// the client CA list only matter for their subject
function certificate(
  privateKey: crypto.KeyObject
, subject: Array<[string, string]>
, publicKey: crypto.KeyObject
): string {
  var now = Date.now()
  var algorithm = der(0x30, oid(OID_ECDSA_SHA256))
  var tbs = der(0x30
  , der(0xa0, integer(Buffer.from([2])))
  , integer(crypto.randomBytes(16))
  , algorithm
  , name([[OID_COMMON_NAME, 'STF remote debug']])
  , der(0x30, utcTime(new Date(now - DAY)), utcTime(new Date(now + 3650 * DAY)))
  , name(subject)
  , publicKey.export({type: 'spki', format: 'der'})
  )
  var signature = crypto.sign('sha256', tbs, {key: privateKey, dsaEncoding: 'der'})
  var cert = der(0x30, tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return '-----BEGIN CERTIFICATE-----\n' +
    cert.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n?$/, '\n') +
    '-----END CERTIFICATE-----\n'
}

// serverIdentity: a new P-256 key and its self-signed certificate, the TLS identity of a device unit; adb does not
// check it (there is nothing to check it against without `adb pair`), the connection is encrypted all the same
export function serverIdentity(): Promise<ServerIdentity> {
  return new Promise(function(resolve, reject) {
    crypto.generateKeyPair('ec', {namedCurve: 'prime256v1'}, function(err, publicKey, privateKey) {
      if (err) {
        reject(err)
        return
      }
      resolve({
        key: privateKey.export({type: 'pkcs8', format: 'pem'}) as string
      , cert: certificate(privateKey, [[OID_COMMON_NAME, 'STF remote debug']], publicKey)
      , privateKey: privateKey
      })
    })
  })
}

// #### The adb keys of the users

function base64url(n: bigint): string {
  var hex = n.toString(16)
  return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex').toString('base64url')
}

function fromBase64url(text: string): bigint {
  return BigInt('0x' + (Buffer.from(text, 'base64url').toString('hex') || '0'))
}

export interface RsaKey {
  n: bigint
  e: bigint
}

// rsaOfAdbKey <key>: the modulus and the exponent of a key parsed by adbkit
export function rsaOfAdbKey(key: ExtendedPublicKey): RsaKey {
  return {n: BigInt('0x' + key.n.toString(16)), e: BigInt('0x' + key.e.toString(16))}
}

// rsaOfCertificate <certificate>: the RSA key of the client certificate of adb, null for another kind of key
export function rsaOfCertificate(cert: crypto.X509Certificate): RsaKey | null {
  var key = cert.publicKey
  if (key.asymmetricKeyType !== 'rsa') {
    return null
  }
  var jwk = key.export({format: 'jwk'})
  if (!jwk.n || !jwk.e) {
    return null
  }
  return {n: fromBase64url(jwk.n), e: fromBase64url(jwk.e)}
}

// sameRsaKey <a> <b>
export function sameRsaKey(a: RsaKey, b: RsaKey): boolean {
  return a.n === b.n && a.e === b.e
}

// adbKeyIssuer <key>: the subject of the client CA list entry adbd sends for a key it knows: O=AdbKey-0 and
// CN=the SHA-256 of its DER SubjectPublicKeyInfo in upper case hex (adb's tls/adb_ca_list.cpp); the adb client
// picks the key of its own that matches, it uses its default key without a match
export function adbKeyIssuer(key: RsaKey): Array<[string, string]> {
  var spki = crypto.createPublicKey({
    key: {kty: 'RSA', n: base64url(key.n), e: base64url(key.e)}
  , format: 'jwk'
  }).export({type: 'spki', format: 'der'})
  return [
    [OID_ORGANIZATION, 'AdbKey-0']
  , [OID_COMMON_NAME, crypto.createHash('sha256').update(spki).digest('hex').toUpperCase()]
  ]
}

// caCertificate <identity> <key>: a certificate whose subject names the key in the client CA list
export function caCertificate(identity: ServerIdentity, key: RsaKey): string {
  var publicKey = crypto.createPublicKey(identity.privateKey)
  return certificate(identity.privateKey, adbKeyIssuer(key), publicKey)
}

// forgeLike <key>: the key in the shape lib/util/adbkeyutil.ts reads (the n and e of node-forge)
export function forgeLike(key: RsaKey) {
  function big(value: bigint) {
    return {
      toString: function(radix?: number) {
        return value.toString(radix)
      }
    , bitLength: function() {
        return value.toString(2).length
      }
    }
  }
  return {n: big(key.n), e: big(key.e)}
}

export default {
  A_CNXN
, A_STLS
, A_AUTH
, STLS_VERSION
, MAX_PAYLOAD
, CONNECT_TLS
, CONNECT_ALLOWLIST
, CONNECT_ALLOW
, CONNECT_PROXY_FROM
, connectSettings
, normalizeAddress
, inList
, isAllowed
, looksLikeProxyHeader
, parseProxyHeader
, readAdbPacket
, adbPacket
, swap32
, hasFeature
, serverIdentity
, rsaOfAdbKey
, rsaOfCertificate
, sameRsaKey
, adbKeyIssuer
, caCertificate
, forgeLike
}
