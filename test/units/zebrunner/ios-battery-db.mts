// Fork (Zebrunner): what the processor stores for the battery and the network of an iOS device
import {expect} from 'chai'

import extendDbApi, {iosNetwork} from '../../../lib/db/zebrunner.js'

// stored <message>: the document the update of setDeviceIosBattery merges into the device
function stored(message: Record<string, unknown>): unknown {
  var query: {build(): unknown} | null = null
  var dbapi = {} as Parameters<typeof extendDbApi>[0]
  extendDbApi(dbapi, {
    run: function(q: {build(): unknown}) {
      query = q
      return Promise.resolve({})
    }
  } as unknown as Parameters<typeof extendDbApi>[1])
  dbapi.setDeviceIosBattery(message as never)
  // [UPDATE, [GET, ...], [MAKE_OBJ, {battery: ...}]]
  var term = query!.build() as [number, [unknown, unknown]]
  return (term[1][1] as {battery: unknown}).battery
}

var battery = {id: 'udid', source: 'usb', status: 'full', level: 100, scale: 100}

describe('zebrunner: battery and network of an iOS device in the database', function() {
  it('should store the temperature and the health go-ios tells', function() {
    expect(stored({...battery, health: 'good', temp: '20.5', voltage: 4.2})).to.deep.equal({
      source: 'usb', status: 'full', level: 100, scale: 100, health: 'good', temp: 20.5
    , voltage: 4.2
    })
  })

  it('should keep the stored temperature and health for the empty ones of WDA', function() {
    expect(stored({...battery, health: '', temp: ''}))
      .to.deep.equal({source: 'usb', status: 'full', level: 100, scale: 100})
  })

  it('should remove the temperature iOS does not tell (iOS 27)', function() {
    // a literal without a value (term 137) removes the field in an update
    expect(stored({...battery, health: 'unknown', temp: 'unknown', voltage: 4.3})).to.deep.equal({
      source: 'usb', status: 'full', level: 100, scale: 100, health: 'unknown', temp: [137, []]
    , voltage: 4.3
    })
  })

  it('should keep the Wi-Fi link without the SSID iOS hides', function() {
    expect(iosNetwork({serial: 'udid', connected: true, type: 'WIFI', ssid: '', rssi: -36, snr: 0
    , channel: 48, bandwidth: 40})).to.deep.equal({
      connected: true, type: 'WIFI', ssid: null, rssi: -36, snr: 0, channel: 48, bandwidth: 40
    })
    expect(iosNetwork({serial: 'udid', connected: false, type: '', ssid: '', rssi: 0, snr: 0
    , channel: 0, bandwidth: 0})).to.deep.equal({
      connected: false, type: null, ssid: null, rssi: null, snr: null, channel: null
    , bandwidth: null
    })
  })
})
