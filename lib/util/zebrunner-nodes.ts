/**
* Fork (Zebrunner): the identifiers and secrets of the enrolled device hosts ("nodes",
* ZEBRUNNER.md#nodes-enrollment).
*
* - label: the unique name of a node, `^[a-z0-9][a-z0-9-]{0,39}$`;
* - node token: `mcn1.<label>.<secret>`, the secret 32 random bytes in base64url; the server keeps
*   sha256(token) only;
* - invite: `mci1.<secret>`, single use, the server keeps sha256(invite) only;
* - address: the host the server connects to (STF_PROVIDER_HOST of the node), an IPv4 address or a
*   host name;
* - node proof: the HMAC-SHA256 of the registration of a device, keyed with the raw sha256 of the
*   node token;
* - WireGuard key (the opt-in tunnel of the nodes): base64 of 32 bytes, as `wg pubkey` prints it.
*
* Secrets are compared through their hashes in constant time; none of them is ever logged.
**/

import crypto from 'crypto'

export const LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/
export const NODE_TOKEN = /^mcn1\.([a-z0-9][a-z0-9-]{0,39})\.([A-Za-z0-9_-]{43})$/
export const INVITE = /^mci1\.[A-Za-z0-9_-]{43}$/
export const PUBLIC_KEY = /^[0-9a-fA-F]{64}$/
const HASH = /^[0-9a-f]{64}$/

export const INVITE_TTL_MINUTES = 60
export const INVITE_MAX_TTL_MINUTES = 1440

// The static paths of /api/v1/nodes/...: DELETE /nodes/{label} could not reach a node of these
// labels
export const RESERVED_LABELS = ['enroll', 'invites', 'relay', 'self', 'verify']

// The host names that are this host or the metadata service of a cloud, by name
const FORBIDDEN_HOSTS = new RegExp('^(' + [
  'localhost'
, '.*\\.localhost'
, 'localhost\\.localdomain'
, 'ip6-localhost'
, 'ip6-loopback'
, 'metadata'
, 'metadata\\.google\\.internal'
, 'instance-data'
, 'instance-data\\.ec2\\.internal'
].join('|') + ')$')
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && LABEL.test(value) && RESERVED_LABELS.indexOf(value) === -1
}

export function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

// sameHash <a> <b>: whether two sha256 hex strings are equal, in constant time
export function sameHash(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !HASH.test(a) || !HASH.test(b)) {
    return false
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

// sameSecret <given> <expected>: whether a secret equals the expected one, compared through their
// hashes, so neither the time nor the length tells anything
export function sameSecret(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !given || !expected) {
    return false
  }
  return sameHash(sha256(given), sha256(expected))
}

function secret(): string {
  return crypto.randomBytes(32).toString('base64url')
}

export function generateNodeToken(label: string): string {
  return `mcn1.${label}.${secret()}`
}

export function generateInvite(): string {
  return `mci1.${secret()}`
}

// The label of a node token, null for anything else
export function tokenLabel(token: unknown): string | null {
  if (typeof token !== 'string') {
    return null
  }
  const match = NODE_TOKEN.exec(token)
  return match ? match[1]! : null
}

export function isInvite(value: unknown): value is string {
  return typeof value === 'string' && INVITE.test(value)
}

function ipv4Allowed(octets: number[], loopback: boolean): boolean {
  const [a, b] = octets as [number, number, number, number]
  if (a === 127) {
    return loopback
  }
  if (a === 0 || a >= 224) {
    // this network and 0.0.0.0, loopback, multicast, reserved and broadcast
    return false
  }
  // link-local, the metadata services of the clouds (169.254.169.254)
  return !(a === 169 && b === 254)
}

// normalizeAddress <value>: the address of a node in lower case, null when it is not an IPv4
// address or a host name (a scheme, a port, a path, an IPv6 address) or a forbidden one: loopback,
// link-local, metadata, 0.0.0.0, multicast
// (loopback: also 127/8 and localhost, for `stf node-add` of a development or test setup)
export function normalizeAddress(
  value: unknown
, options: {loopback?: boolean} = {}
): string | null {
  if (typeof value !== 'string' || !value || value.length > 253) {
    return null
  }
  const address = value.toLowerCase()
  const ipv4 = IPV4.exec(address)
  if (ipv4) {
    const parts = ipv4.slice(1)
    if (parts.some(function(part) {
      return part.length > 1 && part.startsWith('0')
    })) {
      return null
    }
    const octets = parts.map(Number)
    if (octets.some(function(octet) {
      return octet > 255
    })) {
      return null
    }
    return ipv4Allowed(octets, Boolean(options.loopback)) ? address : null
  }
  const labels = address.split('.')
  if (!labels.every(function(label) {
    return HOST_LABEL.test(label)
  })) {
    return null
  }
  // 1.2.3, 10.1 and the like are IPv4 addresses for some resolvers
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) {
    return null
  }
  if (options.loopback && address === 'localhost') {
    return address
  }
  return FORBIDDEN_HOSTS.test(address) ? null : address
}

export function sameAddress(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}

// The opt-in WireGuard tunnel between the head and its nodes (ZEBRUNNER.md#wireguard-tunnel): a
// key is the base64 of 32 bytes (`wg genkey`, `wg pubkey`)
export const WG_PUBLIC_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/
// the nodes are behind NAT: they keep their side of the tunnel open
export const WG_PERSISTENT_KEEPALIVE = 25

export function isWgPublicKey(value: unknown): value is string {
  return typeof value === 'string' && WG_PUBLIC_KEY.test(value)
}

// The number of a dotted IPv4 address (no leading zeros), null for anything else
function ipv4Number(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null
  }
  const match = IPV4.exec(value)
  if (!match) {
    return null
  }
  const parts = match.slice(1)
  if (parts.some(function(part) {
    return (part.length > 1 && part.startsWith('0')) || Number(part) > 255
  })) {
    return null
  }
  return parts.reduce(function(number, part) {
    return number * 256 + Number(part)
  }, 0)
}

export interface Cidr {
  // the address of the network and its prefix length
  network: number
  prefix: number
  cidr: string
}

function maskOf(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
}

// parseCidr <value>: an IPv4 network `a.b.c.d/n`, null for anything else or a network with host
// bits set (10.234.0.1/24)
export function parseCidr(value: unknown): Cidr | null {
  if (typeof value !== 'string') {
    return null
  }
  const match = /^([0-9.]+)\/([0-9]{1,2})$/.exec(value)
  if (!match || (match[2]!.length > 1 && match[2]!.startsWith('0'))) {
    return null
  }
  const network = ipv4Number(match[1])
  const prefix = Number(match[2])
  if (network === null || prefix > 32 || ((network & ~maskOf(prefix)) >>> 0) !== 0) {
    return null
  }
  return {network: network, prefix: prefix, cidr: value}
}

// inCidr <address> <cidr>: whether an IPv4 address is in the network
export function inCidr(address: unknown, cidr: Cidr | string): boolean {
  const network = typeof cidr === 'string' ? parseCidr(cidr) : cidr
  const number = ipv4Number(address)
  if (!network || number === null) {
    return false
  }
  return ((number & maskOf(network.prefix)) >>> 0) === network.network
}

// isHostOf <address> <cidr>: whether an IPv4 address is a host of the network: in it, and neither
// the address of the network nor its broadcast address (but in a /31 or /32)
export function isHostOf(address: unknown, cidr: Cidr | string): boolean {
  const network = typeof cidr === 'string' ? parseCidr(cidr) : cidr
  if (!network || !inCidr(address, network)) {
    return false
  }
  if (network.prefix >= 31) {
    return true
  }
  const number = ipv4Number(address)!
  const broadcast = (network.network | ~maskOf(network.prefix)) >>> 0
  return number !== network.network && number !== broadcast
}

// The options of the tunnel of the API unit, --nodes-wg-*
export interface WireguardOptions {
  endpoint?: string | null | undefined
  publicKey?: string | null | undefined
  serverAddress?: string | null | undefined
  network?: string | null | undefined
}

// What the head tells an enrolling node of the tunnel
export interface WireguardSettings {
  // host:port, the public UDP endpoint of the head
  endpoint: string
  // the WireGuard public key of the head
  publicKey: string
  // the WireGuard address of the head
  serverAddress: string
  // the network of the tunnel, the address of every node is in it
  network: string
}

const WG_OPTIONS: Array<[keyof WireguardOptions, string]> = [
  ['endpoint', '--nodes-wg-endpoint']
, ['publicKey', '--nodes-wg-public-key']
, ['serverAddress', '--nodes-wg-server-address']
, ['network', '--nodes-wg-network']
]

function isEndpoint(value: string): boolean {
  const match = /^(.+):([0-9]{1,5})$/.exec(value)
  if (!match) {
    return false
  }
  const port = Number(match[2])
  const host = match[1]!
  return port >= 1 && port <= 65535 &&
    (Boolean(normalizeAddress(host, {loopback: true})) || /^\[[0-9a-fA-F:.]+\]$/.test(host))
}

// wireguardSettings <options>: the tunnel of the nodes: settings null and no error when none of the
// options is set (off), else all of them valid, or the error (it never has the values)
export function wireguardSettings(
  options: WireguardOptions | null | undefined
): {settings: WireguardSettings | null, error: string | null} {
  const given = options || {}
  const set = WG_OPTIONS.filter(function([field]) {
    return Boolean(given[field])
  })
  if (!set.length) {
    return {settings: null, error: null}
  }
  const missing = WG_OPTIONS.filter(function([field]) {
    return !given[field]
  })
  if (missing.length) {
    return {
      settings: null
    , error: 'the WireGuard tunnel of the nodes needs all of the options --nodes-wg-*, missing: ' +
        missing.map(function([, name]) {
          return name
        }).join(', ')
    }
  }
  const network = parseCidr(given.network)
  let invalid: string | null = null
  if (!isEndpoint(given.endpoint!)) {
    invalid = '--nodes-wg-endpoint is not <host>:<port>'
  }
  else if (!isWgPublicKey(given.publicKey)) {
    invalid = '--nodes-wg-public-key is not a WireGuard key (base64 of 32 bytes)'
  }
  else if (!network || network.prefix < 8 || network.prefix > 30) {
    invalid = '--nodes-wg-network is not an IPv4 network <address>/<8..30>'
  }
  else if (!isHostOf(given.serverAddress, network)) {
    invalid = '--nodes-wg-server-address is not an IPv4 address of a host of --nodes-wg-network'
  }
  if (invalid) {
    return {settings: null, error: invalid}
  }
  return {
    settings: {
      endpoint: given.endpoint!.toLowerCase()
    , publicKey: given.publicKey!
    , serverAddress: given.serverAddress!
    , network: network!.cidr
    }
  , error: null
  }
}

// isWgNodeAddress <address> <settings>: whether an address can be the address of a node in the
// tunnel: a host of its network, not the head
export function isWgNodeAddress(address: unknown, settings: WireguardSettings): boolean {
  return isHostOf(address, settings.network) && address !== settings.serverAddress
}

export interface ProofFields {
  serial: string
  providerHost: string
  screenPort: number
  connectPort: number
}

export function proofMessage(fields: ProofFields): string {
  return `v1|${fields.serial}|${fields.providerHost}|${fields.screenPort}|${fields.connectPort}`
}

function proofWithKey(key: Buffer, fields: ProofFields): string {
  return crypto.createHmac('sha256', key).update(proofMessage(fields)).digest('hex')
}

// The node proof of the registration of a device: hex HMAC-SHA256(key = raw sha256(token), the
// fields)
export function nodeProof(token: string, fields: ProofFields): string {
  return proofWithKey(crypto.createHash('sha256').update(token).digest(), fields)
}

// verifyNodeProof <tokenHash> <proof> <fields>: whether the proof was made with the token of the
// hash
export function verifyNodeProof(tokenHash: string, proof: unknown, fields: ProofFields): boolean {
  if (typeof proof !== 'string' || !HASH.test(proof) || !HASH.test(tokenHash)) {
    return false
  }
  return sameHash(proofWithKey(Buffer.from(tokenHash, 'hex'), fields), proof)
}

// The node binding a device unit sends with its registration: the label and the proof when the
// container has a node token (STF_NODE_TOKEN), the host of the provider in any case
export interface DeviceBinding {
  node: string | null
  nodeProof: string | null
  providerHost: string | null
}

export function deviceBinding(
  token: string | null | undefined
, fields: Omit<ProofFields, 'providerHost'> & {providerHost?: string | null | undefined}
): DeviceBinding & {warning?: string} {
  const providerHost = fields.providerHost || null
  if (!token) {
    return {
      node: null
    , nodeProof: null
    , providerHost: providerHost
    , warning: 'STF_NODE_TOKEN is not set: STF rejects the devices of a host that is not an ' +
        'enrolled node'
    }
  }
  const label = tokenLabel(token)
  if (!label) {
    return {
      node: null
    , nodeProof: null
    , providerHost: providerHost
    , warning: 'STF_NODE_TOKEN is not a node token (mcn1.<label>.<secret>): STF rejects the ' +
        'devices of this host'
    }
  }
  if (!providerHost) {
    return {
      node: null
    , nodeProof: null
    , providerHost: null
    , warning: 'The host of the provider is not known (STF_PROVIDER_HOST): STF rejects the ' +
        'devices of this host'
    }
  }
  return {
    node: label
  , nodeProof: nodeProof(token, {
      serial: fields.serial
    , providerHost: providerHost
    , screenPort: fields.screenPort
    , connectPort: fields.connectPort
    })
  , providerHost: providerHost
  }
}

// The screen ticket: stf-api gives it to stf-proxy with a screen it allows (GET
// /zebrunner/screen-auth), stf-proxy passes it to the node in SCREEN_TICKET_HEADER and the
// WebSocket of the screen on the node takes only a valid one, so the screen port of a device is no
// screen for the other hosts of its network. The key of its HMAC-SHA256 is the raw sha256 of the
// node token: stf-api has the hash of the token, the node the token.
// v2.<expiry, unix seconds>.<nonce, 32 hex>.<o|a><sha256 hex of the email of the user>.<hex MAC of
// screen|v2|<serial>|<port>|<expiry>|<nonce>|<o|a><hash>>: the device unit takes it once (the nonce),
// until its expiry (SCREEN_TICKET_TTL_SECONDS), for a user who is the owner of the device then (o),
// or for an admin of STF (a); a ticket made for a user is no screen once another one uses the device.
// It is not bound to the address of the browser: the node sees stf-proxy, never the browser.
// v1.<expiry>.<hex MAC of screen|v1|<serial>|<port>|<expiry>> (60 s, reusable, any user): the API unit
// makes it only with STF_SCREEN_TICKET_V1=true, for the nodes of an earlier version; the device units
// still take it, as only the head makes tickets: without the variable there is no v1 ticket to take
export const SCREEN_TICKET_HEADER = 'x-mcloud-screen-ticket'

// Fork (Zebrunner): GET /nodes/self names the node of the token in NODE_LABEL_HEADER too, so the
// auth_request of stf-proxy for the MDM paths of the nodes passes it to mcloud-mdm (nginx reads the
// headers of an auth answer, not its body): mcloud-mdm acts only on the devices bound to that node
// (MDM_ENFORCE_NODE_BINDING of mcloud)
export const NODE_LABEL_HEADER = 'x-mcloud-node'
export const SCREEN_TICKET_TTL_SECONDS = 30
// how far the clock of a node may be behind the one of the head
export const SCREEN_TICKET_SKEW_SECONDS = 30
const V1_TICKET_TTL_SECONDS = 60
// the API unit makes v1 tickets, for the nodes of an earlier version
export const SCREEN_TICKET_V1 = 'STF_SCREEN_TICKET_V1'
const SCREEN_TICKET_1 = /^v1\.([0-9]{1,12})\.([0-9a-f]{64})$/
const SCREEN_TICKET_2 = /^v2\.([0-9]{1,12})\.([0-9a-f]{32})\.([oa][0-9a-f]{64})\.([0-9a-f]{64})$/
// the nonces of the tickets a device unit took, until their expiry; a ticket beyond it is refused
const MAX_USED_TICKETS = 10000
const usedTickets = new Map<string, number>()

export function v1Tickets(): boolean {
  return process.env[SCREEN_TICKET_V1] === 'true'
}

function screenTicketMac(key: Buffer, message: string): string {
  return crypto.createHmac('sha256', key).update(message).digest('hex')
}

// The user a screen ticket is for: the owner of the device, or an admin of STF who does not use it
export interface ScreenUser {
  email: string
  admin: boolean
}

// screenTicket <tokenHash> <serial> <port> <user> [now, ms] [v1]: the ticket of the screen for the
// node of the hash and the user, null without a valid hash or a user
export function screenTicket(
  tokenHash: unknown
, serial: string
, port: number
, user: ScreenUser | null
, now: number = Date.now()
, v1: boolean = v1Tickets()
): string | null {
  if (typeof tokenHash !== 'string' || !HASH.test(tokenHash)) {
    return null
  }
  const key = Buffer.from(tokenHash, 'hex')
  if (v1) {
    const expiry = Math.floor(now / 1000) + V1_TICKET_TTL_SECONDS
    return `v1.${expiry}.${screenTicketMac(key, `screen|v1|${serial}|${port}|${expiry}`)}`
  }
  if (!user || typeof user.email !== 'string' || !user.email) {
    return null
  }
  const expiry = Math.floor(now / 1000) + SCREEN_TICKET_TTL_SECONDS
  const nonce = crypto.randomBytes(16).toString('hex')
  const subject = (user.admin ? 'a' : 'o') + sha256(user.email)
  const mac = screenTicketMac(key, `screen|v2|${serial}|${port}|${expiry}|${nonce}|${subject}`)
  return `v2.${expiry}.${nonce}.${subject}.${mac}`
}

// What a valid screen ticket says
export interface ScreenTicketClaims {
  version: 1 | 2
  expiry: number
  // v2 only
  nonce: string | null
  admin: boolean
  userHash: string | null
}

// readScreenTicket <token> <ticket> <serial> <port> [now, ms] [v1]: the claims of a ticket STF made
// for the screen with the hash of the node token that has not expired, null for any other (and for
// a v1 one without v1)
export function readScreenTicket(
  token: unknown
, ticket: unknown
, serial: string
, port: number
, now: number = Date.now()
, v1: boolean = true
): ScreenTicketClaims | null {
  if (typeof token !== 'string' || !tokenLabel(token) || typeof ticket !== 'string') {
    return null
  }
  const key = crypto.createHash('sha256').update(token).digest()
  const seconds = now / 1000
  const v2 = SCREEN_TICKET_2.exec(ticket)
  if (v2) {
    const expiry = Number(v2[1])
    const message = `screen|v2|${serial}|${port}|${expiry}|${v2[2]}|${v2[3]}`
    if (expiry < seconds ||
      expiry > seconds + SCREEN_TICKET_TTL_SECONDS + SCREEN_TICKET_SKEW_SECONDS ||
      !sameHash(screenTicketMac(key, message), v2[4])) {
      return null
    }
    return {
      version: 2
    , expiry: expiry
    , nonce: v2[2]!
    , admin: v2[3]!.startsWith('a')
    , userHash: v2[3]!.slice(1)
    }
  }
  const legacy = v1 ? SCREEN_TICKET_1.exec(ticket) : null
  if (legacy) {
    const expiry = Number(legacy[1])
    if (expiry < seconds || expiry > seconds + 2 * V1_TICKET_TTL_SECONDS ||
      !sameHash(screenTicketMac(key, `screen|v1|${serial}|${port}|${expiry}`), legacy[2])) {
      return null
    }
    return {version: 1, expiry: expiry, nonce: null, admin: false, userHash: null}
  }
  return null
}

// verifyScreenTicket <token> <ticket> <serial> <port> [now, ms]: whether the ticket was made for
// the screen by STF with the hash of the node token and has not expired (not whether it was used)
export function verifyScreenTicket(
  token: unknown
, ticket: unknown
, serial: string
, port: number
, now: number = Date.now()
): boolean {
  return readScreenTicket(token, ticket, serial, port, now) !== null
}

// takeTicket <nonce> <expiry> [now, ms]: false for a nonce taken before (or more of them than
// MAX_USED_TICKETS unexpired), else true, the nonce kept until its expiry
function takeTicket(nonce: string, expiry: number, now: number): boolean {
  const seconds = now / 1000
  usedTickets.forEach(function(until, used) {
    if (until < seconds) {
      usedTickets.delete(used)
    }
  })
  if (usedTickets.has(nonce) || usedTickets.size >= MAX_USED_TICKETS) {
    return false
  }
  usedTickets.set(nonce, expiry)
  return true
}

function isLoopback(address: unknown): boolean {
  return typeof address === 'string' &&
    (/^(::ffff:)?127\./.test(address) || address === '::1')
}

export interface ScreenClient {
  headers: Record<string, string | string[] | undefined>
  socket: {remoteAddress?: string | undefined}
}

// STF_SCREEN_WITHOUT_TICKET=true: the screen WebSocket takes any client, for a standalone STF
// whose browsers connect to the screen ports themselves (docker-compose.yaml), never for MCloud
export const SCREEN_WITHOUT_TICKET = 'STF_SCREEN_WITHOUT_TICKET'

// screenClientRefusal <request> <token> <serial> <port> <owner> [now, ms] [open]: null when the
// WebSocket of the screen of a device unit takes the request, else the reason (for the log): a valid
// screen ticket from stf-proxy, not used before, for the owner of the device (the email of its
// current group, null without one) or an admin; or a client of the container itself (the broadcast
// of the screen, entrypoint.sh of mcloud-device). Without a node token no other client is taken,
// unless the screens are open (STF_SCREEN_WITHOUT_TICKET). A ticket it takes is used up
export function screenClientRefusal(
  req: ScreenClient
, token: unknown
, serial: string
, port: number
, owner: string | null
, now: number = Date.now()
, open: boolean = process.env[SCREEN_WITHOUT_TICKET] === 'true'
): string | null {
  if (open || isLoopback(req.socket.remoteAddress)) {
    return null
  }
  const claims = readScreenTicket(token, req.headers[SCREEN_TICKET_HEADER], serial, port, now)
  if (!claims) {
    return 'no valid screen ticket'
  }
  if (claims.version === 1) {
    return null
  }
  if (!claims.admin && (!owner || sha256(owner) !== claims.userHash)) {
    return 'the screen ticket is for a user who does not use the device now'
  }
  if (!takeTicket(claims.nonce!, claims.expiry, now)) {
    return 'the screen ticket was used before'
  }
  return null
}

// screenClientAllowed: whether screenClientRefusal takes the request (and uses up its ticket)
export function screenClientAllowed(
  req: ScreenClient
, token: unknown
, serial: string
, port: number
, owner: string | null
, now: number = Date.now()
, open: boolean = process.env[SCREEN_WITHOUT_TICKET] === 'true'
): boolean {
  return screenClientRefusal(req, token, serial, port, owner, now, open) === null
}

// The group plugin of a device unit, its current owner
interface OwnedDevice {
  get(): PromiseLike<{email: string}>
}

// screenVerifier <serial> <port> <group> <warn>: the verifyClient of the screen WebSocket of a device
// unit (ws): screenClientRefusal with the node token of the unit (STF_NODE_TOKEN) and the owner of
// the device now (none when the group plugin has no group); a refusal is logged with its reason,
// answered 401
export function screenVerifier(
  serial: string
, port: number
, group: OwnedDevice
, warn: (format: string, ...args: unknown[]) => void
) {
  return function(
    info: {req: ScreenClient}
  , done: (result: boolean, code?: number) => void
  ) {
    new Promise<{email: string}>(function(resolve) {
      resolve(group.get())
    }).then(
      function(owner) {
        return owner && typeof owner.email === 'string' ? owner.email : null
      }
    , function() {
        return null
      }
    ).then(function(owner) {
      const refusal = screenClientRefusal(
        info.req
      , process.env.STF_NODE_TOKEN
      , serial
      , port
      , owner
      )
      if (refusal) {
        warn('Refused the screen to %s: %s', info.req.socket.remoteAddress, refusal)
        done(false, 401)
        return
      }
      done(true)
    })
  }
}

// screenClientOfUser <request>: whether a client of the screen WebSocket is the screen of a user (a
// ticket of stf-proxy, or any client of an open screen), not the container itself: the device unit
// closes such a client when the user leaves the device, as the ticket admits a user once only
export function screenClientOfUser(req: {socket: {remoteAddress?: string | undefined}}): boolean {
  return !isLoopback(req.socket.remoteAddress)
}

export interface ScreenTarget {
  host: string
  serial: string
  port: number
}

// parseScreenUri <uri>: the host, serial and port of a screen URI /d/<host>/<serial>/<port>/ of
// stf-proxy, null for anything else
export function parseScreenUri(uri: unknown): ScreenTarget | null {
  if (typeof uri !== 'string') {
    return null
  }
  const match = /^\/d\/([^/?#]+)\/([^/?#]+)\/([0-9]{1,5})\/(?:[?#].*)?$/.exec(uri)
  if (!match) {
    return null
  }
  try {
    const host = decodeURIComponent(match[1]!).toLowerCase()
    const serial = decodeURIComponent(match[2]!)
    const port = Number(match[3])
    if (!host || !serial || port < 1 || port > 65535 || /[/\s]/.test(host)) {
      return null
    }
    return {host: host, serial: serial, port: port}
  }
  catch (err) {
    return null
  }
}

export default {
  INVITE_MAX_TTL_MINUTES
, INVITE_TTL_MINUTES
, NODE_LABEL_HEADER
, RESERVED_LABELS
, SCREEN_TICKET_HEADER
, SCREEN_TICKET_SKEW_SECONDS
, SCREEN_TICKET_V1
, SCREEN_WITHOUT_TICKET
, SCREEN_TICKET_TTL_SECONDS
, WG_PERSISTENT_KEEPALIVE
, deviceBinding
, generateInvite
, generateNodeToken
, inCidr
, isHostOf
, isInvite
, isLabel
, isWgNodeAddress
, isWgPublicKey
, nodeProof
, normalizeAddress
, parseCidr
, parseScreenUri
, proofMessage
, sameAddress
, sameHash
, sameSecret
, readScreenTicket
, screenClientAllowed
, screenClientOfUser
, screenClientRefusal
, screenVerifier
, screenTicket
, sha256
, tokenLabel
, v1Tickets
, verifyNodeProof
, verifyScreenTicket
, wireguardSettings
}
