// Fork (Zebrunner): the metrics of every device, lib/util/zebrunner-metrics.ts
import {expect} from 'chai'
import {spawnSync} from 'node:child_process'

import client from 'prom-client'

import zebrunnerMetrics from '../../../lib/util/zebrunner-metrics.js'

function stateOf() {
  return 'available'
}

function scrape(devices: object[]) {
  var register = new client.Registry()
  var gauges = zebrunnerMetrics.createGauges(register)
  zebrunnerMetrics.update(gauges, devices, stateOf)
  return {register: register, gauges: gauges}
}

var PHONE = 'udid="R3CX00000AA",device="Samsung_Galaxy_S24",platform="ANDROID",' +
  'node="lab-1"'

describe('zebrunner: the metrics of every device', function() {
  it('should give the state and the battery of a device with the labels of the grid',
    function() {
      return scrape([{
        serial: 'R3CX00000AA'
      , name: 'Samsung_Galaxy_S24'
      , platform: 'Android'
      , node: 'lab-1'
      , lowBattery: true
      , battery: {
          level: 50, scale: 200, temp: 41.5, health: 'overheat', status: 'charging'
        }
      }]).register.metrics().then(function(body) {
        expect(body).to.contain('stf_device_state{' + PHONE + ',state="available"} 1')
        expect(body).to.contain('stf_device_battery_percent{' + PHONE + '} 25')
        expect(body).to.contain('stf_device_battery_temperature_celsius{' + PHONE + '} 41.5')
        expect(body).to.contain(
          'stf_device_battery_info{' + PHONE + ',health="overheat",status="charging"} 1')
        expect(body).to.contain('stf_device_low_battery{' + PHONE + '} 1')
      })
    }
  )

  it('should give no battery series for a battery the device does not report', function() {
    var phone = {
      serial: '00008110-000A1B2C3D4E0001', name: 'iPhone_15', platform: 'iOS', battery: null
    }
    return scrape([phone])
      .register.metrics().then(function(body) {
        expect(body).to.contain('stf_device_low_battery{udid="00008110-000A1B2C3D4E0001",' +
          'device="iPhone_15",platform="IOS",node=""} 0')
        expect(body).not.to.contain('stf_device_battery_percent{')
        expect(body).not.to.contain('stf_device_battery_temperature_celsius{')
        expect(body).not.to.contain('stf_device_battery_info{')
      })
  })

  it('should not create series of the values a device reports outside the known ones', function() {
    return scrape([{serial: 'R3CX00000AA', battery: {level: 10, health: 'melting', status: 42}}])
      .register.metrics().then(function(body) {
        expect(body).to.contain('health="other",status="other"} 1')
      })
  })

  it('should tell a health or a status the device does not report as unknown', function() {
    return scrape([{serial: 'R3CX00000AA', battery: {level: 80, health: null, status: 'full'}}
    , {serial: 'R3CX00000BB', battery: {level: 80, health: null, status: null}}])
      .register.metrics().then(function(body) {
        expect(body).to.contain('udid="R3CX00000AA",device="",platform="",node="",' +
          'health="unknown",status="full"} 1')
        expect(body).not.to.contain('stf_device_battery_info{udid="R3CX00000BB"')
      })
  })

  it('should forget a device that is gone and skip a device without serial', function() {
    var metrics = scrape([{serial: 'R3CX00000AA', name: 'A'}, {name: 'no serial'}])
    zebrunnerMetrics.update(metrics.gauges, [{serial: 'R3CX00000BB', name: 'B'}], stateOf)

    return metrics.register.metrics().then(function(body) {
      expect(body).not.to.contain('R3CX00000AA')
      expect(body).not.to.contain('no serial')
      expect(body).to.contain('udid="R3CX00000BB"')
    })
  })

  it('should start the default metrics of the process with the first scrape only', function() {
    var script = [
      'import metrics from "./lib/util/metrics.js"'
    , 'const cpu = "process_cpu_user_seconds_total"'
    , 'const before = await metrics.register.metrics()'
    , 'metrics.update([], [], [])'
    , 'const after = await metrics.register.metrics()'
    , 'console.log(before.includes(cpu), after.includes(cpu))'
    ].join('\n')
    var run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'})

    expect(run.status, run.stderr).to.equal(0)
    expect(run.stdout.trim()).to.equal('false true')
  })
})
