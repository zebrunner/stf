/**
* Fork (Zebrunner): the node binding of the devices (ZEBRUNNER.md#nodes-enrollment). A device unit
* of an enrolled node proves its registration (DevicePortsMessage of Android,
* InitializeIosDeviceState of iOS) with the token of the node: the processor binds the device to the
* node when the node is active, the proof is valid with its token and the host of the provider is
* the address of the node. Any other registration is rejected: the device gets no ports and no
* binding and is not made ready.
*
* A device bound to another active node keeps that binding: the registration of a node never takes
* (or clears) the device of another node while that node has it. The device moves to another node
* once its node revoked, or once it has been absent for REBIND_AFTER (unplugged there): the real node
* sends heartbeats, which make it present again, so a forged absence does not last that long.
*
* The sender of a message is the node whose seal it has (lib/util/zebrunner-seal.ts,
* lib/units/processor/zebrunner-senders.ts): a registration sealed by its own node binds the device
* "sealed", and the messages of a device bound sealed are taken from that node only.
**/

import Promise from 'bluebird'

import zebrunnerNodes from '../../util/zebrunner-nodes.js'
import {isBoundTo, type NodeBinding, type NodeDocument} from '../../db/zebrunner-nodes.js'

export interface Registration {
  serial: string
  screenPort: number
  connectPort: number
  node?: string | null
  nodeProof?: string | null
  providerHost?: string | null
}

// Who sent a message to the processor: a node (its seal), the server units (their seal, or no seal
// when the processor has no key: no CURVE, no security at all), or a unit without a seal while the
// processor checks the seals (the units of a node of an earlier image)
export type Sender =
  {kind: 'node', label: string} |
  {kind: 'server'} |
  {kind: 'unsealed'}

// sentByBoundNode <sender> <binding>: whether the sender may speak for a device of the binding: its
// node, the server units, or a unit without a seal for a device whose binding was not sealed (its
// node runs an earlier image)
export function sentByBoundNode(
  sender: Sender | null | undefined
, binding: {node?: string | null, nodeSealed?: boolean | null}
): boolean {
  if (!sender || sender.kind === 'server') {
    return true
  }
  if (sender.kind === 'node') {
    return binding.node === sender.label
  }
  return !binding.nodeSealed
}

// rejected: the device gets no binding (a binding it had is cleared); kept: the registration is
// refused and the device keeps the binding of its node
export type Decision =
  {result: 'bound', binding: NodeBinding} |
  {result: 'rejected', reason: string} |
  {result: 'kept', reason: string}

// how long a device bound to an active node is absent before another node can take it
export const REBIND_AFTER = 60 * 1000

export interface NodeBinderDb {
  loadNode(label: string): PromiseLike<NodeDocument | null>
  loadDeviceBySerial(serial: string): PromiseLike<{
    node?: string | null
    nodeGeneration?: number | null
    nodeSealed?: boolean | null
    present?: boolean | null
    presenceChangedAt?: Date | string | number | null
  } | null>
}

interface Log {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

// decide <registration> <node of its label>: the binding of the device, or why it is rejected
export function decide(registration: Registration, node: NodeDocument | null): Decision {
  var providerHost = registration.providerHost || ''
  var reason: string
  if (!registration.node) {
    reason = 'no node proof (STF_NODE_TOKEN of the device container)'
  }
  else if (!node || node.label !== registration.node) {
    reason = 'unknown node'
  }
  else if (node.status !== 'active') {
    reason = 'revoked node'
  }
  else if (!zebrunnerNodes.sameAddress(providerHost, node.address)) {
    reason = 'the host of the provider (STF_PROVIDER_HOST) is not the address of the node'
  }
  else if (!zebrunnerNodes.verifyNodeProof(node.tokenHash, registration.nodeProof, {
    serial: registration.serial
  , providerHost: providerHost
  , screenPort: registration.screenPort
  , connectPort: registration.connectPort
  })) {
    reason = 'invalid node proof (not the current token of the node)'
  }
  else {
    return {
      result: 'bound'
    , binding: {node: node.label, nodeGeneration: node.generation, nodeSealed: false}
    }
  }
  return {result: 'rejected', reason: reason}
}

// heldElsewhere <registration> <device> <its node> [now, ms]: why the device stays with the node it is
// bound to, null when the registration may take it (no binding, the same node, a node that is not
// active any more, or a device absent for REBIND_AFTER)
export function heldElsewhere(
  registration: {node?: string | null}
, device: {
    node?: string | null
    nodeGeneration?: number | null
    present?: boolean | null
    presenceChangedAt?: Date | string | number | null
  } | null
, current: NodeDocument | null
, now: number = Date.now()
): string | null {
  if (!device || !device.node || device.node === registration.node || !isBoundTo(device, current)) {
    return null
  }
  var changed = device.presenceChangedAt ? new Date(device.presenceChangedAt).getTime() : NaN
  if (device.present === false && changed <= now - REBIND_AFTER) {
    return null
  }
  return `the device is bound to the active node "${device.node}"`
}

// The node a registration claims, for the diagnostics of that node: a label, else null
export function claimOf(registration: {node?: string | null}): string | null {
  return zebrunnerNodes.isLabel(registration.node) ? registration.node : null
}

type Handler<M extends {serial: string}> =
  (channel: string | Buffer, message: M, data: Buffer) => void

// a handler of whenAccepted gets the sender of the message as well
type AcceptedHandler<M extends {serial: string}> =
  (channel: string | Buffer, message: M, data: Buffer, sender: Sender | null) => void

export interface BinderOptions {
  // how long a ready device this processor did not register waits for its binding in the database
  // (another processor checks its registration), and how often it looks
  bindingWait?: number
  bindingPoll?: number
  // the sender of the message being handled (lib/units/processor/zebrunner-senders.ts)
  sender?: () => Sender | null
}

export function createNodeBinder(db: NodeBinderDb, log: Log, options: BinderOptions = {}) {
  var bindingWait = typeof options.bindingWait === 'number' ? options.bindingWait : 10000
  var bindingPoll = options.bindingPoll || 200
  var currentSender = options.sender || function() {
    return null
  }
  var pending = new Map<string, Promise<Decision>>()
  // the binding of the last decision of every device registered with this processor, null when it
  // was rejected
  var bound = new Map<string, NodeBinding | null>()

  // held <registration>: why the device stays with another node, null when it does not
  function held(registration: Registration): Promise<string | null> {
    return Promise.resolve(db.loadDeviceBySerial(registration.serial)).then(function(device) {
      if (!device || !device.node || device.node === registration.node) {
        return null
      }
      return Promise.resolve(db.loadNode(device.node)).then(function(current) {
        return heldElsewhere(registration, device, current)
      })
    })
  }

  // bind <registration> [sender]: the decision for the registration of a device, never fails
  // (rejected on an error); the binding is sealed when its own node sealed the registration
  function bind(
    registration: Registration
  , sender: Sender | null = currentSender()
  ): Promise<Decision> {
    var serial = registration.serial
    var sealed = Boolean(sender && sender.kind === 'node' && sender.label === registration.node)
    var decision = held(registration)
      .then(function(reason): Decision | Promise<Decision> {
        if (reason) {
          return {result: 'kept', reason: reason}
        }
        return Promise.resolve(registration.node ? db.loadNode(registration.node) : null)
          .then(function(node): Decision {
            var result = decide(registration, node)
            return result.result === 'bound' ?
              {result: 'bound', binding: Object.assign({}, result.binding, {nodeSealed: sealed})} :
              result
          })
      })
      .catch(function(err: Error): Decision {
        log.error('Unable to check the node of device "%s"', serial, err.stack)
        return {result: 'rejected', reason: 'the node could not be checked'}
      })
      .then(function(result) {
        // a refused claim says nothing about the binding of the device: its node keeps it
        if (result.result === 'kept') {
          bound.delete(serial)
        }
        else {
          bound.set(serial, result.result === 'bound' ? result.binding : null)
        }
        if (result.result !== 'bound') {
          log.warn(
            'Rejected the registration of device "%s" from "%s" (node "%s"): %s'
          , serial
          , registration.providerHost || ''
          , claimOf(registration) || ''
          , result.reason
          )
        }
        if (pending.get(serial) === decision) {
          pending.delete(serial)
        }
        return result
      })
    pending.set(serial, decision)
    return decision
  }

  function boundInDatabase(serial: string): Promise<NodeBinding | null> {
    return Promise.resolve(db.loadDeviceBySerial(serial))
      .then(function(device) {
        if (!device || !device.node) {
          return null
        }
        return Promise.resolve(db.loadNode(device.node)).then(function(node) {
          return isBoundTo(device, node) ? {
            node: device.node!
          , nodeGeneration: device.nodeGeneration!
          , nodeSealed: Boolean(device.nodeSealed)
          } : null
        })
      })
  }

  // waitForBinding <serial> <deadline>: the valid binding of the device in the database before the
  // deadline, null without one
  function waitForBinding(serial: string, deadline: number): Promise<NodeBinding | null> {
    return boundInDatabase(serial).then(function(ok): Promise<NodeBinding | null> | NodeBinding |
      null {
      if (ok || Date.now() + bindingPoll > deadline) {
        return ok
      }
      return Promise.delay(bindingPoll).then(function() {
        return waitForBinding(serial, deadline)
      })
    })
  }

  // binding <serial>: the binding of the device to an active node, after the check of its last
  // registration, null without one. A device this processor did not register is checked in the
  // database: another processor got its registration (the dealer of the triproxy shares the
  // messages between the processors) and writes its binding a moment later, or this processor
  // restarted
  function binding(serial: string): Promise<NodeBinding | null> {
    return Promise.resolve(pending.get(serial)).then(function() {
      if (bound.has(serial)) {
        return bound.get(serial)!
      }
      return waitForBinding(serial, Date.now() + bindingWait)
        .catch(function(err: Error) {
          log.error('Unable to check the node of device "%s"', serial, err.stack)
          return null
        })
    })
  }

  // accepted <serial>: whether the device is bound to an active node
  function accepted(serial: string): Promise<boolean> {
    return binding(serial).then(Boolean)
  }

  // whenAccepted <handler>: the handler of a message of a device, not called for a device that is
  // not bound to an active node, nor for the message of another node than the one of the device
  function whenAccepted<M extends {serial: string}>(handler: AcceptedHandler<M>): Handler<M> {
    return function(channel, message, data) {
      var sender = currentSender()
      binding(message.serial).then(function(result) {
        if (result && sentByBoundNode(sender, result)) {
          handler(channel, message, data, sender)
          return
        }
        log.warn(
          'Device "%s" is not made ready: %s'
        , message.serial
        , result ? 'the message is not of its node' : 'it is not bound to an active node'
        )
      })
    }
  }

  return {accepted, bind, binding, whenAccepted}
}

export default {REBIND_AFTER, claimOf, createNodeBinder, decide, heldElsewhere, sentByBoundNode}
