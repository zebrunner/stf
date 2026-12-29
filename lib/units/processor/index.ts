/**
* Copyright © 2019-2025 contains code contributed by Orange SA, authors: Denis Barbaron - Licensed under the Apache license 2.0
**/

import Promise from 'bluebird'

import logger from '../../util/logger.js'
import wire from '../../wire/index.js'
import wirerouter from '../../wire/router.js'
import wireutil from '../../wire/util.js'
import db from '../../db/index.js'
import dbapi from '../../db/api.js'
import lifecycle from '../../util/lifecycle.js'
import deviceutil from '../../util/deviceutil.js'
import srv from '../../util/srv.js'
import zmqutil from '../../util/zmqutil.js'
import type {DeviceDocument, UserIdentity} from '../../types/stf.js'
import type {WriteResult} from 'rethinkdb'
import adbutil from '../../util/adbutil.js'
import zebrunnerNodes, {type Sender} from './zebrunner-nodes.js'
import zebrunnerSenders from './zebrunner-senders.js'
import zebrunnerRecipients, {type Recipient} from './zebrunner-recipients.js'
import zebrunnerSeal from '../../util/zebrunner-seal.js'
import {NOT_RESPONDING} from '../../util/zebrunner-device-status.js'
import zebrunnerBattery, {type LowBatteryPolicy} from '../../util/zebrunner-battery.js'

var adb = adbutil()

// Fork (Zebrunner): a device marked not-responding is asked this often whether it answers again
export const PROBE_INTERVAL = 30000

interface ProcessorOptions {
  name?: string
  autoRestoreOwner: boolean
  // Fork (Zebrunner): host used to build iOS screen WebSocket URLs
  publicIp: string
  // Fork (Zebrunner): lib/util/zebrunner-battery.ts, the defaults without it
  lowBattery?: LowBatteryPolicy
  // Fork (Zebrunner): how often a device marked not-responding is asked (ms), PROBE_INTERVAL
  probeInterval?: number
  endpoints: {
    appDealer: string[]
    devDealer: string[]
  }
}


export default db.ensureConnectivity(function(options: ProcessorOptions) {
  var log = logger.createLogger('processor')

  if (options.name) {
    logger.setGlobalIdentifier(options.name)
  }

  // Said out loud because it is fleet-wide policy set per process: a fleet whose processors
  // disagree restores an arbitrary subset of departures, with nothing else to show for it.
  log.info('Automatic owner restore is %s', options.autoRestoreOwner ? 'on' : 'off')

  // App side
  var appDealer = zmqutil.socket('dealer')
  Promise.map(options.endpoints.appDealer, function(endpoint) {
    return srv.resolve(endpoint).then(function(records) {
      return srv.attempt(records, function(record) {
        log.info('App dealer connected to "%s"', record.url)
        appDealer.connect(record.url)
        return Promise.resolve(true)
      })
    })
  })
  .catch(function(err) {
    log.fatal('Unable to connect to app dealer endpoint', err)
    lifecycle.fatal()
  })

  // Device side
  var devDealer = zmqutil.socket('dealer')

  // Fork (Zebrunner): the node of the messages of the devices
  // (lib/units/processor/zebrunner-senders.ts) and the nodes that read the messages to them
  // (lib/units/processor/zebrunner-recipients.ts)

  // the node that sent the message being handled, for the replies to it: encrypted for a node, as
  // they are for a unit without a seal (a node of an earlier image cannot decrypt; its new device
  // has no binding yet, the table would send the reply nowhere)
  function replyTo(sender: Sender | null): Recipient[] {
    return sender && sender.kind === 'node' ?
      [{node: sender.label, sealed: true}] :
      zebrunnerRecipients.AS_THEY_ARE
  }

  var recipients = zebrunnerRecipients.createRecipients(dbapi, log)
  var senders = zebrunnerSenders.createSenderGuard(dbapi, log, {
    serverKey: zebrunnerSeal.serverKey(process.env.STF_ZMQ_CURVE_SECRET_KEY)
  , refused: function(refusal) {
      // a device another node holds is not introduced, its provider still gets the ack it exits
      // without
      if (refusal.sender && refusal.type === wire.MessageType.DeviceIntroductionMessage) {
        var message = refusal.message as unknown as {serial: string, provider: {channel: string}}
        recipients.send(devDealer, [
          message.provider.channel
        , wireutil.envelope(new wire.DeviceRegisteredMessage(message.serial))
        ], replyTo(refusal.sender))
      }
    }
  })

  // the binding, the channel or the owner of a device changed
  function changed(serial: string) {
    return function() {
      senders.forget(serial)
      recipients.invalidate()
    }
  }

  // Fork (Zebrunner): the unit of the device answered its group, so a device marked unhealthy for not
  // answering a reservation is online again (lib/util/zebrunner-device-status.ts); the UI is told
  function answered(serial: string) {
    dbapi.recoverDeviceStatus(serial, wire.DeviceStatus.UNHEALTHY, NOT_RESPONDING)
      .then(function(stats) {
        if (stats.replaced) {
          log.info('Device "%s" answered again, it is no longer unhealthy', serial)
          appDealer.send([
            wireutil.global
          , wireutil.envelope(new wire.DeviceStatusMessage(serial, wire.DeviceStatus.ONLINE, 0))
          ])
        }
      })
      .catch(function(err) {
        log.error('Unable to recover the status of device "%s"', serial, err.stack)
      })
  }

  // Fork (Zebrunner): a device marked not-responding gets no group message any more (mcloud-grid does
  // not reserve an unhealthy device), so its unit could never answer one. It is asked a read-only
  // request every probeInterval instead, in a transaction on a private channel: any answer of the
  // device on it clears the mark (answered). Android reads its ringer mode, iOS refuses it at once.
  // The request is encrypted for the node of the device as any message to its channel, so another
  // node cannot learn the channel and answer for it. A unit that hangs does not answer.
  var probeInterval = options.probeInterval || PROBE_INTERVAL
  var probes = new Map<string, {serial: string, at: number}>()
  var probing = false

  function probeNotResponding() {
    if (probing) {
      return
    }
    probing = true
    var now = Date.now()
    probes.forEach(function(probe, channel) {
      if (now - probe.at > 2 * probeInterval) {
        probes.delete(channel)
      }
    })
    Promise.try(function() {
      return dbapi.loadDevicesOfStatus(wire.DeviceStatus.UNHEALTHY, NOT_RESPONDING)
    })
      .then(function(devices) {
        devices.forEach(function(device) {
          if (!device.channel) {
            return
          }
          var channel = wireutil.makePrivateChannel()
          probes.set(channel, {serial: device.serial, at: now})
          recipients.send(devDealer, [
            device.channel
          , wireutil.transaction(channel, new wire.RingerGetMessage())
          ])
        })
      })
      .catch(function(err) {
        log.error('Unable to ask the devices that did not respond', err.stack)
      })
      .finally(function() {
        probing = false
      })
  }

  var probeTimer = setInterval(probeNotResponding, probeInterval)
  lifecycle.observe(function() {
    clearInterval(probeTimer)
  })

  // the answer of a device to its probe, false for any other transaction
  function probeAnswered(channel: string | Buffer, source: string) {
    var probe = probes.get(String(channel))
    if (!probe || probe.serial !== source) {
      return false
    }
    probes.delete(String(channel))
    answered(source)
    return true
  }

  // Fork (Zebrunner): the low battery of a device (lib/util/zebrunner-battery.ts) with its battery;
  // the UI is told when it changes
  var lowBattery = options.lowBattery || zebrunnerBattery.lowBatteryPolicy(
    zebrunnerBattery.DEFAULT_THRESHOLD
  , zebrunnerBattery.DEFAULT_RELEASE
  )
  log.info(
    'A device is low on battery below %d%%, not from %d%% on'
  , lowBattery.threshold
  , lowBattery.release
  )

  function checkBattery(serial: string, level: number, scale: number) {
    var percent = zebrunnerBattery.batteryPercent(level, scale)
    var low = zebrunnerBattery.lowBatteryOf(percent, lowBattery)
    if (low === null) {
      return
    }
    dbapi.setDeviceLowBattery(serial, low)
      .then(function(stats) {
        if (stats.replaced) {
          log.info('Device "%s" is %s on battery (%d of %d)', serial, low ? 'low' : 'no longer low'
          , level, scale)
          appDealer.send([
            wireutil.global
          , wireutil.envelope(new wire.DeviceLowBatteryMessage(serial, low!))
          ])
        }
      })
      .catch(function(err) {
        log.error('Unable to save the low battery of device "%s"', serial, err.stack)
      })
  }

  // Fork (Zebrunner): the node binding of the devices, lib/units/processor/zebrunner-nodes.ts
  var nodeBinder = zebrunnerNodes.createNodeBinder(dbapi, log, {sender: senders.current})

  appDealer.on('message', function(channel, data) {
    // Fork (Zebrunner): encrypted for the nodes of the devices of the channel
    recipients.send(devDealer, [channel, data])
  })

  Promise.map(options.endpoints.devDealer, function(endpoint) {
    return srv.resolve(endpoint).then(function(records) {
      return srv.attempt(records, function(record) {
        log.info('Device dealer connected to "%s"', record.url)
        devDealer.connect(record.url)
        return Promise.resolve(true)
      })
    })
  })
  .catch(function(err) {
    log.fatal('Unable to connect to dev dealer endpoint', err)
    lifecycle.fatal()
  })

  // Puts a device into a user's group without them asking, for the three cases where the system
  // knows who it belongs to: an adb fingerprint, a VNC response, and a claim held over a reboot.
  // Keys added by fingerprint alone, or before full keys were kept, get theirs the first time the
  // user connects with them. The key comes from the device, so it has to hash to the fingerprint
  // it is filed under before it is trusted.
  function storeAdbPublicKey(fingerprint: string, publicKey: string) {
    return Promise.resolve(adb.util.parsePublicKey(publicKey))
      .then(function(key) {
        if (key.fingerprint !== fingerprint) {
          throw new Error('Public key does not match its fingerprint')
        }
        return dbapi.setUserAdbPublicKey(fingerprint, publicKey)
      })
      .catch(function(err) {
        log.warn('Unable to store ADB public key "%s"', fingerprint, err.message)
      })
  }

  // Fork (Zebrunner): to the channel of the device in the database, read by its node
  function sendAutoGroup(
    deviceChannel: string | Buffer
  , user: UserIdentity
  , identifier: string
  , to?: Recipient[] | null
  ) {
    recipients.send(devDealer, [
      deviceChannel
    , wireutil.envelope(new wire.AutoGroupMessage(
        new wire.OwnerMessage(
          user.email
        , user.name
        , user.group
        )
      , identifier
      ))
    ], to)
  }

  // Hands a device that only left to reboot back to whoever was using it, by replaying the join
  // its dead worker can no longer do. Settles the claim either way, so it never outlives one boot.
  function restoreDeviceOwner(
    device: DeviceDocument | null
  , deviceChannel: string
  , to?: Recipient[] | null
  ) {
    if (!device || !device.restoreOwner) {
      return Promise.resolve()
    }

    var claim = device.restoreOwner

    // Everything but the user's group access is on the row already, so an expired or superseded
    // claim is dropped without a users read. Expiry is the common case, on any boot that ran long.
    if (!deviceutil.isClaimLive(device, Date.now())) {
      log.info('Not restoring device "%s" to "%s"', device.serial, claim.email)
      return dbapi.clearDeviceRestoreOwner(device.serial)
    }

    // The claim stays on the row until the join lands and clears it, because it is what stops the
    // device being handed to someone else in the moment between being ready and being owned again
    return dbapi.loadUser(claim.email)
      .then<WriteResult | void>(function(user) {
        if (!deviceutil.isRestorable(device, user, Date.now())) {
          log.info(
            'Not restoring device "%s" to "%s"'
          , device.serial
          , claim.email
          )
          return dbapi.clearDeviceRestoreOwner(device.serial)
        }

        log.important('Restoring device "%s" to "%s"', device.serial, user.email)

        return sendAutoGroup(deviceChannel, user, claim.usage || '', to)
      })
      .catch(function(err) {
        log.error(
          'Unable to restore the owner of device "%s"'
        , device.serial
        , err.stack
        )
      })
  }

  // Fork (Zebrunner): the messages a sender may send only (lib/units/processor/zebrunner-senders.ts)
  devDealer.on('message', senders.handler(wirerouter()
    .on(wire.UpdateAccessTokenMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.DeleteUserMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.DeviceChangeMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.UserChangeMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.GroupChangeMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.DeviceGroupChangeMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.GroupUserChangeMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    // Initial device message
    .on(wire.DeviceIntroductionMessage, function(channel, message) {
      // Fork (Zebrunner): the ack to the node of the provider
      var sender = senders.current()
      dbapi.saveDeviceInitialState(message.serial, message)
        .then(function(device) {
          changed(message.serial)()
          recipients.send(devDealer, [
            message.provider.channel
          , wireutil.envelope(new wire.DeviceRegisteredMessage(
              message.serial
            ))
          ], replyTo(sender))
          appDealer.send([
            channel
            , wireutil.envelope(new wire.DeviceIntroductionMessage(
                message.serial
              , message.status
              , new wire.ProviderMessage(
                  message.provider.channel
                , message.provider.name
                )
              , message.statusTimeStamp
              , new wire.DeviceGroupMessage(
                  device!.group.id
                , device!.group.name
                , new wire.DeviceGroupOwnerMessage(
                    device!.group.owner.email
                  , device!.group.owner.name
                  )
                , new wire.DeviceGroupLifetimeMessage(
                    device!.group.lifeTime.start.getTime()
                  , device!.group.lifeTime.stop.getTime()
                  )
                , device!.group.class
                , device!.group.repetitions
                , device!.group.originName
                )
              ))
          ])
        })
        .catch(function(err) {
          log.error(
           'Unable to save the initial state of Device "%s"'
          , message.serial
          , err.stack
          )
        })
    })
    // Workerless messages
    .on(wire.DevicePresentMessage, function(channel, message, data) {
      // Fork (Zebrunner): the presence decides whether another node may take the device
      dbapi.setDevicePresent(message.serial).then(function() {
        senders.forget(message.serial)
      })
      appDealer.send([channel, data])
    })
    .on(wire.DeviceAbsentMessage, function(channel, message, data) {
      // Off by default: a device that disappears releases its owner, as it always has. Turned on,
      // every departure of a device in use is treated as a reboot it will come back from, whether
      // that was a reboot, a pulled cable or a reaped heartbeat.
      if (options.autoRestoreOwner) {
        dbapi.reserveDeviceOwner(message.serial)
          .catch(function(err) {
            log.error(
              'Unable to reserve the owner of device "%s"'
            , message.serial
            , err.stack
            )
          })
      }
      // Fork (Zebrunner): the presence decides whether another node may take the device
      dbapi.setDeviceAbsent(message.serial).then(function() {
        senders.forget(message.serial)
      })
      appDealer.send([channel, data])
    })
    .on(wire.DeviceStatusMessage, function(channel, message, data) {
      dbapi.saveDeviceStatus(message.serial, message.status, message.statusTimeStamp)
        .then(function(stats) {
          if (stats.replaced) {
            appDealer.send([channel, data])
          }
        })
    })
    .on(wire.DeviceHeartbeatMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    // Worker initialized
    // Fork (Zebrunner): only a device bound to an active node is made ready
    .on(wire.DeviceReadyMessage, nodeBinder.whenAccepted(function(channel, message, data, sender) {
      // Fork (Zebrunner): the replies to the node of the device
      var to = replyTo(sender)
      dbapi.setDeviceReady(message.serial, message.channel)
        .then(function(stats) {
          changed(message.serial)()
          // Fork (Zebrunner): the registration ack of the worker, the ios-device unit exits without it
          recipients.send(devDealer, [
            message.channel
          , wireutil.envelope(new wire.DeviceRegisteredMessage(message.serial))
          ], to)
          recipients.send(devDealer, [
            message.channel
          , wireutil.envelope(new wire.ProbeMessage())
          ], to)

          // Settled before the device is announced, so it is never offered to anyone else first
          return restoreDeviceOwner(
            stats.changes && stats.changes[0] ? stats.changes[0].new_val : null
          , message.channel
          , to
          )
        })
        .then(function() {
          appDealer.send([channel, data])
        })
    }))
    // Worker messages
    // Fork (Zebrunner): the channel of the device and the group of its owner are the ones of the
    // database, never the ones of the message (the sender chose them)
    .on(wire.JoinGroupByAdbFingerprintMessage, function(channel, message) {
      var to = replyTo(senders.current())
      Promise.all([
        dbapi.lookupUserByAdbFingerprint(message.fingerprint)
      , dbapi.loadDeviceBySerial(message.serial)
      ])
        .then(function([user, device]) {
          if (!device || !device.channel) {
            return
          }
          var currentGroup = device.owner && device.owner.group
          if (user) {
            sendAutoGroup(device.channel, user, message.fingerprint, to)
            if (message.publicKey) {
              storeAdbPublicKey(message.fingerprint, message.publicKey)
            }
          }
          else if (currentGroup) {
            appDealer.send([
              currentGroup
            , wireutil.envelope(new wire.JoinGroupByAdbFingerprintMessage(
                message.serial
              , message.fingerprint
              , message.comment
              ))
            ])
          }
        })
        .catch(function(err) {
          log.error(
            'Unable to lookup user by ADB fingerprint "%s"'
          , message.fingerprint
          , err.stack
          )
        })
    })
    // Fork (Zebrunner): the channel and the group of the database, as above
    .on(wire.JoinGroupByVncAuthResponseMessage, function(channel, message) {
      var to = replyTo(senders.current())
      Promise.all([
        dbapi.lookupUserByVncAuthResponse(message.response, message.serial)
      , dbapi.loadDeviceBySerial(message.serial)
      ])
        .then(function([user, device]) {
          if (!device || !device.channel) {
            return
          }
          var currentGroup = device.owner && device.owner.group
          if (user) {
            sendAutoGroup(device.channel, user, message.response, to)
          }
          else if (currentGroup) {
            appDealer.send([
              currentGroup
            , wireutil.envelope(new wire.JoinGroupByVncAuthResponseMessage(
                message.serial
              , message.response
              ))
            ])
          }
        })
        .catch(function(err) {
          log.error(
            'Unable to lookup user by VNC auth response "%s"'
          , message.response
          , err.stack
          )
        })
    })
    // Fork (Zebrunner): a remote debug connection the allowlist refused goes to the owner of the
    // device (its group channel), as an unknown adb key does
    .on(wire.ConnectRefusedMessage, function(channel, message, data) {
      // the group of the owner in the database, not the one of the message
      dbapi.loadDeviceBySerial(message.serial)
        .then(function(device) {
          var group = device && device.owner && device.owner.group
          if (group && message.group === group) {
            appDealer.send([group, data])
          }
        })
        .catch(function(err) {
          log.error('Unable to load device "%s"', message.serial, err.stack)
        })
    })
    .on(wire.ConnectStartedMessage, function(channel, message, data) {
      dbapi.setDeviceConnectUrl(message.serial, message.url)
      appDealer.send([channel, data])
    })
    .on(wire.ConnectStoppedMessage, function(channel, message, data) {
      dbapi.unsetDeviceConnectUrl(message.serial)
      appDealer.send([channel, data])
    })
    .on(wire.JoinGroupMessage, function(channel, message, data) {
      // Fork (Zebrunner): the group channel of the new owner goes to the node of the device
      dbapi.setDeviceOwner(message.serial, message.owner).then(changed(message.serial))
      if (message.usage) {
        dbapi.setDeviceUsage(message.serial, message.usage)
      }
      appDealer.send([channel, data])
      answered(message.serial)
    })
    .on(wire.LeaveGroupMessage, function(channel, message, data) {
      // Fork (Zebrunner): as JoinGroupMessage
      dbapi.unsetDeviceOwner(message.serial).then(changed(message.serial))
      dbapi.unsetDeviceUsage(message.serial)
      appDealer.send([channel, data])
      answered(message.serial)
    })
    .on(wire.DeviceLogMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.DeviceIdentityMessage, function(channel, message, data) {
      dbapi.saveDeviceIdentity(message.serial, message)
      appDealer.send([channel, data])
    })
    .on(wire.TransactionProgressMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.TransactionDoneMessage, function(channel, message, data) {
      // Fork (Zebrunner): the answer to a probe is for the processor only
      if (probeAnswered(channel, message.source)) {
        return
      }
      appDealer.send([channel, data])
    })
    .on(wire.DeviceLogcatEntryMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.AirplaneModeEvent, function(channel, message, data) {
      dbapi.setDeviceAirplaneMode(message.serial, message.enabled)
      appDealer.send([channel, data])
    })
    .on(wire.BatteryEvent, function(channel, message, data) {
      dbapi.setDeviceBattery(message.serial, message)
      appDealer.send([channel, data])
      checkBattery(message.serial, message.level, message.scale)
    })
    .on(wire.DeviceBrowserMessage, function(channel, message, data) {
      dbapi.setDeviceBrowser(message.serial, message)
      appDealer.send([channel, data])
    })
    .on(wire.ConnectivityEvent, function(channel, message, data) {
      dbapi.setDeviceConnectivity(message.serial, message)
      appDealer.send([channel, data])
    })
    .on(wire.PhoneStateEvent, function(channel, message, data) {
      dbapi.setDevicePhoneState(message.serial, message)
      appDealer.send([channel, data])
    })
    .on(wire.RotationEvent, function(channel, message, data) {
      dbapi.setDeviceRotation(message.serial, message.rotation)
      appDealer.send([channel, data])
    })
    .on(wire.ReverseForwardsEvent, function(channel, message, data) {
      dbapi.setDeviceReverseForwards(message.serial, message.forwards)
      appDealer.send([channel, data])
    })
    // Fork (Zebrunner) messages, mostly from iOS/tvOS device units
    .on(wire.InitializeIosDeviceState, function(channel, message) {
      nodeBinder.bind({
        serial: message.serial
      , screenPort: message.ports.screenPort
      , connectPort: message.ports.connectPort
      , node: message.node
      , nodeProof: message.nodeProof
      , providerHost: message.providerHost
      })
        .then(function(decision) {
          // kept: the device stays with the node it is bound to, untouched
          if (decision.result === 'kept') {
            return null
          }
          return decision.result === 'rejected' ?
            dbapi.rejectDeviceRegistration(message.serial, zebrunnerNodes.claimOf(message)) :
            dbapi.initializeIosDeviceState(options.publicIp, message, decision.binding)
        })
        .then(changed(message.serial))
        .catch(function(err) {
          log.error('Unable to initialize iOS device "%s"', message.serial, err.stack)
        })
    })
    .on(wire.TemporarilyUnavailableMessage, function(channel, message, data) {
      appDealer.send([channel, data])
    })
    .on(wire.BatteryIosEvent, function(channel, message) {
      dbapi.setDeviceIosBattery(message)
        .catch(function(err) {
          log.info(err)
        })
      checkBattery(message.id, message.level, message.scale)
    })
    .on(wire.DevicePortsMessage, function(channel, message) {
      nodeBinder.bind(message)
        .then(function(decision) {
          // kept: the device stays with the node it is bound to, untouched
          if (decision.result === 'kept') {
            return null
          }
          return decision.result === 'rejected' ?
            dbapi.rejectDeviceRegistration(message.serial, zebrunnerNodes.claimOf(message)) :
            dbapi.setDevicePorts(message, decision.binding)
        })
        .then(changed(message.serial))
        .catch(function(err) {
          log.error('Unable to save the ports of device "%s"', message.serial, err.stack)
        })
    })
    .on(wire.IosDeviceInfoMessage, function(channel, message) {
      dbapi.setIosDeviceInfo(message)
        .catch(function(err) {
          log.error('Unable to save the info of iOS device "%s"', message.serial, err.stack)
        })
    })
    .on(wire.IosNetworkEvent, function(channel, message, data) {
      dbapi.setIosNetwork(message)
        .catch(function(err) {
          log.error('Unable to save the network of iOS device "%s"', message.serial, err.stack)
        })
      appDealer.send([channel, data])
    })
    .on(wire.SdkIosVersion, function(channel, message) {
      dbapi.setDeviceIosVersion(message)
        .catch(function(err) {
          log.info(err)
        })
    })
    .on(wire.IosDeviceScreenMessage, function(channel, message) {
      dbapi.setIosDeviceScreen(message)
        .catch(function(err) {
          log.error('Unable to save the screen of iOS device "%s"', message.serial, err.stack)
        })
    })
    .handler()))

  lifecycle.observe(function() {
    [appDealer, devDealer].forEach(function(sock) {
      try {
        sock.close()
      }
      catch (err) {
        // No-op
      }
    })
  })
})
