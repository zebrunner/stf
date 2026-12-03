/**
* Fork (Zebrunner): what the processor sends to the devices of a node, that node reads only
* (ZEBRUNNER.md#zeromq).
*
* The triproxy of the devices publishes the messages to the devices on one PUB socket, and a
* subscriber chooses its channels: a node that subscribes to every channel got the messages of the
* devices of the other nodes (the text a user types, the clipboard, the accounts, the remote debug).
* zeromq.js tells nothing of the subscriber of a channel, so the processor encrypts the messages to
* the channels of the devices of a node with the key of that node (lib/util/zebrunner-seal.ts), and
* the units of a node drop what they cannot decrypt.
*
* The channels of a device are its channel, the channel of the group of its owner and the one of its
* provider: their recipients are the nodes of the devices that have them, as the database has it
* (read every REFRESH_INTERVAL, at once after a change of this processor, and for a channel it does
* not know when older than MISS_REFRESH: another processor made the device ready). A message to such
* a channel goes:
* - encrypted once per node, when every device of the channel is bound to an active node with a
*   sealed registration (the node runs this image);
* - as it is, when a device of the channel is bound to a node of an earlier image (it cannot
*   decrypt; the units of this image take the messages that are not encrypted as well);
* - nowhere, when no device of the channel is bound to an active node.
* The messages to the other channels (all the devices, *ALL; a channel unknown to the database) go
* as they are. Until the database could be read once, only the messages to all the devices go.
**/

import Promise from 'bluebird'

import wireutil from '../../wire/util.js'
import zebrunnerSeal from '../../util/zebrunner-seal.js'
import {isBoundTo, type DeviceRoute, type NodeDocument} from '../../db/zebrunner-nodes.js'

export const REFRESH_INTERVAL = 2000
// a channel the table does not know reads it again first, when it is older than this (another
// processor made the device ready)
export const MISS_REFRESH = 500

export interface Recipient {
  // the label of the node
  node: string
  // it decrypts the messages (its registration was sealed)
  sealed: boolean
}

// the recipients of a reply to a unit that cannot decrypt: the message goes as it is
export const AS_THEY_ARE: Recipient[] = [{node: '', sealed: false}]

export interface RecipientsDb {
  loadNodes(): PromiseLike<NodeDocument[]>
  loadDeviceRoutes(): PromiseLike<DeviceRoute[]>
}

interface Log {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

interface Socket {
  send(message: Array<Buffer | string>): unknown
}

export interface RecipientsOptions {
  refreshInterval?: number
  now?: () => number
}

type Frame = Buffer | string

interface Table {
  // channel -> its recipients, an empty list for the channels of devices without a valid binding
  channels: Map<string, Recipient[]>
  // node -> its key of encryption
  keys: Map<string, Buffer>
}

function add(table: Map<string, Recipient[]>, channel: unknown, recipient: Recipient | null) {
  if (typeof channel !== 'string' || !channel || channel === wireutil.global) {
    return
  }
  var list = table.get(channel) || []
  if (recipient && !list.some(function(other) {
    return other.node === recipient.node && other.sealed === recipient.sealed
  })) {
    list.push(recipient)
  }
  table.set(channel, list)
}

// tableOf <nodes> <devices>: the recipients of the channels of the devices
export function tableOf(nodes: NodeDocument[], devices: DeviceRoute[]): Table {
  var byLabel = new Map(nodes.map(function(node) {
    return [node.label, node]
  }))
  var keys = new Map<string, Buffer>()
  var channels = new Map<string, Recipient[]>()
  nodes.forEach(function(node) {
    var nodeKeys = node.status === 'active' ? zebrunnerSeal.nodeKeys(node.tokenHash) : null
    if (nodeKeys) {
      keys.set(node.label, nodeKeys.encKey)
    }
  })
  devices.forEach(function(device) {
    var node = device.node ? byLabel.get(device.node) || null : null
    var recipient: Recipient | null = null
    if (isBoundTo(device, node)) {
      recipient = {node: node.label, sealed: Boolean(device.nodeSealed) && keys.has(node.label)}
    }
    add(channels, device.channel, recipient)
    add(channels, device.owner && device.owner.group, recipient)
    add(channels, device.provider && device.provider.channel, recipient)
  })
  return {channels: channels, keys: keys}
}

// framesFor <table> <channel> <data> [recipients]: the messages to send for a message to the
// channel: as it is, once encrypted per node, or none
export function framesFor(
  table: Table
, channel: Frame
, data: Frame
, recipients?: Recipient[] | null
): Frame[][] {
  var name = String(channel)
  var list = recipients || table.channels.get(name)
  if (!list) {
    return [[channel, data]]
  }
  if (list.some(function(recipient) {
    return !recipient.sealed || !table.keys.has(recipient.node)
  })) {
    return list.length ? [[channel, data]] : []
  }
  var seen = new Set<string>()
  return list
    .filter(function(recipient) {
      var first = !seen.has(recipient.node)
      seen.add(recipient.node)
      return first
    })
    .map(function(recipient) {
      return [
        channel
      , zebrunnerSeal.encrypt(recipient.node, table.keys.get(recipient.node)!, channel, data)
      ]
    })
}

export function createRecipients(db: RecipientsDb, log: Log, options: RecipientsOptions = {}) {
  var refreshInterval = options.refreshInterval || REFRESH_INTERVAL
  var now = options.now || Date.now
  var table: Table = {channels: new Map(), keys: new Map()}
  var loadedAt = -Infinity
  // +1 on every change (invalidate): a table read before a change is not the current one
  var generation = 0
  var loadedGeneration = -1
  var loading: Promise<Table> | null = null
  var loadingGeneration = -1
  var queue: Promise<void> = Promise.resolve()

  // load: the table read from the database, after the read that runs (it may be older than a
  // change)
  function load(): Promise<Table> {
    if (loading && loadingGeneration === generation) {
      return loading
    }
    var wanted = generation
    var started = now()
    var next: Promise<Table> = Promise.resolve(loading)
      .then(function() {
        return Promise.all([db.loadNodes(), db.loadDeviceRoutes()])
      })
      .then(function([nodes, devices]) {
        if (wanted >= loadedGeneration) {
          table = tableOf(nodes, devices)
          loadedGeneration = wanted
          loadedAt = started
        }
        return table
      })
      .catch(function(err: Error) {
        // the last table serves (it is read again for the next message)
        log.error('Unable to read the nodes of the devices', err.stack)
        return table
      })
      .finally(function() {
        if (loading === next) {
          loading = null
        }
      })
    loading = next
    loadingGeneration = wanted
    return next
  }

  // current: the table, read again first after a change (invalidate); one older than
  // refreshInterval serves while it is read again
  function current(): Promise<Table> | Table {
    if (loadedGeneration !== generation) {
      return load()
    }
    if (now() - loadedAt >= refreshInterval && !loading) {
      load()
    }
    return table
  }

  // resolve <channel> [recipients]: the table to send to the channel with
  function resolve(channel: string, recipients?: Recipient[] | null): Promise<Table> | Table {
    var known = current()
    if (recipients || channel === wireutil.global) {
      return known
    }
    return Promise.resolve(known).then(function(table) {
      return table.channels.has(channel) || now() - loadedAt < MISS_REFRESH ? table : load()
    })
  }

  // send <socket> <frames> [recipients]: the message to its channel, encrypted for the nodes of
  // its devices; the recipients when the processor knows them (a reply to a node). The messages go
  // in their order. Until the devices could be read once, only the messages to all the devices go
  function send(socket: Socket, frames: Frame[], recipients?: Recipient[] | null) {
    var channel = String(frames[0])
    queue = queue
      .then(function() {
        return resolve(channel, recipients)
      })
      .then(function(known) {
        if (loadedAt === -Infinity && channel !== wireutil.global) {
          log.error(
            'Dropped a message to channel "%s": the nodes of the devices are not known'
          , channel
          )
          return
        }
        framesFor(known, frames[0]!, frames[1]!, recipients).forEach(function(message) {
          socket.send(message.concat(frames.slice(2)))
        })
      })
      .catch(function(err: Error) {
        log.error('Unable to send a message to channel "%s"', String(frames[0]), err.stack)
      })
    return queue
  }

  // invalidate: the next message waits for the table read again (a device bound, ready, joined or
  // left a group)
  function invalidate() {
    generation++
  }

  return {
    invalidate
  , send
    // the messages sent so far are sent (tests)
  , drained: function() {
      return queue
    }
  }
}

export default {AS_THEY_ARE, MISS_REFRESH, REFRESH_INTERVAL, createRecipients, framesFor, tableOf}
