/**
* Fork (Zebrunner): a node acts on its own devices only (ZEBRUNNER.md#zeromq).
*
* The processor gets the messages of every node and of the server units from one socket, and the
* sender chose their serial and their channel: without a check, a node could take the devices of
* another node for an account (JoinGroupMessage), have them join one (the ADB key of an account),
* make them ready on a channel of its choice, or change their state. So every message has the seal
* of its sender (lib/util/zebrunner-seal.ts), and the guard, before the handlers of the processor:
*
* - takes a message whose seal is not valid (an unknown, revoked or rotated node) as one without a
*   seal: that is what anyone could send;
* - takes the messages of the server units only (the changes of the users, the groups and the
*   devices the API and the groups engine send) from the server units;
* - takes a registration of a node only for its own label (the node proof still decides);
* - takes the messages of a device that set or use its owner (JoinGroupMessage and the automatic
*   joins of an ADB key or a VNC response) from the node the device is bound to only;
* - takes the other messages of a device unless the device is bound to another active node (a
*   device that is not bound yet, or unplugged there for REBIND_AFTER, can register with a node).
*
* A unit without a seal while the processor checks the seals (it has STF_ZMQ_CURVE_SECRET_KEY) is a
* unit of a node of an earlier image: it is taken for the devices whose binding was not sealed only
* (their node runs that image), the devices of the nodes that seal are out of its reach. Without the
* key (no CURVE: anyone who reaches the triproxies is the server) a message without a seal is of the
* server units, as before.
*
* The messages of a sender are handled in their order (a database lookup delays the later ones of
* that sender only); the bindings and the nodes are cached for CACHE_TTL, a refusal is checked again
* against the database first.
**/

import Promise from 'bluebird'

import wire from '../../wire/index.js'
import zebrunnerSeal from '../../util/zebrunner-seal.js'
import {isBoundTo, type NodeDocument} from '../../db/zebrunner-nodes.js'
import {heldElsewhere, sentByBoundNode, type Sender} from './zebrunner-nodes.js'

export type {Sender}

export const CACHE_TTL = 2000
// a seal that does not verify with the cached node is checked again with the database, not more
// often than this
const RELOAD_AFTER = 1000
// a refused message is logged once in this time per sender, device and type
const REFUSED_LOG_INTERVAL = 60 * 1000

var types = wire.MessageType as unknown as Record<string, number>

function codes(names: string[]): Set<number> {
  return new Set(names.map(function(name) {
    var code = types[name]
    if (typeof code !== 'number') {
      throw new Error(`Unknown message type ${name}`)
    }
    return code
  }))
}

// sent by the API and the groups engine, for the units of the users
export const SERVER_ONLY = codes([
  'UpdateAccessTokenMessage'
, 'DeleteUserMessage'
, 'DeviceChangeMessage'
, 'UserChangeMessage'
, 'GroupChangeMessage'
, 'DeviceGroupChangeMessage'
, 'GroupUserChangeMessage'
])

// the registrations, checked by their node proof (lib/units/processor/zebrunner-nodes.ts)
export const REGISTRATIONS = codes(['DevicePortsMessage', 'InitializeIosDeviceState'])

// set or use the owner of the device: from the node of the device only
export const OWNER_MESSAGES = codes([
  'JoinGroupMessage'
, 'JoinGroupByAdbFingerprintMessage'
, 'JoinGroupByVncAuthResponseMessage'
])

// the messages of a device whose serial is in `id`
const ID_SERIAL = codes(['SdkIosVersion', 'BatteryIosEvent'])

export interface DeviceState {
  node?: string | null
  nodeGeneration?: number | null
  nodeSealed?: boolean | null
  present?: boolean | null
  presenceChangedAt?: Date | string | number | null
}

export interface SendersDb {
  loadNode(label: string): PromiseLike<NodeDocument | null>
  loadDeviceBySerial(serial: string): PromiseLike<DeviceState | null>
}

interface Log {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface Envelope {
  type: number
  message: Buffer | Uint8Array
}

export interface GuardOptions {
  // the key of the seals of the server units (STF_ZMQ_CURVE_SECRET_KEY), null without CURVE
  serverKey: Buffer | null
  cacheTtl?: number
  now?: () => number
  // called for a message the guard drops
  refused?: (refusal: Refusal) => void
}

export interface Refusal {
  type: number
  channel: Buffer | string
  message: Record<string, unknown> | null
  sender: Sender | null
  reason: string
}

type Inner = (channel: Buffer | string, data: Buffer) => void

interface Cached<T> {
  value: Promise<T>
  at: number
}

// The serial of the device a message is about, null for a message of no device
export function serialOf(type: number, message: Record<string, unknown> | null): string | null {
  if (!message) {
    return null
  }
  var serial = ID_SERIAL.has(type) ? message.id : message.serial
  return typeof serial === 'string' && serial ? serial : null
}

function decodeMessage(envelope: Envelope): Record<string, unknown> | null {
  var name = (wire.ReverseMessageType as unknown as Record<number, string>)[envelope.type]
  var Message = name ?
    (wire as unknown as Record<string, {decode(data: Buffer | Uint8Array): unknown}>)[name] :
    null
  if (!Message || typeof Message.decode !== 'function') {
    return null
  }
  return Message.decode(envelope.message) as Record<string, unknown>
}

function describe(sender: Sender | null): string {
  if (!sender) {
    return 'a sender with an invalid seal'
  }
  if (sender.kind === 'node') {
    return `node "${sender.label}"`
  }
  return sender.kind === 'server' ? 'the server units' : 'a unit without a seal'
}

export function createSenderGuard(db: SendersDb, log: Log, options: GuardOptions) {
  var cacheTtl = typeof options.cacheTtl === 'number' ? options.cacheTtl : CACHE_TTL
  var now = options.now || Date.now
  var nodes = new Map<string, Cached<NodeDocument | null>>()
  var devices = new Map<string, Cached<DeviceState | null>>()
  var queues = new Map<string, Promise<void>>()
  var refusedLogged = new Map<string, number>()
  var current: Sender | null = null

  function cached<T>(
    cache: Map<string, Cached<T>>
  , key: string
  , load: () => PromiseLike<T>
  , fresh: boolean
  ): Promise<T> {
    var entry = cache.get(key)
    if (!fresh && entry && now() - entry.at < cacheTtl) {
      return entry.value
    }
    if (cache.size > 10000) {
      cache.clear()
    }
    var value = Promise.resolve(load())
    var next = {value: value, at: now()}
    cache.set(key, next)
    value.catch(function() {
      if (cache.get(key) === next) {
        cache.delete(key)
      }
    })
    return value
  }

  function node(label: string, fresh = false) {
    return cached(nodes, label, function() {
      return db.loadNode(label)
    }, fresh)
  }

  function device(serial: string, fresh = false) {
    return cached(devices, serial, function() {
      return db.loadDeviceBySerial(serial)
    }, fresh)
  }

  // the sender of a message without a seal: a unit of a node of an earlier image, or anyone without
  // CURVE (the server units then, as before)
  function unsealed(): Sender {
    return options.serverKey ? {kind: 'unsealed'} : {kind: 'server'}
  }

  // A seal that is not valid (an unknown, revoked or rotated node, a unit of a node without its
  // token) is no better than none: the message is taken as one without a seal, and logged
  function logInvalidSeal(sealFrame: unknown, serial: string | null) {
    var parsed = zebrunnerSeal.parseSeal(sealFrame as Buffer | string | null | undefined)
    var label = parsed ? parsed.label : ''
    var key = `invalid|${label}`
    var at = now()
    if ((refusedLogged.get(key) || -Infinity) > at - REFUSED_LOG_INTERVAL) {
      return
    }
    refusedLogged.set(key, at)
    log.warn(
      'The seal "%s" of a message of device "%s" is not valid (an unknown, revoked or rotated ' +
      'node, or a unit of a node without STF_NODE_TOKEN): taken as a message without a seal'
    , label === zebrunnerSeal.SERVER_LABEL ? 'of the server units' : label
    , serial || ''
    )
  }

  // sender <frames> <seal>: who sent the message, null for a seal that is not valid
  function sender(frames: Array<Buffer | string>, sealFrame: unknown): Promise<Sender | null> {
    var parsed = zebrunnerSeal.parseSeal(sealFrame as Buffer | string | null | undefined)
    if (sealFrame === null || typeof sealFrame === 'undefined') {
      return Promise.resolve(unsealed())
    }
    if (!parsed) {
      return Promise.resolve(null)
    }
    if (parsed.label === zebrunnerSeal.SERVER_LABEL) {
      if (!options.serverKey) {
        // no key to check it with: no CURVE, the triproxies let anyone in
        return Promise.resolve<Sender>({kind: 'server'})
      }
      return Promise.resolve<Sender | null>(
        zebrunnerSeal.verifySeal(options.serverKey, parsed, frames) ? {kind: 'server'} : null
      )
    }
    var verify = function(doc: NodeDocument | null): Sender | null {
      var keys = doc && doc.status === 'active' ? zebrunnerSeal.nodeKeys(doc.tokenHash) : null
      return keys && zebrunnerSeal.verifySeal(keys.macKey, parsed!, frames) ?
        {kind: 'node', label: parsed!.label} :
        null
    }
    return node(parsed.label).then(function(doc) {
      var result = verify(doc)
      var entry = nodes.get(parsed!.label)
      // enrolled again or activated since it was cached
      if (!result && entry && now() - entry.at >= RELOAD_AFTER) {
        return node(parsed!.label, true).then(verify)
      }
      return result
    })
  }

  // reason <sender> <type> <message> [fresh]: why the message is refused, null when it is taken
  function reason(
    from: Sender
  , type: number
  , message: Record<string, unknown> | null
  , fresh = false
  ): Promise<string | null> {
    if (SERVER_ONLY.has(type)) {
      return Promise.resolve(from.kind === 'server' ? null : 'a message of the server units only')
    }
    if (from.kind === 'server') {
      return Promise.resolve(null)
    }
    var serial = serialOf(type, message)
    if (!serial) {
      return Promise.resolve(null)
    }
    if (REGISTRATIONS.has(type)) {
      return Promise.resolve(from.kind === 'node' && message!.node !== from.label ?
        `a registration for the node "${String(message!.node)}"` :
        null)
    }
    return device(serial, fresh).then(function(state) {
      return Promise.resolve(state && state.node ? node(state.node, fresh) : null)
        .then(function(boundTo) {
          if (OWNER_MESSAGES.has(type)) {
            if (!state || !isBoundTo(state, boundTo)) {
              return 'the device is not bound to an active node'
            }
            return sentByBoundNode(from, state) ?
              null :
              `the device is bound to the node "${state.node}"`
          }
          var held = heldElsewhere(
            {node: from.kind === 'node' ? from.label : null}
          , state
          , boundTo
          , now()
          )
          if (!held || (from.kind === 'unsealed' && !state!.nodeSealed)) {
            return null
          }
          return held
        })
    })
  }

  // check <sender> <type> <message>: why the message is refused, checked again with the database
  // before it is refused
  function check(from: Sender, type: number, message: Record<string, unknown> | null) {
    return reason(from, type, message).then(function(result) {
      return result === null ? null : reason(from, type, message, true)
    })
  }

  function logRefused(refusal: Refusal, serial: string | null) {
    var key = `${describe(refusal.sender)}|${serial || ''}|${refusal.type}`
    var at = now()
    if ((refusedLogged.get(key) || -Infinity) > at - REFUSED_LOG_INTERVAL) {
      return
    }
    if (refusedLogged.size > 1000) {
      refusedLogged.clear()
    }
    refusedLogged.set(key, at)
    log.warn(
      'Dropped the %s of device "%s" from %s: %s'
    , (wire.ReverseMessageType as unknown as Record<number, string>)[refusal.type] || refusal.type
    , serial || ''
    , describe(refusal.sender)
    , refusal.reason
    )
  }

  function dispatch(inner: Inner, from: Sender | null, channel: Buffer | string, data: Buffer) {
    current = from
    try {
      inner(channel, data)
    }
    finally {
      current = null
    }
  }

  // handle <inner> <channel> <data> <seal>: the message to the handler when it is taken
  function handle(inner: Inner, channel: Buffer | string, data: Buffer, sealFrame: unknown) {
    var envelope: Envelope, message: Record<string, unknown> | null
    try {
      envelope = wire.Envelope.decode(data) as unknown as Envelope
      message = decodeMessage(envelope)
    }
    catch (err) {
      // malformed: the router logs and drops it
      return Promise.resolve(dispatch(inner, null, channel, data))
    }
    return sender([channel, data], sealFrame)
      .then(function(sealed): Promise<{from: Sender, reason: string} | null> {
        var from = sealed || unsealed()
        if (!sealed) {
          logInvalidSeal(sealFrame, serialOf(envelope.type, message))
        }
        return check(from, envelope.type, message).then(function(result) {
          if (result === null) {
            dispatch(inner, from, channel, data)
            return null
          }
          return {from: from, reason: result}
        })
      })
      .then(function(result) {
        if (!result) {
          return
        }
        var refusal: Refusal = {
          type: envelope.type
        , channel: channel
        , message: message
        , sender: result.from
        , reason: result.reason
        }
        logRefused(refusal, serialOf(envelope.type, message))
        if (options.refused) {
          options.refused(refusal)
        }
      })
  }

  // handler <inner>: the handler of the socket of the devices (channel, data, seal): the messages a
  // sender may send go to the inner handler (the router), each sender in its order
  function handler(inner: Inner) {
    return function(channel: Buffer | string, data: Buffer, sealFrame?: unknown) {
      var parsed = zebrunnerSeal.parseSeal(sealFrame as Buffer | string | null | undefined)
      var key = parsed ? parsed.label : ''
      var previous = queues.get(key) || Promise.resolve()
      var next: Promise<void> = previous
        .then(function() {
          return handle(inner, channel, data, sealFrame)
        })
        .catch(function(err: Error) {
          log.error('Unable to check the sender of a message', err.stack)
        })
        .finally(function() {
          if (queues.get(key) === next) {
            queues.delete(key)
          }
        })
      queues.set(key, next)
    }
  }

  // drained: the messages received so far are handled (tests)
  function drained(): Promise<void> {
    return Promise.all(Array.from(queues.values())).then(function(): Promise<void> {
      return queues.size ? drained() : Promise.resolve()
    })
  }

  // forget <serial>: the cached state of a device is read again (its binding or owner changed)
  function forget(serial: string) {
    devices.delete(serial)
  }

  return {
    // the sender of the message the inner handler is called with, null outside of that call
    current: function(): Sender | null {
      return current
    }
  , drained
  , forget
  , handler
  }
}

export default {CACHE_TTL, OWNER_MESSAGES, REGISTRATIONS, SERVER_ONLY, createSenderGuard, serialOf}
