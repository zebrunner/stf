// Fork (Zebrunner): the low battery of a device, lib/util/zebrunner-battery.ts
import {expect} from 'chai'

import zebrunnerBattery from '../../../lib/util/zebrunner-battery.js'

var policy = zebrunnerBattery.lowBatteryPolicy(15, 25)

describe('zebrunner: the low battery of a device', function() {
  it('should take the percent of the level of its scale, nothing for an unknown level', function() {
    expect(zebrunnerBattery.batteryPercent(50, 200)).to.equal(25)
    expect(zebrunnerBattery.batteryPercent(12, 100)).to.equal(12)
    expect(zebrunnerBattery.batteryPercent(12, 0)).to.equal(12)
    expect(zebrunnerBattery.batteryPercent(-1, 100)).to.equal(null)
    expect(zebrunnerBattery.batteryPercent(undefined, 100)).to.equal(null)
  })

  it('should be low below the threshold and not low again from the release level on', function() {
    expect(zebrunnerBattery.lowBatteryOf(14, policy)).to.equal(true)
    expect(zebrunnerBattery.lowBatteryOf(15, policy)).to.equal(null)
    expect(zebrunnerBattery.lowBatteryOf(24.9, policy)).to.equal(null)
    expect(zebrunnerBattery.lowBatteryOf(25, policy)).to.equal(false)
  })

  it('should not be low with an unknown charge or with the check off', function() {
    expect(zebrunnerBattery.lowBatteryOf(null, policy)).to.equal(false)
    expect(zebrunnerBattery.lowBatteryOf(1, zebrunnerBattery.lowBatteryPolicy(0, 25)))
      .to.equal(false)
  })

  it('should not release below the threshold', function() {
    expect(zebrunnerBattery.lowBatteryPolicy(20, 10)).to.eql({threshold: 20, release: 20})
    expect(zebrunnerBattery.lowBatteryOf(20, zebrunnerBattery.lowBatteryPolicy(20, 10)))
      .to.equal(false)
  })
})
