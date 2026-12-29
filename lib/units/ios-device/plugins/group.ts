import events from 'events'

import Promise from 'bluebird'
import syrup from '@devicefarmer/stf-syrup'

import logger from '../../../util/logger.js'
import wire from '../../../wire/index.js'
import wireutil from '../../../wire/util.js'
import grouputil from '../../../util/grouputil.js'
import lifecycle from '../../../util/lifecycle.js'
import zebrunnerAbsent from '../../../util/zebrunner-absent.js'
import type {
  IosDeviceOptions
, IosGroupPlugin
, IosSoloPlugin
, Push
, Router
, Sub
, Channels
} from '../../../types/ios-device.js'
import type {OwnerMessage} from '../../../types/wire.js'
import soloSyrup from './solo.js'
import routerSyrup from '../support/router.js'
import pushSyrup from '../support/push.js'
import subSyrup from '../support/sub.js'
import channelsSyrup from '../support/channels.js'
import devicestateSyrup, {type IosDeviceStatePlugin} from './devicestate.js'

export default syrup.serial()
  .dependency(soloSyrup)
  .dependency(routerSyrup)
  .dependency(pushSyrup)
  .dependency(subSyrup)
  .dependency(channelsSyrup)
  .dependency(devicestateSyrup)
  .define(function(
    options: IosDeviceOptions
  , solo: IosSoloPlugin
  , router: Router
  , push: Push
  , sub: Sub
  , channels: Channels
  , devicestate: IosDeviceStatePlugin
  ): IosGroupPlugin {
    var log = logger.createLogger('device:plugins:group')
    var currentGroup: OwnerMessage | null = null
    var plugin = new events.EventEmitter() as IosGroupPlugin

    plugin.get = Promise.method(function() {
      if (!currentGroup) {
        throw new grouputil.NoGroupError()
      }
      return currentGroup
    })

    plugin.join = function(newGroup: OwnerMessage, timeout, usage) {
      return plugin.get()
        .then(function() {
          if (currentGroup!.group !== newGroup.group) {
            throw new grouputil.AlreadyGroupedError()
          }
          return currentGroup!
        })
        .catch(grouputil.NoGroupError, function() {
          currentGroup = newGroup

          log.important('Now owned by "%s"', currentGroup.email)
          log.info('Subscribing to group channel "%s"', currentGroup.group)

          channels.register(currentGroup.group, {
            timeout: timeout || options.groupTimeout
          , alias: solo.channel
          })

          sub.subscribe(currentGroup.group)

          push.send([
            wireutil.global
          , wireutil.envelope(new wire.JoinGroupMessage(
              options.serial
            , currentGroup
            , usage
            ))
          ])

          // Fork (Zebrunner): the type, the screen and the version of the device again, in case the
          // processor had no row of the device when the unit started (plugins/devicestate)
          devicestate.report()

          plugin.emit('join', currentGroup)

          return currentGroup
        })
    }

    plugin.keepalive = function() {
      if (currentGroup) {
        channels.keepalive(currentGroup.group)
      }
    }

    plugin.leave = function(reason) {
      return plugin.get()
        .then(function(group) {
          log.important('No longer owned by "%s"', group.email)
          log.info('Unsubscribing from group channel "%s"', group.group)

          channels.unregister(group.group)
          sub.unsubscribe(group.group)

          push.send([
            wireutil.global
          , wireutil.envelope(new wire.LeaveGroupMessage(
              options.serial
            , group
            , reason
            ))
          ])

          currentGroup = null
          plugin.emit('leave', group)

          return group
        })
    }

    router
      .on(wire.GroupMessage, function(channel, message) {
        var reply = wireutil.reply(options.serial)
        Promise.method(function() {
          return plugin.join(message.owner, message.timeout, message.usage)
        })()
          .then(function() {
            push.send([
              channel
            , reply.okay()
            ])
          })
          .catch(grouputil.RequirementMismatchError, function(err) {
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
          .catch(grouputil.AlreadyGroupedError, function(err) {
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })
      .on(wire.AutoGroupMessage, function(channel, message) {
        // Fork (Zebrunner): the processor sends it to the channel of the device only; any other
        // channel (the group of another user, all the devices) is not a join of this device
        if (String(channel) !== solo.channel) {
          log.warn('Ignored an automatic join to channel "%s"', String(channel))
          return Promise.resolve()
        }
        return plugin.join(message.owner, null, message.identifier)
          .then(function() {
            plugin.emit('autojoin', message.identifier, true)
          })
          .catch(grouputil.AlreadyGroupedError, function() {
            plugin.emit('autojoin', message.identifier, false)
          })
      })
      .on(wire.UngroupMessage, function(channel) {
        var reply = wireutil.reply(options.serial)
        Promise.method(function() {
          return plugin.leave('ungroup_request')
        })()
          .then(function() {
            push.send([
              channel
            , reply.okay()
            ])
          })
          .catch(grouputil.NoGroupError, function(err) {
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })

    channels.on('timeout', function(channel) {
      if (currentGroup && channel === currentGroup.group) {
        plugin.leave('automatic_timeout')
      }
    })

    // Fork (Zebrunner): after its group, the device leaves STF (lib/util/zebrunner-absent.ts); the
    // heartbeat stopped first (its observer comes earlier and runs at once), so the reaper does not
    // bring it back before the next unit introduces it
    lifecycle.observe(function() {
      return plugin.leave('device_absent')
        .catch(grouputil.NoGroupError, function() {
          return true
        })
        .finally(function() {
          return zebrunnerAbsent.announceAbsent(push, [options.serial])
        })
    })

    return plugin
  })
