/**
* Fork (Zebrunner): the routes of the enrolled device hosts ("nodes", ZEBRUNNER.md#nodes-enrollment),
* the paths with x-swagger-router-controller: zebrunner-nodes in lib/units/api/swagger/api_v1.yaml:
* - admin: POST /nodes/invites, GET /nodes, POST /nodes/{label}/revoke, DELETE /nodes/{label},
*   POST /nodes/verify (mcloud-grid), GET /nodes/relay (adb-relay of mcloud);
* - no authentication: POST /nodes/enroll, with an invite (stf-proxy rate limits it);
* - the node token (Authorization: Bearer): GET /nodes/self, the diagnostics of the node, and PUT
*   /nodes/self/devices/{serial}, the status Unhealthy and the note of a device of the node;
* - a signed-in user: GET /zebrunner/screen-auth, the auth_request of the screens of stf-proxy;
* - the server units (STF_STORAGE_TOKEN): GET /zebrunner/nodes/keys (triproxies),
*   POST /zebrunner/nodes/token (storage), GET /zebrunner/nodes/wireguard (the WireGuard of mcloud).
* The opt-in WireGuard tunnel of the nodes (--nodes-wg-*, ZEBRUNNER.md#wireguard-tunnel): the
* address of a node is its address in the tunnel, the enrollment takes its WireGuard key and gives
* it the settings of the tunnel. Without the options nothing of it applies.
* Every error is a generic {"success": false}, the reason is logged; no secret is ever logged.
**/

import type {Response} from 'express'

import dbapi from '../../../db/api.js'
import {isBoundTo, type NodeDocument} from '../../../db/zebrunner-nodes.js'
import apiutil from '../../../util/apiutil.js'
import logger from '../../../util/logger.js'
import zebrunnerNodes, {
  INVITE_MAX_TTL_MINUTES
, INVITE_TTL_MINUTES
, NODE_LABEL_HEADER
, PUBLIC_KEY
, SCREEN_TICKET_HEADER
, WG_PERSISTENT_KEEPALIVE
, type ScreenTarget
} from '../../../util/zebrunner-nodes.js'
import {INTERNAL_TOKEN_HEADER} from '../../../util/zebrunner-nodes-client.js'
import {DEVICE_NOTE_MAX_LENGTH, cleanDeviceNote} from '../../../util/zebrunner-device-note.js'
import type {DeviceDocument} from '../../../types/stf.js'
import type {ApiRequest, NodesOptions} from '../../../types/units-api.js'
import wire from '../../../wire/index.js'

var log = logger.createLogger('api:controllers:nodes')

// lastSeenAt of a node is written at most once in this time
var LAST_SEEN_INTERVAL = 60 * 1000

type Body = Record<string, unknown>
type Request = ApiRequest<Body | undefined>

function fail(res: Response, code: number) {
  return res.status(code).json({success: false})
}

function internalError(res: Response, what: string) {
  return function(err: Error) {
    log.error('Unable to %s', what, err.stack)
    fail(res, 500)
  }
}

function nodesOptions(req: Request): NodesOptions {
  return (req.options && req.options.nodes) || {}
}

function body(req: Request): Body {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
}

function iso(date: Date | null | undefined) {
  return date ? new Date(date).toISOString() : null
}

// What a node needs to connect, null (and logged) when the API unit is not configured for the
// enrollment
function enrollmentSettings(options: NodesOptions) {
  var endpoints = options.endpoints || {}
  var missing = [
    ['--nodes-stf-url', options.stfUrl]
  , ['--nodes-connect-sub', endpoints.sub]
  , ['--nodes-connect-push', endpoints.push]
  , ['--nodes-connect-app-dealer', endpoints.appDealer]
  , ['--nodes-connect-dev-dealer', endpoints.devDealer]
  ].filter(function([, value]) {
    return !value
  }).map(function([name]) {
    return name
  })
  if (missing.length) {
    log.error('The enrollment of nodes needs the options of the API unit: %s', missing.join(', '))
    return null
  }
  var tunnel = zebrunnerNodes.wireguardSettings(options.wireguard)
  if (tunnel.error) {
    log.error('The enrollment of nodes: %s', tunnel.error)
    return null
  }
  return {
    // the WireGuard tunnel of the nodes, null when it is off
    wireguard: tunnel.settings
  , serverPublicKey: options.serverPublicKey || null
  , stfUrl: options.stfUrl!
  , endpoints: {
      sub: endpoints.sub!
    , push: endpoints.push!
    , appDealer: endpoints.appDealer!
    , devDealer: endpoints.devDealer!
    }
  }
}

// The invites and enrollments of this unit run one at a time: the checks of the unique address and
// key and the invalidation of the other invites of a label are not interleaved (RethinkDB has no
// unique secondary index; the use of an invite is atomic in the database anyway)
var queue: Promise<unknown> = Promise.resolve()

export function serialized<T>(task: () => PromiseLike<T>): Promise<T> {
  var run = queue.then(task, task)
  queue = run.catch(function() {})
  return run
}

function createNodeInvite(req: Request, res: Response) {
  var fields = body(req)
  var label = fields.label as string
  var address = zebrunnerNodes.normalizeAddress(fields.address)
  var ttl = typeof fields.ttlMinutes === 'undefined' || fields.ttlMinutes === null ?
    INVITE_TTL_MINUTES :
    fields.ttlMinutes
  if (!zebrunnerNodes.isLabel(label) || !address || !Number.isInteger(ttl) || (ttl as number) < 1 ||
    (ttl as number) > INVITE_MAX_TTL_MINUTES) {
    log.warn('Refused an invite of %s: invalid label, address or ttlMinutes', req.user.email)
    return fail(res, 400)
  }
  var settings = enrollmentSettings(nodesOptions(req))
  if (!settings) {
    return fail(res, 500)
  }
  if (settings.wireguard && !zebrunnerNodes.isWgNodeAddress(address, settings.wireguard)) {
    log.warn(
      'Refused an invite of node "%s" by %s: "%s" is not an address of a node in the WireGuard ' +
        'network %s'
    , label
    , req.user.email
    , address
    , settings.wireguard.network
    )
    return fail(res, 400)
  }

  return serialized(function() {
    return dbapi.loadNodeByAddress(address!).then(function(other) {
      if (other && other.label !== label) {
        log.warn(
          'Refused an invite of node "%s": "%s" is the address of node "%s"'
        , label
        , address
        , other.label
        )
        return fail(res, 400)
      }
      var invite = zebrunnerNodes.generateInvite()
      var expiresAt = new Date(Date.now() + (ttl as number) * 60 * 1000)
      return dbapi.createNodeInvite({
        hash: zebrunnerNodes.sha256(invite)
      , label: label
      , address: address!
      , expiresAt: expiresAt
      , createdBy: req.user.email
      })
        .then(function() {
          log.important(
            'Invite of node "%s" at "%s" created by %s, valid until %s'
          , label
          , address
          , req.user.email
          , expiresAt.toISOString()
          )
          return res.status(201).json({
            invite: invite
          , label: label
          , address: address
          , expiresAt: expiresAt.toISOString()
          })
        })
    })
  })
    .catch(internalError(res, 'create an invite'))
}

function enrollNode(req: Request, res: Response) {
  var fields = body(req)
  var invite = fields.invite
  var label = fields.label
  var publicKey = fields.publicKey
  // the shapes first: a request that is not even well-formed costs nothing
  if (!zebrunnerNodes.isInvite(invite) || !zebrunnerNodes.isLabel(label) ||
    typeof publicKey !== 'string' || !PUBLIC_KEY.test(publicKey)) {
    log.warn('Refused an enrollment from %s: malformed request', req.ip)
    return fail(res, 400)
  }
  var settings = enrollmentSettings(nodesOptions(req))
  if (!settings) {
    return fail(res, 500)
  }
  var key = publicKey.toLowerCase()
  var hash = zebrunnerNodes.sha256(invite)
  var wireguard = settings.wireguard
  var wgPublicKey = fields.wgPublicKey

  function refuse(reason: string) {
    log.warn('Refused the enrollment of node "%s" from %s: %s', label, req.ip, reason)
    return fail(res, 403)
  }

  // with the tunnel the node needs a WireGuard key; without it the key is ignored
  if (wireguard && !zebrunnerNodes.isWgPublicKey(wgPublicKey)) {
    return refuse('no valid WireGuard key (wgPublicKey), the head needs WireGuard: update ' +
      'mcloud-agent')
  }

  // one lookup by the hash before anything else; only the holders of an invite get further
  return dbapi.loadNodeInvite(hash)
    .then(function(found) {
      if (!found || found.usedAt || new Date(found.expiresAt).getTime() <= Date.now() ||
        found.label !== label) {
        return refuse('unknown, used or expired invite, or an invite of another label')
      }
      if (wireguard && !zebrunnerNodes.isWgNodeAddress(found.address, wireguard)) {
        return refuse(
          `the address of the invite is not in the WireGuard network ${wireguard.network}`
        )
      }
      return serialized(function() {
        return Promise.all([
          dbapi.loadNodeByPublicKey(key)
        , dbapi.loadNodeByAddress(found.address)
        , wireguard ? dbapi.loadNodeByWgPublicKey(wgPublicKey as string) : null
        ])
          .then(function([keyNode, addressNode, wgNode]) {
            if (keyNode && keyNode.label !== label) {
              return refuse(`the key is the key of node "${keyNode.label}"`)
            }
            if (addressNode && addressNode.label !== label) {
              return refuse(`the address is the address of node "${addressNode.label}"`)
            }
            if (wgNode && wgNode.label !== label) {
              return refuse(`the WireGuard key is the key of node "${wgNode.label}"`)
            }
            return dbapi.consumeNodeInvite(hash, label as string).then(function(consumed) {
              if (!consumed) {
                return refuse('the invite was used or expired meanwhile')
              }
              var token = zebrunnerNodes.generateNodeToken(label as string)
              var enrollment: Parameters<typeof dbapi.enrollNode>[0] = {
                label: label as string
              , address: consumed.address
              , publicKey: key
              , tokenHash: zebrunnerNodes.sha256(token)
              }
              if (wireguard) {
                enrollment.wgPublicKey = wgPublicKey as string
              }
              return dbapi.enrollNode(enrollment)
                .then(function(node) {
                  log.important(
                    'Node "%s" at "%s" enrolled from %s (generation %d, key %s)'
                  , node.label
                  , node.address
                  , req.ip
                  , node.generation
                  , node.publicKey
                  )
                  var answer: Record<string, unknown> = {
                    nodeToken: token
                  , label: node.label
                  , address: node.address
                  , serverPublicKey: settings!.serverPublicKey
                  , stfUrl: settings!.stfUrl
                  , endpoints: settings!.endpoints
                  }
                  if (wireguard) {
                    log.important(
                      'Node "%s" is a peer of the WireGuard tunnel at "%s" (key %s)'
                    , node.label
                    , node.address
                    , node.wgPublicKey
                    )
                    answer.wireguard = {
                      endpoint: wireguard.endpoint
                    , publicKey: wireguard.publicKey
                    , serverAddress: wireguard.serverAddress
                    , address: node.address
                    , network: wireguard.network
                    , persistentKeepalive: WG_PERSISTENT_KEEPALIVE
                    }
                  }
                  return res.status(200).json(answer)
                })
            })
          })
      })
    })
    .catch(internalError(res, 'enroll a node'))
}

function nodeView(node: NodeDocument) {
  return {
    label: node.label
  , address: node.address
  , publicKey: node.publicKey
    // the WireGuard key of the node (public), null without the tunnel
  , wgPublicKey: node.wgPublicKey || null
  , wireguard: Boolean(node.wgPublicKey)
  , status: node.status
  , createdAt: iso(node.createdAt)
  , revokedAt: iso(node.revokedAt)
  , lastSeenAt: iso(node.lastSeenAt)
  }
}

function getNodes(req: Request, res: Response) {
  return dbapi.loadNodes()
    .then(function(nodes) {
      return res.status(200).json({nodes: nodes.map(nodeView)})
    })
    .catch(internalError(res, 'list the nodes'))
}

function labelParam(req: Request): string | null {
  var params = req.swagger.params as unknown as Record<string, {value: unknown} | undefined>
  var label = params.label && params.label.value
  return zebrunnerNodes.isLabel(label) ? label : null
}

function revokeNode(req: Request, res: Response) {
  var label = labelParam(req)
  if (!label) {
    return fail(res, 400)
  }
  return dbapi.revokeNode(label)
    .then(function(revoked) {
      if (!revoked) {
        log.warn('Refused the revocation of the unknown node "%s" by %s', label, req.user.email)
        return fail(res, 400)
      }
      log.important('Node "%s" revoked by %s', label, req.user.email)
      return res.status(200).json({success: true})
    })
    .catch(internalError(res, 'revoke a node'))
}

function deleteNode(req: Request, res: Response) {
  var label = labelParam(req)
  if (!label) {
    return fail(res, 400)
  }
  return dbapi.deleteNode(label)
    .then(function(deleted) {
      if (!deleted) {
        log.warn(
          'Refused the deletion of node "%s" by %s: unknown or not revoked'
        , label
        , req.user.email
        )
        return fail(res, 400)
      }
      log.important('Node "%s" deleted by %s', label, req.user.email)
      return res.status(200).json({success: true})
    })
    .catch(internalError(res, 'delete a node'))
}

// activeNodeOf <token>: the active node of a node token, null for any other token
function activeNodeOf(token: unknown): Promise<NodeDocument | null> {
  var label = zebrunnerNodes.tokenLabel(token)
  if (!label) {
    return Promise.resolve(null)
  }
  return Promise.resolve(dbapi.loadNode(label)).then(function(node) {
    if (!node || node.status !== 'active' ||
      !zebrunnerNodes.sameHash(zebrunnerNodes.sha256(token as string), node.tokenHash)) {
      return null
    }
    return node
  })
}

function verifyNode(req: Request, res: Response) {
  var fields = body(req)
  var host = fields.host
  return activeNodeOf(fields.token)
    .then(function(node) {
      if (!node || !zebrunnerNodes.sameAddress(host, node.address)) {
        log.warn(
          'Refused the verification of node "%s" at "%s" for %s'
        , zebrunnerNodes.tokenLabel(fields.token) || '(not a node token)'
        , typeof host === 'string' ? host.slice(0, 253) : ''
        , req.user.email
        )
        return fail(res, 403)
      }
      dbapi.touchNode(node.label, LAST_SEEN_INTERVAL).catch(function(err: Error) {
        log.error('Unable to update the last time node "%s" was seen', node.label, err.stack)
      })
      return res.status(200).json({label: node.label, address: node.address})
    })
    .catch(internalError(res, 'verify a node'))
}

function getNodeRelay(req: Request, res: Response) {
  return dbapi.loadRelayDevices()
    .then(function(devices) {
      return res.status(200).json({devices: devices})
    })
    .catch(internalError(res, 'list the devices of the relay'))
}

// The internal routes take the token of the server units only, never a node token
function internalCaller(req: Request, res: Response): boolean {
  var given = req.headers[INTERNAL_TOKEN_HEADER]
  if (zebrunnerNodes.sameSecret(given, nodesOptions(req).internalToken)) {
    return true
  }
  log.warn(
    'Refused the internal route %s to %s: not the token of the server units'
  , req.path
  , req.ip
  )
  fail(res, 403)
  return false
}

function getNodeKeys(req: Request, res: Response) {
  if (!internalCaller(req, res)) {
    return null
  }
  return dbapi.loadNodeKeys()
    .then(function(keys) {
      return res.status(200).json(keys)
    })
    .catch(internalError(res, 'list the keys of the nodes'))
}

// The peers of the WireGuard interface of the head: the active nodes with a WireGuard key
function getNodeWireguard(req: Request, res: Response) {
  if (!internalCaller(req, res)) {
    return null
  }
  return dbapi.loadWireguardPeers()
    .then(function(peers) {
      return res.status(200).json({peers: peers})
    })
    .catch(internalError(res, 'list the WireGuard peers of the nodes'))
}

function checkNodeToken(req: Request, res: Response) {
  if (!internalCaller(req, res)) {
    return null
  }
  return activeNodeOf(body(req).token)
    .then(function(node) {
      if (!node) {
        return fail(res, 403)
      }
      return res.status(200).json({label: node.label})
    })
    .catch(internalError(res, 'check a node token'))
}

export interface ScreenDecision {
  allowed: boolean
  reason: string
}

// screenDecision <user> <target> <device> <its node>: whether the user may open the screen of the
// target: the user uses the device (or is an admin), the device is bound to an active node, the
// host is the address of the node and the port the screen port of the device
export function screenDecision(
  user: {email: string, privilege: string}
, target: ScreenTarget | null
, device: DeviceDocument | null
, node: NodeDocument | null
): ScreenDecision {
  if (!target) {
    return {allowed: false, reason: 'not a screen URI'}
  }
  if (!device) {
    return {allowed: false, reason: 'unknown device'}
  }
  if (user.privilege !== apiutil.ADMIN && !(device.owner && device.owner.email === user.email)) {
    return {allowed: false, reason: 'the device is not used by the user'}
  }
  if (!isBoundTo(device, node)) {
    return {allowed: false, reason: 'the device is not bound to an active node'}
  }
  if (!zebrunnerNodes.sameAddress(node.address, target.host)) {
    return {allowed: false, reason: `the host is not the address of node "${node.label}"`}
  }
  if (device.screenPort !== target.port) {
    return {allowed: false, reason: 'not the screen port of the device'}
  }
  return {allowed: true, reason: `bound to node "${node.label}"`}
}

// the use of the v1 screen tickets was logged
var v1Warned = false

function getScreenAuth(req: Request, res: Response) {
  var user = req.user
  if (!user) {
    return res.status(401).end()
  }
  var uri = req.headers['x-original-uri']
  var target = zebrunnerNodes.parseScreenUri(uri)

  function decide(device: DeviceDocument | null, node: NodeDocument | null) {
    var decision = screenDecision(user, target, device, node)
    if (!decision.allowed) {
      log.warn(
        'Refused the screen %s to %s: %s'
      , typeof uri === 'string' ? uri.slice(0, 300) : '(no X-Original-URI)'
      , user.email
      , decision.reason
      )
      return res.status(403).end()
    }
    // Fork (Zebrunner): the ticket is for this user, once (lib/util/zebrunner-nodes.ts): the device
    // unit takes it for the owner of the device then, or for an admin who does not use it
    if (zebrunnerNodes.v1Tickets() && !v1Warned) {
      v1Warned = true
      log.warn(
        'STF_SCREEN_TICKET_V1=true: the screen tickets are the reusable ones of the earlier ' +
        'nodes (60 s, any user); remove it once every node runs this version'
      )
    }
    var owner = Boolean(device!.owner && device!.owner.email === user.email)
    var ticket = zebrunnerNodes.screenTicket(
      node!.tokenHash
    , target!.serial
    , target!.port
    , {email: user.email, admin: !owner}
    )
    if (!ticket) {
      log.error(
        'Refused the screen of %s: node "%s" has no token hash', target!.serial, node!.label
      )
      return res.status(403).end()
    }
    res.set(SCREEN_TICKET_HEADER, ticket)
    return res.status(204).end()
  }

  if (!target) {
    return decide(null, null)
  }
  return dbapi.loadDeviceBySerial(target.serial)
    .then(function(device) {
      return Promise.resolve(device && device.node ? dbapi.loadNode(device.node) : null)
        .then(function(node) {
          return decide(device, node)
        })
    })
    .catch(internalError(res, 'check a screen'))
}

// The node token of an Authorization: Bearer header
function bearerToken(req: Request): string | null {
  var header = req.headers.authorization
  if (typeof header !== 'string') {
    return null
  }
  var match = /^Bearer (\S+)$/.exec(header)
  return match ? match[1]! : null
}

// selfNode <req> <res> <what>: the active node of the node token of the request (Authorization:
// Bearer), null after answering 401 for a missing or invalid token, 403 for a revoked node
function selfNode(req: Request, res: Response, what: string): Promise<NodeDocument | null> {
  var token = bearerToken(req)
  var label = zebrunnerNodes.tokenLabel(token)
  if (!label) {
    log.warn('Refused %s of a node to %s: no node token', what, req.ip)
    fail(res, 401)
    return Promise.resolve(null)
  }
  return Promise.resolve(dbapi.loadNode(label)).then(function(node) {
    if (!node || !zebrunnerNodes.sameHash(zebrunnerNodes.sha256(token!), node.tokenHash)) {
      log.warn('Refused %s of node "%s" to %s: invalid token', what, label, req.ip)
      fail(res, 401)
      return null
    }
    if (node.status !== 'active') {
      log.warn('Refused %s of the revoked node "%s" to %s', what, label, req.ip)
      fail(res, 403)
      return null
    }
    return node
  })
}

// GET /nodes/self: what STF knows of the node of the token, for the diagnostics of the node: 401
// for a missing or invalid token, 403 for a revoked node
function getNodeSelf(req: Request, res: Response) {
  return selfNode(req, res, 'the diagnostics')
    .then(function(node) {
      if (!node) {
        return null
      }
      return dbapi.loadNodeDevices(node.label).then(function(devices) {
        // Fork (Zebrunner): the label for the auth_request of stf-proxy (NODE_LABEL_HEADER)
        res.set(NODE_LABEL_HEADER, node.label)
        return res.status(200).json({
          label: node.label
        , address: node.address
        , status: node.status
        , lastSeenAt: iso(node.lastSeenAt)
        , devices: devices.map(function(device) {
            return {
              serial: device.serial
            , platform: device.platform || null
            , present: Boolean(device.present)
            , bound: isBoundTo(device, node)
            , screenPort: typeof device.screenPort === 'number' ? device.screenPort : null
            , connectPort: typeof device.connectPort === 'number' ? device.connectPort : null
            }
          })
        })
      })
    })
    .catch(internalError(res, 'answer the diagnostics of a node'))
}

// the longest note a node sets on its device, the rest of the message is cut
export const NODE_NOTE_MAX_LENGTH = DEVICE_NOTE_MAX_LENGTH

// The update of PUT /nodes/self/devices/{serial}, also wrapped in device (the form of Appium): a
// note and the status Unhealthy only, null when the body has neither or anything else
export function nodeDeviceUpdate(payload: unknown): {note?: string, unhealthy: boolean} | null {
  var fields = payload && typeof payload === 'object' && !Array.isArray(payload) ?
    payload as Record<string, unknown> :
    {}
  if (fields.device && typeof fields.device === 'object' && !Array.isArray(fields.device)) {
    fields = fields.device as Record<string, unknown>
  }
  var update: {note?: string, unhealthy: boolean} = {unhealthy: false}
  var known = 0
  if (Object.hasOwn(fields, 'note')) {
    if (typeof fields.note !== 'string') {
      return null
    }
    update.note = cleanDeviceNote(fields.note.slice(0, NODE_NOTE_MAX_LENGTH))!
    known++
  }
  if (Object.hasOwn(fields, 'status')) {
    if (typeof fields.status !== 'string' || fields.status.trim().toLowerCase() !== 'unhealthy') {
      return null
    }
    update.unhealthy = true
    known++
  }
  return known > 0 && known === Object.keys(fields).length ? update : null
}

// PUT /nodes/self/devices/{serial}: a node, with its token, marks its own device Unhealthy and
// sets its note (the errors of the device Appium meets, mcloud-agent): 400 for anything else, 404
// for a device not bound to the node. Instead of an access token of an admin of STF on the nodes
function putNodeSelfDevice(req: Request, res: Response) {
  var params = req.swagger.params as unknown as Record<string, {value: unknown} | undefined>
  var value = params.serial && params.serial.value
  var serial = typeof value === 'string' ? value : ''
  return selfNode(req, res, 'a device update')
    .then(function(node) {
      if (!node) {
        return null
      }
      var update = nodeDeviceUpdate(req.body)
      if (!serial || !update) {
        log.warn(
          'Refused a device update of node "%s": not a note or the status Unhealthy', node.label
        )
        return fail(res, 400)
      }
      return dbapi.loadDeviceBySerial(serial).then(function(device) {
        if (!device || !isBoundTo(device, node)) {
          log.warn(
            'Refused the update of device %s to node "%s": not bound to it', serial, node.label
          )
          return fail(res, 404)
        }
        var writes: PromiseLike<unknown>[] = []
        if (typeof update!.note === 'string') {
          writes.push(dbapi.setDeviceNote(serial, update!.note))
        }
        if (update!.unhealthy) {
          writes.push(dbapi.setDeviceStatusOverride(serial, wire.DeviceStatus.UNHEALTHY))
        }
        return Promise.all(writes).then(function() {
          log.info(
            'Node "%s" updated device %s:%s%s'
          , node.label
          , serial
          , update!.unhealthy ? ' Unhealthy' : ''
          , typeof update!.note === 'string' ? ' note' : ''
          )
          return res.status(200).json({success: true})
        })
      })
    })
    .catch(internalError(res, 'update a device of a node'))
}

export {
  checkNodeToken
, createNodeInvite
, deleteNode
, enrollNode
, getNodeKeys
, getNodeRelay
, getNodeSelf
, getNodeWireguard
, getNodes
, getScreenAuth
, putNodeSelfDevice
, revokeNode
, verifyNode
}
