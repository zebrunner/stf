/**
* Fork (Zebrunner): the metrics of every device in GET /api/v1/metrics (doc/METRICS.md), next to the
* counters of the whole platform of lib/util/metrics.ts: the state, the node and the battery of each
* device, the names MCloud gives them. Nothing runs until the first scrape: the gauges are computed
* from the devices the scrape reads, and the default metrics of the process (event loop delay, GC)
* start with the first scrape, so an STF nobody scrapes does no work for them.
**/

import client from 'prom-client'

import zebrunnerBattery from './zebrunner-battery.js'

export interface ZebrunnerMetricsDevice {
  serial?: string
  name?: string | null
  platform?: string | null
  node?: string | null
  battery?: {
    level?: unknown
    scale?: unknown
    temp?: unknown
    health?: unknown
    status?: unknown
  } | null
  lowBattery?: boolean | null
}

// the values Android (BatteryManager) and the iOS units report; another one is 'other', so a device
// can't create new time series
export const BATTERY_HEALTHS = [
  'good', 'overheat', 'dead', 'over_voltage', 'unspecified_failure', 'cold', 'unknown'
]
export const BATTERY_STATUSES = ['charging', 'discharging', 'not_charging', 'full', 'unknown']

const DEVICE_LABELS = ['udid', 'device', 'platform', 'node']

let defaultMetricsStarted = false

// known <value> <values>: the value, 'unknown' when the device does not report it (iOS reports no health)
function known(value: unknown, values: string[]): string {
  if (value === null || typeof value === 'undefined' || value === '') {
    return 'unknown'
  }
  return typeof value === 'string' && values.indexOf(value) !== -1 ? value : 'other'
}

// labels <device>: the labels of the series of a device, the ones of mcloud-grid
export function labels(device: ZebrunnerMetricsDevice): {[label: string]: string} {
  return {
    udid: device.serial || ''
  , device: device.name || ''
  , platform: (device.platform || '').toUpperCase()
  , node: device.node || ''
  }
}

// batteryTemperature <temp>: the temperature of the battery in degrees Celsius, null when the
// device does not report it
export function batteryTemperature(temp: unknown): number | null {
  return typeof temp === 'number' && Number.isFinite(temp) ? temp : null
}

export function createGauges(register: client.Registry) {
  return {
    state: new client.Gauge({
      name: 'stf_device_state'
    , help: 'The aggregate state of every device of STF (the states of stf_devices_by_state), 1'
    , labelNames: DEVICE_LABELS.concat(['state'])
    , registers: [register]
    })
  , batteryPercent: new client.Gauge({
      name: 'stf_device_battery_percent'
    , help: 'The charge of the battery of a device, %'
    , labelNames: DEVICE_LABELS
    , registers: [register]
    })
  , batteryTemperature: new client.Gauge({
      name: 'stf_device_battery_temperature_celsius'
    , help: 'The temperature of the battery of a device, degrees Celsius'
    , labelNames: DEVICE_LABELS
    , registers: [register]
    })
  , batteryInfo: new client.Gauge({
      name: 'stf_device_battery_info'
    , help: 'The health and the charging status of the battery of a device, 1'
    , labelNames: DEVICE_LABELS.concat(['health', 'status'])
    , registers: [register]
    })
  , lowBattery: new client.Gauge({
      name: 'stf_device_low_battery'
    , help: 'Whether STF marks the battery of a device low (automation skips the device), 0 or 1'
    , labelNames: DEVICE_LABELS
    , registers: [register]
    })
  }
}

export type ZebrunnerGauges = ReturnType<typeof createGauges>

// update <gauges> <devices> <state of a device>: the series of the devices of this scrape only, a
// device that is gone has none
export function update<T extends ZebrunnerMetricsDevice>(
  gauges: ZebrunnerGauges
, devices: T[]
, stateOf: (device: T) => string
) {
  Object.values(gauges).forEach(function(gauge) {
    gauge.reset()
  })
  devices.forEach(function(device) {
    if (!device.serial) {
      return
    }
    const deviceLabels = labels(device)

    gauges.state.set(Object.assign({}, deviceLabels, {state: stateOf(device)}), 1)
    gauges.lowBattery.set(deviceLabels, device.lowBattery ? 1 : 0)
    const battery = device.battery
    if (!battery) {
      return
    }
    const percent = zebrunnerBattery.batteryPercent(battery.level, battery.scale)
    if (percent !== null) {
      gauges.batteryPercent.set(deviceLabels, percent)
    }
    const temperature = batteryTemperature(battery.temp)
    if (temperature !== null) {
      gauges.batteryTemperature.set(deviceLabels, temperature)
    }
    if (known(battery.health, BATTERY_HEALTHS) !== 'unknown' ||
      known(battery.status, BATTERY_STATUSES) !== 'unknown') {
      gauges.batteryInfo.set(Object.assign({}, deviceLabels, {
        health: known(battery.health, BATTERY_HEALTHS)
      , status: known(battery.status, BATTERY_STATUSES)
      }), 1)
    }
  })
}

// startDefaultMetrics <register>: the default metrics of the process, once, at the first scrape
export function startDefaultMetrics(register: client.Registry) {
  if (defaultMetricsStarted) {
    return
  }
  defaultMetricsStarted = true
  client.collectDefaultMetrics({register: register})
}

export function defaultMetricsRunning(): boolean {
  return defaultMetricsStarted
}

export default {
  BATTERY_HEALTHS
, BATTERY_STATUSES
, labels
, batteryTemperature
, createGauges
, update
, startDefaultMetrics
, defaultMetricsRunning
}
