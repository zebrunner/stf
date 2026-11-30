/**
* Copyright © 2019 contains code contributed by Orange SA, authors: Denis Barbaron - Licensed under the Apache license 2.0
**/

import util from 'util'

import syrup from '@devicefarmer/stf-syrup'
import Promise from 'bluebird'

import logger from '../../../util/logger.js'
import grouputil from '../../../util/grouputil.js'
import wire from '../../../wire/index.js'
import wireutil from '../../../wire/util.js'
import lifecycle from '../../../util/lifecycle.js'
import adbkeyutil from '../../../util/adbkeyutil.js'
import zebrunnerConnect from '../../../util/zebrunner-connect.js'
import type {ExtendedPublicKey, SocketOptions} from '@devicefarmer/adbkit'
import type {ConnectStartMessageFields, OwnerMessage} from '../../../types/wire.js'
import type {
  Adb
, ConnectPlugin
, DevicePluginOptions
, GroupPlugin
, Router
, SoloPlugin
, UrlFormat
, ZmqSocket
} from '../../../types/device-plugins.js'
import adbSyrup from '../support/adb.js'
import routerSyrup from '../support/router.js'
import pushSyrup from '../support/push.js'
import groupSyrup from './group.js'
import soloSyrup from './solo.js'
import urlformatSyrup from './util/urlformat.js'
import {ConnectServer} from './util/zebrunner-connect-server.js'
import type {RemoteAdbSocket} from './util/zebrunner-connect-server.js'

// Fork (Zebrunner): the addresses of the user kept for the allowlist (the browsers and the API clients of the
// user who asked for the remote debug while holding the device)
var MAX_ADDRESSES = 16
// a refused address is told to the user once in this time (adb retries every few seconds)
var REFUSAL_NOTICE_INTERVAL = 30000
// the notices of refusals in an interval and the addresses remembered for it: an unknown peer (any address of an
// IPv6 network) neither floods the owner nor grows the memory of the unit
var REFUSAL_NOTICES_PER_INTERVAL = 10
var REFUSAL_NOTICES_MAX = 256

export default syrup.serial()
  .dependency(adbSyrup)
  .dependency(routerSyrup)
  .dependency(pushSyrup)
  .dependency(groupSyrup)
  .dependency(soloSyrup)
  .dependency(urlformatSyrup)
  .define(function(
    options: DevicePluginOptions
  , adb: Adb
  , router: Router
  , push: ZmqSocket
  , group: GroupPlugin
  , solo: SoloPlugin
  , urlformat: UrlFormat
  ) {
    var log = logger.createLogger('device:plugins:connect')
    var plugin = Object.create(null) as ConnectPlugin
    var activeServer: ConnectServer | null = null
    // The owner's full adb public keys. A signature made with one of them is accepted at once, the
    // way a device accepts a key in its adb_keys, so the adb client reports "connected" instead of
    // falling back to sending its public key and reporting "failed to authenticate". The bridge
    // reads this array on every signature, so it is only ever changed in place. It holds nothing
    // but the current owner's keys, and the bridge stops when the owner leaves, so accepting a
    // signature from it is the same outcome the auth handler below would reach for that owner.
    var knownKeys: ExtendedPublicKey[] = []
    // Fork (Zebrunner): TLS and the allowlist of the remote debug, lib/util/zebrunner-connect.ts. The addresses
    // are the ones of the current owner only, they go with the owner (plugin.stop)
    var settings = zebrunnerConnect.connectSettings()
    var addresses: string[] = []
    var refusalNotices = new Map<string, number>()
    var noticeWindow = {start: 0, count: 0}

    log.info(
      'Remote debug: TLS %s, address allowlist %s%s%s'
    , settings.tls ? 'on' : 'off (STF_CONNECT_TLS)'
    , settings.allowlist ? 'on' : 'off (STF_CONNECT_ALLOWLIST)'
    , settings.allowEntries.length ? ', always allowed: ' + settings.allowEntries.join(' ') : ''
    , settings.proxyFromEntries.length ?
        ', the adb relay: ' + settings.proxyFromEntries.join(' ') : ''
    )

    plugin.port = options.connectPort
    plugin.url = urlformat(options.connectUrlPattern, plugin.port)

    function addKnownKey(key: ExtendedPublicKey) {
      var known = knownKeys.some(function(knownKey) {
        return knownKey.fingerprint === key.fingerprint
      })
      if (!known) {
        knownKeys.push(key)
      }
    }

    // Fork (Zebrunner): the addresses of a request of the current owner join the allowlist, the oldest
    // ones leave it past MAX_ADDRESSES
    function addAddresses(message: ConnectStartMessageFields) {
      var requested = message.addresses || []
      requested.forEach(function(value) {
        var address = zebrunnerConnect.normalizeAddress(value)
        if (address) {
          addresses = addresses.filter(function(known) {
            return known !== address
          }).concat(address).slice(-MAX_ADDRESSES)
        }
      })
      if (settings.allowlist && !addresses.length && !settings.allowEntries.length) {
        log.warn(
          'Remote debug of "%s" accepts no address: the request had none (MCloud older than the ' +
          'allowlist?), see STF_CONNECT_ALLOW and STF_CONNECT_ALLOWLIST'
        , options.serial
        )
      }
    }

    // Keys only count when they come for the current owner, so a stale or foreign request can not
    // let anybody else in without going through the auth handler.
    // Fork (Zebrunner): the same for the addresses of the allowlist
    function setKnownKeys(message: ConnectStartMessageFields | null) {
      return group.get()
        .then(function(currentGroup) {
          if (!message || message.email !== currentGroup.email) {
            return []
          }
          addAddresses(message)

          return Promise.map(message.adbPublicKeys || [], function(publicKey) {
            return Promise.resolve(adb.util.parsePublicKey(publicKey))
              .catch(function(err) {
                log.warn('Ignoring unparseable ADB public key', err.message)
                return null
              })
          })
        })
        .catch(grouputil.NoGroupError, function() {
          return []
        })
        .then(function(keys) {
          knownKeys.length = 0
          keys.forEach(function(key) {
            if (key) {
              addKnownKey(key)
            }
          })
        })
    }

    function encodePublicKey(key: ExtendedPublicKey) {
      try {
        return adbkeyutil.encodePublicKey(key)
      }
      catch (err) {
        log.warn('Unable to encode ADB public key "%s"', key.fingerprint, (err as Error).message)
        return null
      }
    }

    // Fork (Zebrunner): the user who holds the device learns that a connection from an address was
    // refused (the UI shows it next to the adb connect command), adb itself only says it failed
    function notifyRefusal(address: string) {
      var now = Date.now()
      if ((refusalNotices.get(address) || 0) + REFUSAL_NOTICE_INTERVAL > now) {
        return
      }
      if (now - noticeWindow.start >= REFUSAL_NOTICE_INTERVAL) {
        noticeWindow = {start: now, count: 0}
      }
      if (noticeWindow.count >= REFUSAL_NOTICES_PER_INTERVAL) {
        return
      }
      noticeWindow.count += 1
      if (refusalNotices.size >= REFUSAL_NOTICES_MAX) {
        refusalNotices.forEach(function(time, known) {
          if (time + REFUSAL_NOTICE_INTERVAL <= now) {
            refusalNotices.delete(known)
          }
        })
        if (refusalNotices.size >= REFUSAL_NOTICES_MAX) {
          refusalNotices.clear()
        }
      }
      refusalNotices.set(address, now)
      group.get()
        .then(function(currentGroup) {
          push.send([
            solo.channel
          , wireutil.envelope(new wire.ConnectRefusedMessage(
              options.serial
            , address
            , currentGroup.group
            ))
          ])
        })
        .catch(grouputil.NoGroupError, function() {
          return null
        })
    }

    // Fork (Zebrunner): what the UI shows about the remote debug next to the command
    function connectInfo() {
      return {
        tls: settings.tls
      , allowlist: settings.allowlist
      , addresses: settings.allowlist ? addresses.concat(settings.allowEntries) : []
      }
    }

    function listen() {
      return new Promise<string>(function(resolve, reject) {
        if (plugin.isRunning()) {
          resolve(plugin.url)
          return
        }

        // Fork (Zebrunner): the options of the bridge of adbkit, which gets its connections from
        // ConnectServer: the address is checked and the connection upgraded to TLS first
        // (lib/units/device/plugins/util/zebrunner-connect-server.ts)
        var bridgeOptions: SocketOptions = {
          knownPublicKeys: knownKeys
        , auth: function(key) {
            var resolve_!: () => void, reject_!: (err: Error) => void
            var promise = new Promise<void>(function(resolve, reject) {
              resolve_ = resolve
              reject_ = reject
            })
            // Sent along so the full key can be stored for the user it belongs to
            var publicKey = encodePublicKey(key)

            function notify() {
              group.get()
                .then(function(currentGroup) {
                  push.send([
                    solo.channel
                  , wireutil.envelope(new wire.JoinGroupByAdbFingerprintMessage(
                      options.serial
                    , key.fingerprint
                    , key.comment
                    , currentGroup.group
                    , publicKey
                    ))
                  ])
                })
                .catch(grouputil.NoGroupError, function() {
                  push.send([
                    solo.channel
                  , wireutil.envelope(new wire.JoinGroupByAdbFingerprintMessage(
                      options.serial
                    , key.fingerprint
                    , key.comment
                    , null
                    , publicKey
                    ))
                  ])
                })
            }

            function joinListener(group: OwnerMessage, identifier?: string) {
              if (identifier !== key.fingerprint) {
                reject_(new Error('Somebody else took the device'))
              }
            }

            function autojoinListener(identifier: string, joined: boolean) {
              if (identifier === key.fingerprint) {
                if (joined) {
                  // Later connections in this session go through without the round trip
                  addKnownKey(key)
                  resolve_()
                }
                else {
                  reject_(new Error('Device is already in use'))
                }
              }
            }

            group.on('join', joinListener)
            group.on('autojoin', autojoinListener)
            router.on(wire.AdbKeysUpdatedMessage, notify)

            notify()

            return promise
              .timeout(120000)
              .finally(function() {
                group.removeListener('join', joinListener)
                group.removeListener('autojoin', autojoinListener)
                router.removeListener(wire.AdbKeysUpdatedMessage, notify)
              })
          }
        }

        var auth = bridgeOptions.auth!
        var server = new ConnectServer({
          settings: settings
        , bridge: adb.createTcpUsbBridge(options.serial, bridgeOptions)
        , knownKeys: function() {
            return knownKeys
          }
        , auth: auth
        , parsePublicKey: function(key) {
            return adb.util.parsePublicKey(key)
          }
        , addresses: function() {
            return addresses
          }
        , onRefused: notifyRefusal
        , log: log
        })

        server.on('listening', function() {
          resolve(plugin.url)
        })

        server.on('connection', function(conn: RemoteAdbSocket) {
          log.info('New remote ADB connection from %s', conn.remoteAddress)
          conn.on('userActivity', function() {
            group.keepalive()
          })
        })

        server.on('error', reject)

        log.info(util.format('Listening on port %d', plugin.port))
        server.listen(plugin.port)

        activeServer = server
        lifecycle.share('Remote ADB', activeServer!)
      })
    }

    plugin.start = function(message) {
      return setKnownKeys(message).then(function() {
        return listen()
      })
    }

    plugin.stop = Promise.method(function() {
      knownKeys.length = 0
      addresses = []
      refusalNotices.clear()
      if (plugin.isRunning()) {
        activeServer!.close()
        activeServer!.end()
        activeServer = null
      }
    })

    plugin.end = Promise.method(function() {
      if (plugin.isRunning()) {
        activeServer!.end()
      }
    })

    plugin.isRunning = function() {
      return !!activeServer
    }

    lifecycle.observe(plugin.stop)
    group.on('leave', plugin.stop)

    router
      .on(wire.ConnectStartMessage, function(channel, message) {
        var reply = wireutil.reply(options.serial)
        plugin.start(message)
          .then(function(url) {
            push.send([
              channel
            , reply.okay(url, connectInfo())
            ])

            // Update DB
            push.send([
              channel
            , wireutil.envelope(new wire.ConnectStartedMessage(
                options.serial
              , url
              ))
            ])
            log.important('Remote Connect Started for device "%s" at "%s"', options.serial, url)
          })
          .catch(function(err) {
            log.error('Unable to start remote connect service', err.stack)
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })
      .on(wire.ConnectStopMessage, function(channel) {
        var reply = wireutil.reply(options.serial)
        plugin.stop()
          .then(function() {
            push.send([
              channel
            , reply.okay()
            ])
            // Update DB
            push.send([
              channel
            , wireutil.envelope(new wire.ConnectStoppedMessage(
                options.serial
              ))
            ])
            log.important('Remote Connect Stopped for device "%s"', options.serial)
          })
          .catch(function(err) {
            log.error('Failed to stop connect service', err.stack)
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })

    return(plugin)
  })
