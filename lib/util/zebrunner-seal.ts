/**
* Fork (Zebrunner): who sent a ZeroMQ message, and who can read it (ZEBRUNNER.md#zeromq).
*
* The PULL socket of the triproxy of the devices takes the messages of every node and of the server
* units, the PUB socket sends to every subscriber what it subscribed to; zeromq.js tells neither who
* pushed a message nor who subscribed to a channel (no ZAP User-Id of a message, no pipe of a
* subscription). So the messages themselves say it:
*
* - seal: a unit pushes every message with one more frame, `mcs1.<label>.<mac>`, the base64url
*   HMAC-SHA256 of the frames: a unit of a node (STF_NODE_TOKEN) with the key of its token, a server
*   unit (STF_ZMQ_CURVE_SECRET_KEY, no node token) with the key of the server units, label `@`. The
*   processor knows the hash of every node token (the key of the node proof): it checks the seal and
*   acts on the devices bound to that node only (lib/units/processor/zebrunner-senders.ts). An
*   earlier processor ignores the frame.
* - encryption: the processor encrypts what it sends to the channels of the devices of a node
*   (AES-256-GCM with the key of the token of the node), the units of that node decrypt it and drop
*   what is encrypted for another node: a node that subscribes to every channel reads the messages of
*   its own devices only (lib/units/processor/zebrunner-recipients.ts).
*
* No key is the token hash itself: each use has its own key, derived from it. The messages cannot be
* replayed by a node: CURVE encrypts them on their way, a node sees neither the messages of another
* node nor the ones of the server units.
**/

import crypto from 'crypto'

import zebrunnerNodes from './zebrunner-nodes.js'

export const SEAL_PREFIX = 'mcs1'
// the label of the seal of the server units: not a label of a node
export const SERVER_LABEL = '@'
const SEAL = /^mcs1\.(@|[a-z0-9][a-z0-9-]{0,39})\.([A-Za-z0-9_-]{43})$/
const KEY = /^[0-9a-f]{64}$/i
const HASH = /^[0-9a-f]{64}$/

// The data of a message encrypted for a node: MAGIC, the length of the label, the label, the nonce,
// the tag, the encrypted data. A wire envelope never starts with MAGIC (its first byte is a field
// tag of protobuf, 0x08 or 0x12)
export const MAGIC = Buffer.from('MCE1')
const NONCE_LENGTH = 12
const TAG_LENGTH = 16
const ZMQ_SNDMORE = 2

export type Frame = Buffer | string
type Frames = Frame[]

export interface NodeSigner {
  kind: 'node'
  label: string
  macKey: Buffer
  encKey: Buffer
}

export interface ServerSigner {
  kind: 'server'
  label: typeof SERVER_LABEL
  macKey: Buffer
}

export type Signer = NodeSigner | ServerSigner

function derive(secret: Buffer, use: string): Buffer {
  return crypto.createHmac('sha256', secret).update(use).digest()
}

// The keys of a node from the hash of its token (the processor) or from its token (the node)
export function nodeKeys(tokenHash: string): {macKey: Buffer, encKey: Buffer} | null {
  if (typeof tokenHash !== 'string' || !HASH.test(tokenHash)) {
    return null
  }
  var secret = Buffer.from(tokenHash, 'hex')
  return {
    macKey: derive(secret, 'stf zeromq seal v1')
  , encKey: derive(secret, 'stf zeromq encryption v1')
  }
}

// The key of the seals of the server units, from STF_ZMQ_CURVE_SECRET_KEY
export function serverKey(curveSecretKey: string | null | undefined): Buffer | null {
  if (typeof curveSecretKey !== 'string' || !KEY.test(curveSecretKey)) {
    return null
  }
  return derive(Buffer.from(curveSecretKey, 'hex'), 'stf zeromq server seal v1')
}

export function nodeSigner(token: string | null | undefined): NodeSigner | null {
  var label = zebrunnerNodes.tokenLabel(token)
  var keys = label ? nodeKeys(zebrunnerNodes.sha256(token as string)) : null
  if (!label || !keys) {
    return null
  }
  return {kind: 'node', label: label, macKey: keys.macKey, encKey: keys.encKey}
}

// signerOf <env>: the unit of a node with its token, a server unit with the key of the server units,
// null without either (no CURVE: the sockets have no security at all)
export function signerOf(env: NodeJS.ProcessEnv = process.env): Signer | null {
  var node = nodeSigner(env.STF_NODE_TOKEN)
  if (node) {
    return node
  }
  if (env.STF_NODE_TOKEN) {
    // a node with a malformed token: no seal, the processor refuses its devices anyway
    return null
  }
  var key = serverKey(env.STF_ZMQ_CURVE_SECRET_KEY)
  return key ? {kind: 'server', label: SERVER_LABEL, macKey: key} : null
}

function buffer(frame: Frame): Buffer {
  return Buffer.isBuffer(frame) ? frame : Buffer.from(String(frame))
}

function mac(key: Buffer, label: string, frames: Frames): Buffer {
  var hmac = crypto.createHmac('sha256', key)
  hmac.update(`${SEAL_PREFIX}\0${label}\0`)
  frames.forEach(function(frame) {
    var data = buffer(frame)
    var length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    hmac.update(length)
    hmac.update(data)
  })
  return hmac.digest()
}

// seal <signer> <frames>: the frame of the seal of the frames
export function seal(signer: Signer, frames: Frames): Buffer {
  var digest = mac(signer.macKey, signer.label, frames).toString('base64url')
  return Buffer.from(`${SEAL_PREFIX}.${signer.label}.${digest}`)
}

export interface ParsedSeal {
  // SERVER_LABEL for the server units
  label: string
  mac: Buffer
}

export function parseSeal(frame: Frame | null | undefined): ParsedSeal | null {
  if (frame === null || typeof frame === 'undefined') {
    return null
  }
  var text = buffer(frame)
  if (text.length > 128) {
    return null
  }
  var match = SEAL.exec(text.toString())
  return match ? {label: match[1]!, mac: Buffer.from(match[2]!, 'base64url')} : null
}

// verifySeal <key> <seal> <frames>: whether the seal of the frames was made with the key
export function verifySeal(key: Buffer, parsed: ParsedSeal, frames: Frames): boolean {
  var expected = mac(key, parsed.label, frames)
  return parsed.mac.length === expected.length && crypto.timingSafeEqual(parsed.mac, expected)
}

function aad(label: string, channel: Frame): Buffer {
  return Buffer.concat([Buffer.from(`mce1\0${label}\0`), buffer(channel)])
}

// encrypt <label> <encKey> <channel> <data>: the data of a message to the channel, readable by the
// node of the label only
export function encrypt(label: string, encKey: Buffer, channel: Frame, data: Frame): Buffer {
  var nonce = crypto.randomBytes(NONCE_LENGTH)
  var cipher = crypto.createCipheriv('aes-256-gcm', encKey, nonce)
  cipher.setAAD(aad(label, channel))
  var encrypted = Buffer.concat([cipher.update(buffer(data)), cipher.final()])
  var name = Buffer.from(label)
  return Buffer.concat([
    MAGIC
  , Buffer.from([name.length])
  , name
  , nonce
  , cipher.getAuthTag()
  , encrypted
  ])
}

export function isEncrypted(data: Frame | null | undefined): data is Buffer {
  return Buffer.isBuffer(data) && data.length > MAGIC.length &&
    data.subarray(0, MAGIC.length).equals(MAGIC)
}

// The label a message is encrypted for, null when it is not one
export function encryptedFor(data: Frame | null | undefined): string | null {
  if (!isEncrypted(data)) {
    return null
  }
  var length = data[MAGIC.length]!
  var start = MAGIC.length + 1
  return data.length >= start + length + NONCE_LENGTH + TAG_LENGTH ?
    data.subarray(start, start + length).toString() :
    null
}

// decrypt <signer> <channel> <data>: the data of a message encrypted for the node of the signer,
// null for a message of another node, or one that is not intact
export function decrypt(signer: NodeSigner, channel: Frame, data: Buffer): Buffer | null {
  if (encryptedFor(data) !== signer.label) {
    return null
  }
  var start = MAGIC.length + 1 + Buffer.byteLength(signer.label)
  var nonce = data.subarray(start, start + NONCE_LENGTH)
  var tag = data.subarray(start + NONCE_LENGTH, start + NONCE_LENGTH + TAG_LENGTH)
  try {
    var decipher = crypto.createDecipheriv('aes-256-gcm', signer.encKey, nonce)
    decipher.setAAD(aad(signer.label, channel))
    decipher.setAuthTag(tag)
    return Buffer.concat([
      decipher.update(data.subarray(start + NONCE_LENGTH + TAG_LENGTH))
    , decipher.final()
    ])
  }
  catch (err) {
    return null
  }
}

// The part of a compat socket of zeromq this module wraps
interface WrappableSocket {
  send(message: unknown, flags?: number | null, callback?: unknown): unknown
  emit(event: string | symbol, ...args: unknown[]): boolean
}

// wrap <type> <socket> [signer]: the socket of zmqutil with the seal of what it pushes (a node and
// the server units), and, for a node, what it receives decrypted (the messages encrypted for another
// node are dropped)
export function wrap<S>(type: string, sock: S, signer: Signer | null = signerOf()): S {
  if (!signer) {
    return sock
  }
  var socket = sock as unknown as WrappableSocket
  if (type === 'push') {
    var send = socket.send
    socket.send = function(message: unknown, flags?: number | null, callback?: unknown) {
      // a multipart message of several sends is not sealed (none of the units sends one)
      var sealed = Array.isArray(message) && !((flags || 0) & ZMQ_SNDMORE) ?
        message.concat([seal(signer, message as Frames)]) :
        message
      return send.call(socket, sealed, flags, callback)
    }
  }
  else if (type === 'sub' && signer.kind === 'node') {
    var emit = socket.emit
    socket.emit = function(event: string | symbol, ...args: unknown[]) {
      var frames = args
      if (event === 'message' && isEncrypted(args[1] as Frame)) {
        var data = decrypt(signer, args[0] as Frame, args[1] as Buffer)
        if (!data) {
          // a message of a device of another node: this node cannot read it
          return false
        }
        frames = [args[0], data].concat(args.slice(2))
      }
      return emit.apply(socket, ([event] as unknown[]).concat(frames) as [string, ...unknown[]])
    }
  }
  return sock
}

export default {
  MAGIC
, SERVER_LABEL
, decrypt
, encrypt
, encryptedFor
, isEncrypted
, nodeKeys
, nodeSigner
, parseSeal
, seal
, serverKey
, signerOf
, verifySeal
, wrap
}
