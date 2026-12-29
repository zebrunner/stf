/**
* Fork (Zebrunner): the database methods of the iOS/tvOS devices and of the status API of the
* devices. lib/db/api.ts adds them to dbapi with extendDbApi(), so the upstream file only gets a
* line for them.
**/

import r from 'rethinkdb'
import Promise from 'bluebird'

import wire from '../wire/index.js'

import type {DeviceDocument, DeviceGroup, GroupDocument} from '../types/stf.js'
import type {
  BatteryIosEventFields
, DevicePortsMessageFields
, InitializeIosDeviceStateFields
, IosDeviceInfoMessageFields
, IosDeviceScreenMessageFields
, IosNetworkEventFields
, SdkIosVersionFields
} from '../types/wire.js'

import extendNodesDbApi, {type NodeBinding, type NodesDbApi} from './zebrunner-nodes.js'

type DbApi = typeof import('./api.js')['default']
type Db = typeof import('./index.js')['default']

// iosNetwork <message>: the network field of a device for an IosNetworkEvent; a Wi-Fi link has a
// channel, the SSID may be hidden (iOS 26 and later)
export function iosNetwork(message: IosNetworkEventFields) {
  var wifi = Boolean(message.ssid || message.channel)
  return {
    connected: message.connected
  , type: message.type || null
  , ssid: message.ssid || null
  , rssi: wifi ? message.rssi : null
  , snr: wifi && typeof message.snr === 'number' ? message.snr : null
  , channel: wifi ? message.channel : null
  , bandwidth: wifi ? message.bandwidth : null
  }
}

export interface SessionDocument {
  id: string
  email: string
  // ms since the epoch
  expiresAt: number
}

export interface ZebrunnerDbApi extends NodesDbApi {
  saveSession(session: SessionDocument): Promise<void>
  loadSession(id: string): Promise<SessionDocument | null>
  deleteSession(id: string): Promise<r.WriteResult>
  setDeviceStatusOverride(
    serial: string
  , status: number
  , reason?: string | null
  ): Promise<r.WriteResult>
  // the low battery of the device (lib/util/zebrunner-battery.ts), written only when it changes
  setDeviceLowBattery(serial: string, lowBattery: boolean): Promise<r.WriteResult>
  // the status of the reason back to online, for a device whose unit answered
  recoverDeviceStatus(serial: string, status: number, reason: string): Promise<r.WriteResult>
  // the present and ready devices with the status of the reason, for the processor to ask them
  loadDevicesOfStatus(
    status: number
  , reason: string
  ): Promise<Array<{serial: string, channel: string}>>
  markDeviceAsUsing(serial: string): Promise<r.WriteResult>
  unmarkDeviceAsUsing(serial: string): Promise<r.WriteResult>
  setDeviceIosBattery(message: BatteryIosEventFields): Promise<r.WriteResult>
  setIosDeviceInfo(message: IosDeviceInfoMessageFields): Promise<r.WriteResult>
  setIosNetwork(message: IosNetworkEventFields): Promise<r.WriteResult>
  setDeviceIosVersion(message: SdkIosVersionFields): Promise<void>
  setIosDeviceScreen(message: IosDeviceScreenMessageFields): Promise<r.WriteResult>
  setDevicePorts(
    message: Pick<DevicePortsMessageFields, 'serial' | 'screenPort' | 'connectPort'>
  , binding?: NodeBinding
  ): Promise<r.WriteResult>
  getDeviceSize(serial: string): Promise<DeviceDocument['display'] | null>
  getDeviceGroupOwner(serial: string): Promise<DeviceGroup['owner'] | null>
  setDeviceGroupOwner(message: {serial: string}): Promise<r.WriteResult>
  // null for an unknown device, '' for a device without a type
  getDeviceType(serial: string): Promise<string | null>
  ownedDeviceChannels(email: string): Promise<string[]>
  visibleDeviceChannel(email: string, channel: string): Promise<boolean>
  initializeIosDeviceState(
    publicIp: string
  , message: InitializeIosDeviceStateFields
  , binding?: NodeBinding
  ): Promise<r.WriteResult | GroupDocument | null>
}

// db is passed in rather than imported, so the module follows the db of lib/db/api.ts
export default function extendDbApi(dbapi: DbApi, db: Db) {
  extendNodesDbApi(dbapi, db)

  // The sessions of lib/util/authsession.ts; a new session also drops the expired ones of the user
  dbapi.saveSession = function(session) {
    return db.run(r.table('sessions').insert(session))
      .then(function() {
        return db.run(r.table('sessions').getAll(session.email, {index: 'email'})
          .filter(r.row('expiresAt').lt(Date.now()))
          .delete())
      })
      .then(function() {})
  }

  dbapi.loadSession = function(id) {
    return db.run(r.table('sessions').get<SessionDocument>(id))
  }

  dbapi.deleteSession = function(id) {
    return db.run(r.table('sessions').get<SessionDocument>(id).delete())
  }

  // Administrative status change from the REST API. Unlike saveDeviceStatus it does not compare
  // timestamps, which come from the device units' monotonic clock and can't be produced here.
  // The reason is one of lib/util/zebrunner-device-status.ts when STF sets the status itself.
  dbapi.setDeviceStatusOverride = function(serial, status, reason) {
    return db.run(r.table('devices').get<DeviceDocument>(serial).update({
      status: status
    , statusReason: reason || null
    , statusChangedAt: r.now()
    }))
  }

  dbapi.setDeviceLowBattery = function(serial, lowBattery) {
    return db.run(r.table('devices').getAll(serial)
      .filter(r.row('lowBattery').default(false).ne(lowBattery))
      .update({lowBattery: lowBattery}))
  }

  // Only a device that still has the status of this reason: not one an admin or a node marked since
  dbapi.recoverDeviceStatus = function(serial, status, reason) {
    return db.run(r.table('devices').getAll(serial).filter({status: status, statusReason: reason})
      .update({
        status: wire.DeviceStatus.ONLINE
      , statusReason: null
      , statusChangedAt: r.now()
      }))
  }

  dbapi.loadDevicesOfStatus = function(status, reason) {
    return db.run(r.table('devices')
      .filter({status: status, statusReason: reason, present: true, ready: true})
      .pluck('serial', 'channel'))
      .then(function(cursor) {
        return cursor.toArray()
      })
  }

  dbapi.markDeviceAsUsing = function(serial) {
    return db.run(r.table('devices').get<DeviceDocument>(serial).update({
      using: true
    }))
  }

  dbapi.unmarkDeviceAsUsing = function(serial) {
    return db.run(r.table('devices').get<DeviceDocument>(serial).update({
      using: false
    }))
  }

  // The battery from WDA (level and state) or go-ios (also health, temperature and voltage): an
  // empty field is not known and keeps the stored one, the temperature "unknown" removes it
  dbapi.setDeviceIosBattery = function(message) {
    var battery: Record<string, unknown> = {
      source: message.source
    , status: message.status
    , level: message.level
    , scale: message.scale
    }
    if (message.health) {
      battery.health = message.health
    }
    if (message.temp === 'unknown') {
      battery.temp = r.literal()
    }
    else if (message.temp && message.temp !== 'n/a') {
      battery.temp = Number(message.temp)
    }
    if (typeof message.voltage === 'number') {
      battery.voltage = message.voltage
    }
    return db.run(r.table('devices').get<DeviceDocument>(message.id).update({
      battery: battery
    }))
  }

  // What go-ios reads from lockdown (plugins/info of the ios-device unit), the fields it knows
  dbapi.setIosDeviceInfo = function(message) {
    var info: Record<string, unknown> = {}
    ;(['manufacturer', 'product', 'version', 'sdk', 'abi', 'cpuPlatform', 'operator'] as const)
      .forEach(function(field) {
        if (message[field]) {
          info[field] = message[field]
        }
      })
    if (message.phone) {
      var phone: Record<string, string> = {}
      ;(['imei', 'imsi', 'phoneNumber', 'iccid', 'network'] as const).forEach(function(field) {
        if (message.phone![field]) {
          phone[field] = message.phone![field]!
        }
      })
      info.phone = phone
    }
    if (message.rom) {
      info.memory = {rom: message.rom}
    }
    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update(info))
  }

  // The network of an iOS device from its system log; the Wi-Fi fields are null without a link
  dbapi.setIosNetwork = function(message) {
    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update({
      network: iosNetwork(message)
    }))
  }

  dbapi.setDeviceIosVersion = function(message) {
    return db.run(r.table('devices').get<DeviceDocument>(message.id))
      .then(function(device) {
        if (!device) {
          return
        }
        // Not awaited on purpose, as before: the version is informational
        db.run(r.table('devices').get<DeviceDocument>(message.id).update({
          version: message.sdkVersion
        , model: `${device.model}`
        , provider: {
            name: `${device.provider.name}`
          }
        }))
      })
  }

  // The type and the screen of an iOS device, which its unit reads from WebDriverAgent
  // the platform follows the type WDA tells, also when the unit could not read it before it registered the device
  dbapi.setIosDeviceScreen = function(message) {
    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update({
      deviceType: message.deviceType
    , platform: message.deviceType === 'Apple TV' ? 'tvOS' : 'iOS'
    , display: {
        height: message.height
      , width: message.width
      , scale: message.scale
      }
    }))
  }

  // The ports of an Android device worker, as initializeIosDeviceState keeps the ones of iOS, and
  // the node the processor bound the device to (lib/units/processor/zebrunner-nodes.ts)
  dbapi.setDevicePorts = function(message, binding) {
    var node = binding ? {
      node: binding.node
    , nodeGeneration: binding.nodeGeneration
    , nodeSealed: Boolean(binding.nodeSealed)
    , nodeClaim: binding.node
    } : {}
    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update(Object.assign({
      screenPort: message.screenPort
    , connectPort: message.connectPort
    }, node)))
  }

  dbapi.getDeviceSize = function(serial) {
    return db.run(r.table('devices').get<DeviceDocument>(serial)).then(function(device) {
      return device ? device.display : null
    })
  }

  dbapi.getDeviceGroupOwner = function(serial) {
    return db.run(r.table('devices').get<DeviceDocument>(serial)).then(function(device) {
      return device ? device.group.owner : null
    })
  }

  dbapi.setDeviceGroupOwner = function(message) {
    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update({
      group: {
        owner: {
          email: process.env.STF_ADMIN_EMAIL || 'administrator@fakedomain.com'
        , name: process.env.STF_ADMIN_NAME || 'administrator'
        }
      }
    }))
  }

  dbapi.getDeviceType = function(serial) {
    return db.run(r.table('devices').get<DeviceDocument>(serial)).then(function(device) {
      return device ? device.deviceType || '' : null
    })
  }

  dbapi.initializeIosDeviceState = function(publicIp, message, binding) {
    var screenWsUrlPattern =
      message.provider.screenWsUrlPattern || `ws://${publicIp}:${message.ports.screenPort}/`

    var data = {
      present: true
    , presenceChangedAt: r.now()
    , provider: message.provider
    , owner: null
    , status: message.status
    , statusChangedAt: r.now()
    , statusReason: null
      // Reset on each (re)initialization so DeviceStatusMessages from the new ios-device process are
      // not discarded as stale
    , statusTimeStamp: 0
      // Offered once the unit is ready (DeviceReadyMessage, seconds later): its group plugin takes
      // a reservation already, which the owner: null of setDeviceReady would then lose
    , ready: false
    , reverseForwards: []
    , remoteConnect: false
    , remoteConnectUrl: null
    , usage: null
    , ios: true
    , iosClientChannel: message.serial
    // Fork (Zebrunner): the screen of an iOS device: its size comes from WDA, the rest of its model
    // (lib/util/zebrunner-ios-models.ts); Android fields that iOS has no counterpart for are cleared
    , display: {
        density: null
      , fps: null
      , id: null
      , rotation: 0
      , secure: null
      , size: null
      , xdpi: null
      , ydpi: null
      , url: screenWsUrlPattern
      }
    , group: {
        owner: {
          email: 'administrator@fakedomain.com'
        , name: 'administrator'
        }
      }
    , screenPort: message.ports.screenPort
    , connectPort: message.ports.connectPort
    , model: message.options.name
    , platform: message.options.platform
    , sdk: message.options.architect
      // the node of lib/units/processor/zebrunner-nodes.ts
    , node: binding ? binding.node : null
    , nodeGeneration: binding ? binding.nodeGeneration : null
    , nodeSealed: binding ? Boolean(binding.nodeSealed) : false
    , nodeClaim: binding ? binding.node : null
    }

    return db.run(r.table('devices').get<DeviceDocument>(message.serial).update(data))
      .then(function(stats): Promise<r.WriteResult | GroupDocument | null> {
        if (stats.skipped) {
          return dbapi.getRootGroup().then(function(group) {
            var row = Object.assign({}, data, {
              serial: message.serial
            , createdAt: r.now()
            , group: {
                id: group.id
              , name: group.name
              , lifeTime: group.dates[0]!
              , owner: group.owner
              , origin: group.id
              , class: group.class
              , repetitions: group.repetitions
              , originName: group.name
              , lock: false
              }
            })

            return db.run(r.table('devices').insert(row))
              .then(function() {
                return dbapi.addOriginGroupDevice(group, message.serial)
              })
          })
        }

        dbapi.setDeviceGroupOwner(message)

        return Promise.resolve(stats)
      })
  }

  // The channels of the present devices the user uses now: the websocket sends the commands of
  // the user to them only (lib/units/websocket/zebrunner-channels.ts)
  dbapi.ownedDeviceChannels = function(email) {
    return db.run(r.table('devices').getAll(email, {index: 'owner'}).getField('channel'))
      .then(function(cursor) {
        return (cursor as unknown as r.Cursor).toArray<string>()
      })
      .then(function(channels) {
        return channels.filter(Boolean)
      })
  }

  // Whether the device of the channel is in a group of the user: the user may invite it
  dbapi.visibleDeviceChannel = function(email, channel) {
    return dbapi.loadUser(email).then(function(user) {
      if (!user) {
        return false
      }
      return db.run(r.table('devices')
        .filter({channel: channel})
        .filter(function(device) {
          return r.expr(user.groups.subscribed).contains(device('group')('id'))
        })
        .count())
        .then(function(count) {
          return Number(count) > 0
        })
    })
  }
}
