/**
* Fork (Zebrunner): CURVE security of the ZeroMQ sockets (http://curvezmq.org). The messages of the
* units and of the device providers are encrypted, and the triproxies accept only the clients whose
* keys they know.
*
* The keys are hex strings of 32 bytes (64 characters), `stf curve-keygen` prints them:
* - STF_ZMQ_CURVE_SERVER_SECRET_KEY: the bound tcp sockets (the triproxies) are CURVE servers with
*   this key. A ZAP handler (RFC 27) lets in only the key of the unit itself (the server units,
*   STF_ZMQ_CURVE_SECRET_KEY) and the keys of the active enrolled nodes; without the handler libzmq
*   refuses every client (ZAP_ENFORCE_DOMAIN), it does not let them in.
* - STF_ZMQ_CURVE_SERVER_PUBLIC_KEY and STF_ZMQ_CURVE_SECRET_KEY: the connecting tcp sockets are
*   CURVE clients of that server with this secret key; its public key is derived from it. A client
*   logs the refusal of its key: libzmq does not connect a refused socket again, the refusal is the
*   only trace of it on this side.
* Without these variables the sockets have no security, as in upstream.
*
* The keys of the enrolled nodes (ZEBRUNNER.md#nodes-enrollment) come from the API unit of
* STF_NODES_API_URL (lib/util/zebrunner-nodes-client.ts): the keys of the active nodes are allowed,
* the keys of the revoked nodes and the retired keys are refused (deny wins). Until their first read
* (the start of the triproxy, the API unit not answering yet) another key is deferred, not refused:
* ZAP 300, a temporary failure, sends no ERROR: libzmq closes the connection at the end of the
* handshake interval of the server (ZMQ_HANDSHAKE_IVL, 30 s) and the client connects again, so the
* nodes that connect at once after a restart of the server are let in then instead of being refused
* for good (a refusal ends their connection, libzmq does not connect it again).
*
* A node only subscribes to the messages of its devices and pushes their messages (SUB to the PUB
* socket, PUSH to the PULL socket of the triproxy of the devices), so the keys of the nodes are let
* in on the PUB and PULL sockets only. The other bound sockets (the DEALER of the triproxies, the
* coordinator side that sends to every device) let in the key of the server units only: each kind
* has its ZAP domain.
*
* ZAP checks a connection once, at its handshake: libzmq has no way to end the connection of one
* peer of a bound socket. So when a new set of keys refuses a node key that ZAP let in on a PUB or
* PULL socket of this process, the triproxy unbinds and binds again its tcp endpoints of these
* sockets: libzmq ends every connection it accepted there, the clients connect again at once
* (ZMQ_RECONNECT_IVL) and ZAP refuses the revoked key. A node that is revoked or enrolled again (its
* old key retired) loses its open sessions within KEYS_INTERVAL; the other clients reconnect within
* a moment (the messages in flight on these sockets are lost then).
**/

import crypto from 'crypto'

import * as zmq from 'zeromq'

import lifecycle from './lifecycle.js'
import logger from './logger.js'
import nodesClient, {
  KEYS_INTERVAL
, type ClientOptions
, type NodeKeys
, type Watcher
} from './zebrunner-nodes-client.js'

const log = logger.createLogger('util:zmqcurve')

const KEY = /^[0-9a-f]{64}$/i
// The DER prefixes of the X25519 keys, followed by the 32 bytes of the key
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const ZAP_ENDPOINT = 'inproc://zeromq.zap.01'
// the bound sockets of the server units only, and the ones the nodes connect to as well
const ZAP_DOMAIN = 'stf'
const ZAP_NODES_DOMAIN = 'stf-nodes'
// A refused client (or a server refusing this one) is logged once in this time, not on every
// reconnect
const DENIED_LOG_INTERVAL = 60 * 1000

export interface CurveKeyPair {
  publicKey: string
  secretKey: string
}

export interface CurveConfig {
  server?: {
    secretKey: Buffer
    // the hex public key of the server units (STF_ZMQ_CURVE_SECRET_KEY), if any
    clients: Set<string>
    // the API unit with the keys of the enrolled nodes (STF_NODES_API_URL)
    nodes?: ClientOptions | null
  }
  client?: {
    serverKey: Buffer
    publicKey: Buffer
    secretKey: Buffer
  }
}

// The part of the compat sockets of zeromq this module needs
interface CompatSocket {
  bind(address: string, callback?: (err?: Error) => void): unknown
  bindSync(address: string): unknown
  connect(address: string): unknown
  pause(): void
  resume(): void
}

function parseKey(name: string, value: string): Buffer {
  if (!KEY.test(value)) {
    throw new Error(`${name} must be a key of 64 hex characters (stf curve-keygen)`)
  }
  return Buffer.from(value, 'hex')
}

// The zeromq socket behind a compat one: the compat API has no ZAP_ENFORCE_DOMAIN
function nativeSocket(sock: CompatSocket): zmq.Socket {
  const native = (sock as unknown as {_socket?: zmq.Socket})._socket
  if (!native) {
    throw new Error('CURVE: unsupported version of zeromq, no socket behind the compat one')
  }
  return native
}

const Z85 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#'

// The Z85 text of a key (ZMQ RFC 32), the form the socket options of zeromq take
export function z85(key: Buffer): string {
  let result = ''
  for (let offset = 0; offset < key.length; offset += 4) {
    let value = key.readUInt32BE(offset)
    let chunk = ''
    for (let i = 0; i < 5; i++) {
      chunk = Z85[value % 85] + chunk
      value = Math.floor(value / 85)
    }
    result += chunk
  }
  return result
}

export function publicKeyOf(secretKey: Buffer): Buffer {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519, secretKey])
  , format: 'der'
  , type: 'pkcs8'
  })
  return crypto.createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32)
}

export function generateKeyPair(secretKey?: string): CurveKeyPair {
  let secret: Buffer
  if (typeof secretKey === 'undefined') {
    // eslint-disable-next-line no-sync
    const {privateKey} = crypto.generateKeyPairSync('x25519')
    secret = privateKey.export({format: 'der', type: 'pkcs8'}).subarray(-32)
  }
  else {
    secret = parseKey('The secret key', secretKey)
  }
  return {
    publicKey: publicKeyOf(secret).toString('hex')
  , secretKey: secret.toString('hex')
  }
}

// The configuration of the variables, an error for an incomplete or invalid one
export function config(env: NodeJS.ProcessEnv = process.env): CurveConfig {
  const result: CurveConfig = {}
  const own = env.STF_ZMQ_CURVE_SECRET_KEY ?
    parseKey('STF_ZMQ_CURVE_SECRET_KEY', env.STF_ZMQ_CURVE_SECRET_KEY) :
    null

  if (env.STF_ZMQ_CURVE_SERVER_SECRET_KEY) {
    const clients = new Set<string>()
    if (own) {
      clients.add(publicKeyOf(own).toString('hex'))
    }
    const nodes = nodesClient.clientOptions(env)
    if (!clients.size && !nodes) {
      throw new Error('STF_ZMQ_CURVE_SERVER_SECRET_KEY needs the keys of the clients: ' +
        'STF_ZMQ_CURVE_SECRET_KEY (the server units) or STF_NODES_API_URL with ' +
        'STF_STORAGE_TOKEN (the enrolled nodes)')
    }
    result.server = {
      secretKey: parseKey('STF_ZMQ_CURVE_SERVER_SECRET_KEY', env.STF_ZMQ_CURVE_SERVER_SECRET_KEY)
    , clients: clients
    , nodes: nodes
    }
  }

  if (env.STF_ZMQ_CURVE_SERVER_PUBLIC_KEY) {
    if (!own) {
      throw new Error('STF_ZMQ_CURVE_SERVER_PUBLIC_KEY needs STF_ZMQ_CURVE_SECRET_KEY, ' +
        'the key of the client')
    }
    result.client = {
      serverKey: parseKey('STF_ZMQ_CURVE_SERVER_PUBLIC_KEY', env.STF_ZMQ_CURVE_SERVER_PUBLIC_KEY)
    , publicKey: publicKeyOf(own)
    , secretKey: own
    }
  }
  else if (own && !result.server) {
    throw new Error('STF_ZMQ_CURVE_SECRET_KEY needs STF_ZMQ_CURVE_SERVER_PUBLIC_KEY, ' +
      'the key of the server')
  }

  return result
}

let current: CurveConfig | null = null

function currentConfig(): CurveConfig {
  if (!current) {
    current = config()
    if (current.server) {
      log.info(
        'CURVE server: the key of the server units is %s, the keys of the enrolled nodes %s'
      , current.server.clients.size ? 'allowed' : 'not set'
      , current.server.nodes ? `come from ${current.server.nodes.url}` : 'are not read'
      )
    }
    if (current.client) {
      log.info('CURVE client with the public key %s', current.client.publicKey.toString('hex'))
    }
  }
  return current
}

// What to check when the messages of this client do not reach the server, for the fatal errors of
// the device units
export function clientHint(curve: CurveConfig = currentConfig()): string {
  if (curve.client) {
    return 'Check that the ZeroMQ server lets this host in: this node enrolled with the CURVE ' +
      `public key ${curve.client.publicKey.toString('hex')} and active (not revoked), ` +
      'STF_ZMQ_CURVE_SERVER_PUBLIC_KEY the one of the server, the triproxy endpoints reachable.'
  }
  return 'Check that the triproxy endpoints are reachable.'
}

// once <logged> <key>: true when the key was not logged in DENIED_LOG_INTERVAL, its time kept then
function once(logged: Map<string, number>, key: string): boolean {
  const now = Date.now()
  if ((logged.get(key) || 0) > now - DENIED_LOG_INTERVAL) {
    return false
  }
  if (logged.size > 1000) {
    logged.forEach(function(time, other) {
      if (time <= now - DENIED_LOG_INTERVAL) {
        logged.delete(other)
      }
    })
  }
  logged.set(key, now)
  return true
}

// The ZAP handler of the process: one for all the CURVE servers, as libzmq asks the single
// inproc://zeromq.zap.01 endpoint of the context
let zapHandler: zmq.Router | null = null
let allowedClients = new Set<string>()
const deniedLogged = new Map<string, number>()

export interface NodeKeySets {
  allowed: Set<string>
  denied: Set<string>
}

const NO_NODE_KEYS: NodeKeySets = {allowed: new Set(), denied: new Set()}
let nodeKeys = NO_NODE_KEYS
let nodeWatcher: Watcher | null = null
// the keys of the enrolled nodes were read once since the start of the watcher
let nodeKeysRead = false
const deferredLogged = new Map<string, number>()
// The node keys ZAP let in on the sockets of the nodes since their last rebind
const admittedNodeKeys = new Set<string>()
// The tcp endpoints libzmq bound for the sockets of the nodes (the real ones: a wildcard address is
// unbound by the endpoint libzmq reports)
const nodeEndpoints = new Map<CompatSocket, Set<string>>()
let rebinding: Promise<void> = Promise.resolve()
let rebinds = 0
const REBIND_RETRIES = 100
const REBIND_RETRY_DELAY = 20

// The keys of the enrolled nodes are expected, not read yet: the unknown keys are deferred
export function nodeKeysPending(): boolean {
  return nodeWatcher !== null && !nodeKeysRead
}

// isAllowedKey <key> <clients> <nodes>: the keys of the variables and of the active nodes, minus
// the keys of the revoked nodes and the retired ones: deny wins
export function isAllowedKey(
  key: string
, clients: Set<string>
, nodes: NodeKeySets = nodeKeys
): boolean {
  return !nodes.denied.has(key) && (clients.has(key) || nodes.allowed.has(key))
}

function sameSet(a: Set<string>, b: Set<string>) {
  return a.size === b.size && Array.from(a).every(function(key) {
    return b.has(key)
  })
}

// The number of the rebinds of the sockets of the nodes, for the tests
export function nodeRebinds() {
  return rebinds
}

// Resolves once the pending rebinds of the sockets of the nodes are done
export function nodeRebindsDone(): Promise<void> {
  return rebinding
}

function rememberNodeEndpoint(sock: CompatSocket) {
  const endpoint = nativeSocket(sock).lastEndpoint
  if (endpoint) {
    const endpoints = nodeEndpoints.get(sock) || new Set<string>()
    endpoints.add(endpoint)
    nodeEndpoints.set(sock, endpoints)
  }
}

function sleep(ms: number) {
  return new Promise(function(resolve) {
    setTimeout(resolve, ms)
  })
}

// rebind <socket> <endpoint>: ends the connections libzmq accepted on the endpoint. The compat
// socket is paused meanwhile: a send or a receive of zeromq fails (EBUSY) while an unbind or a bind
// runs, and the receive loop of the compat socket would retry it without end; the messages wait in
// its queues. (unbindSync of zeromq 6 binds instead of unbinding, so the async calls.)
async function rebind(sock: CompatSocket, native: zmq.Socket, endpoint: string) {
  sock.pause()
  try {
    await native.unbind(endpoint)
    for (let attempt = 1; !native.closed; attempt++) {
      try {
        await native.bind(endpoint)
        return
      }
      catch (err) {
        if (native.closed) {
          return
        }
        // the io thread of libzmq closes the listener of the unbound endpoint a moment later
        if ((err as {code?: string}).code !== 'EADDRINUSE' || attempt >= REBIND_RETRIES) {
          throw err
        }
        await sleep(REBIND_RETRY_DELAY)
      }
    }
  }
  finally {
    if (!native.closed) {
      sock.resume()
    }
  }
}

// The keys ZAP let in that the current keys refuse: their connections end with a rebind of the
// sockets of the nodes, their new ones are refused
function cutRefusedNodes() {
  const refused = Array.from(admittedNodeKeys).filter(function(key) {
    return !isAllowedKey(key, allowedClients)
  })
  if (!refused.length || !nodeEndpoints.size) {
    return
  }
  // the keys let in from now on are checked against the current set
  admittedNodeKeys.clear()
  rebinds++
  log.info(
    'CURVE server: ending the open connections of %d revoked or retired node keys (%s): the ' +
    'sockets of the nodes bind again, the clients connect again'
  , refused.length
  , refused.join(', ')
  )
  const sockets = Array.from(nodeEndpoints.entries())
  rebinding = rebinding.then(async function() {
    for (const [sock, endpoints] of sockets) {
      const native = nativeSocket(sock)
      if (native.closed) {
        nodeEndpoints.delete(sock)
      }
      else {
        for (const endpoint of endpoints) {
          await rebind(sock, native, endpoint)
        }
      }
    }
  }).catch(function(err) {
    // fail closed: the restart of the unit ends the connections as well
    log.fatal('Unable to end the connections of the revoked node keys', err)
    lifecycle.fatal()
  })
}

// The keys of the enrolled nodes from the API unit
export function setNodeKeys(keys: NodeKeys) {
  const next = {allowed: new Set(keys.allowed), denied: new Set(keys.denied)}
  if (!sameSet(next.allowed, nodeKeys.allowed) || !sameSet(next.denied, nodeKeys.denied)) {
    log.info(
      'CURVE server: %d keys of active nodes are allowed, %d keys of revoked nodes or retired ' +
      'are refused'
    , next.allowed.size
    , next.denied.size
    )
  }
  nodeKeys = next
  nodeKeysRead = true
  cutRefusedNodes()
}

function logDenied(address: string, key: string, nodesDomain: boolean) {
  if (once(deniedLogged, address)) {
    if (!nodesDomain && isAllowedKey(key, new Set())) {
      log.warn(
        'Refused the ZeroMQ client %s with the key "%s" of a node on a socket of the server ' +
        'units only: a node connects to the PUB and PULL sockets of the triproxy of the devices'
      , address
      , key
      )
      return
    }
    if (nodeKeys.denied.has(key)) {
      log.warn(
        'Refused the ZeroMQ client %s with the key "%s" of a revoked node (or a retired key)'
      , address
      , key
      )
      return
    }
    log.warn(
      'Refused the ZeroMQ client %s with the unknown key "%s" (not the key of an active enrolled ' +
      'node)'
    , address
    , key
    )
  }
}

function logDeferred(address: string, key: string) {
  if (once(deferredLogged, address)) {
    log.info(
      'Deferred the ZeroMQ client %s with the key "%s": the keys of the enrolled nodes are not ' +
      'read yet, it connects again'
    , address
    , key
    )
  }
}

// The refusals of the key of this client, by the address of the server
const refusedLogged = new Map<string, number>()
const monitored = new WeakSet<zmq.Socket>()

// A refusal ends the connection for good (a protocol error for libzmq, no reconnect)
function monitorRefusal(native: zmq.Socket, publicKey: Buffer) {
  if (monitored.has(native)) {
    return
  }
  monitored.add(native)
  native.events.on('handshake:error:auth', function(event) {
    if (once(refusedLogged, event.address)) {
      log.warn(
        'The ZeroMQ server %s refused the CURVE key %s of this host: it is not the key of an ' +
        'active enrolled node (enroll the node with this key, or it was revoked)'
      , event.address
      , publicKey.toString('hex')
      )
    }
  })
}

async function serveZap(router: zmq.Router) {
  try {
    for await (const frames of router) {
      // routing id, delimiter, version, request id, domain, address, identity, mechanism, key
      const [routingId, delimiter, , requestId, domain, address, , mechanism, credentials] = frames
      const key = credentials ? Buffer.from(credentials).toString('hex') : ''
      const curve = String(mechanism) === 'CURVE'
      const nodesDomain = String(domain) === ZAP_NODES_DOMAIN
      let status = ['200', 'OK']
      if (!curve || !isAllowedKey(key, allowedClients, nodesDomain ? nodeKeys : NO_NODE_KEYS)) {
        if (curve && nodesDomain && nodeKeysPending()) {
          logDeferred(String(address), key)
          status = ['300', 'The keys of the enrolled nodes are not read yet']
        }
        else {
          logDenied(String(address), key, nodesDomain)
          status = ['400', 'Unknown client key']
        }
      }
      else if (nodesDomain && !allowedClients.has(key)) {
        admittedNodeKeys.add(key)
      }
      await router.send([
        routingId!
      , delimiter!
      , '1.0'
      , requestId!
      , status[0]!
      , status[1]!
      , ''
      , ''
      ])
    }
  }
  catch (err) {
    if (!router.closed) {
      log.fatal('The ZAP handler failed', err)
      lifecycle.fatal()
    }
  }
}

// The start and the stop of the ZAP handler run one after the other: libzmq releases the inproc
// endpoint of a closed router later (its reaper thread), so a new router binds only once the old one
// is unbound and closed
let zapQueue: Promise<void> = Promise.resolve()
let observing = false
let zapStarts = 0
const ZAP_BIND_RETRIES = 50
const ZAP_BIND_RETRY_DELAY = 20

function enqueue(task: () => Promise<void>): Promise<void> {
  zapQueue = zapQueue.then(task, task)
  return zapQueue
}

async function bindZap(router: zmq.Router) {
  for (let attempt = 1; !router.closed; attempt++) {
    try {
      await router.bind(ZAP_ENDPOINT)
      return
    }
    catch (err) {
      // the endpoint of a router closed a moment ago, until the reaper of libzmq releases it
      if ((err as {code?: string}).code !== 'EADDRINUSE' || attempt >= ZAP_BIND_RETRIES) {
        throw err
      }
      await new Promise(function(resolve) {
        setTimeout(resolve, ZAP_BIND_RETRY_DELAY)
      })
    }
  }
}

// The number of the ZAP handlers the process started, for the tests
export function zapHandlerStarts() {
  return zapStarts
}

// Resolves once the pending starts and stops of the ZAP handler are done
export function zapHandlerReady(): Promise<void> {
  return zapQueue
}

// stopZapHandler: stops the handler and the reading of the keys of the nodes; resolves once the
// endpoint is free again
export function stopZapHandler(): Promise<void> {
  if (nodeWatcher) {
    nodeWatcher.stop()
    nodeWatcher = null
  }
  nodeKeys = NO_NODE_KEYS
  nodeKeysRead = false
  admittedNodeKeys.clear()
  nodeEndpoints.clear()
  const router = zapHandler
  zapHandler = null
  if (!router) {
    return zapQueue
  }
  return enqueue(async function() {
    if (!router.closed) {
      await router.unbind(ZAP_ENDPOINT).catch(function() {})
      router.close()
    }
  })
}

function watchNodeKeys(nodes: ClientOptions | null | undefined) {
  if (!nodes || nodeWatcher) {
    return
  }
  log.info(
    'CURVE server: the keys of the enrolled nodes are read from %s every %d s'
  , nodes.url
  , KEYS_INTERVAL / 1000
  )
  // a new set of keys only replaces the sets the running handler checks, it never restarts it
  nodeWatcher = nodesClient.watchNodeKeys(nodes, setNodeKeys)
}

// startZapHandler: starts the handler of the process once, whatever the number of the sockets that
// bind; resolves once it is bound
function startZapHandler(clients: Set<string>, nodes?: ClientOptions | null): Promise<void> {
  allowedClients = clients
  watchNodeKeys(nodes)
  if (zapHandler) {
    return zapQueue
  }
  const router = new zmq.Router()
  zapHandler = router
  zapStarts++
  if (!observing) {
    observing = true
    lifecycle.observe(stopZapHandler)
  }
  return enqueue(async function() {
    try {
      await bindZap(router)
    }
    catch (err) {
      if (!router.closed) {
        log.fatal('Unable to start the ZAP handler', err)
        lifecycle.fatal()
      }
      return
    }
    if (!router.closed) {
      // it ends when the router is closed, an error ends the process
      serveZap(router)
    }
  })
}

// The sockets the nodes connect to: the PUB (their SUB) and the PULL (their PUSH) of a triproxy
export function acceptsNodes(native: zmq.Socket): boolean {
  return native instanceof zmq.Publisher || native instanceof zmq.XPublisher ||
    native instanceof zmq.Pull
}

function isTcp(address: string) {
  return /^tcp:\/\//i.test(address)
}

// secure(<compat socket>): the socket with the CURVE options of the variables applied when it binds
// or connects a tcp endpoint, the same socket without them
export function secure<S extends CompatSocket>(sock: S, curve: CurveConfig = currentConfig()): S {
  const server = curve.server
  const client = curve.client
  if (!server && !client) {
    return sock
  }
  const native = nativeSocket(sock)

  if (server) {
    const serve = function(address: string) {
      if (isTcp(address)) {
        native.curveServer = true
        native.curveSecretKey = z85(server.secretKey)
        native.zapDomain = acceptsNodes(native) ? ZAP_NODES_DOMAIN : ZAP_DOMAIN
        native.zapEnforceDomain = true
        startZapHandler(server.clients, server.nodes)
        return acceptsNodes(native)
      }
      return false
    }
    const bind = sock.bind
    // eslint-disable-next-line no-sync
    const bindSync = sock.bindSync
    sock.bind = function(address: string, callback?: (err?: Error) => void) {
      if (!serve(address)) {
        return bind.call(sock, address, callback)
      }
      // what the compat socket does without a callback
      const done = callback || function(err?: Error) {
        if (err) {
          (sock as unknown as NodeJS.EventEmitter).emit('error', err)
        }
      }
      return bind.call(sock, address, function(err?: Error) {
        if (!err) {
          rememberNodeEndpoint(sock)
        }
        return done(err)
      })
    }
    // eslint-disable-next-line no-sync
    sock.bindSync = function(address: string) {
      const nodes = serve(address)
      const result = bindSync.call(sock, address)
      if (nodes) {
        rememberNodeEndpoint(sock)
      }
      return result
    }
  }

  if (client) {
    const connect = sock.connect
    sock.connect = function(address: string) {
      if (isTcp(address)) {
        native.curveServer = false
        native.curveServerKey = z85(client.serverKey)
        native.curvePublicKey = z85(client.publicKey)
        native.curveSecretKey = z85(client.secretKey)
        monitorRefusal(native, client.publicKey)
      }
      return connect.call(sock, address)
    }
  }

  return sock
}

export default {
  acceptsNodes
, clientHint
, config
, generateKeyPair
, isAllowedKey
, nodeKeysPending
, nodeRebinds
, nodeRebindsDone
, publicKeyOf
, secure
, setNodeKeys
, stopZapHandler
, z85
, zapHandlerReady
, zapHandlerStarts
}
