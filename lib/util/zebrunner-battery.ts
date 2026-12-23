/**
* Fork (Zebrunner): the low battery of a device (lowBattery of the device), decided by the processor
* on every battery update. Automation (mcloud-grid) skips such a device, the UI shows it; a user may
* still use it. The device is low below the threshold and is not low again from the release level
* on, so a device around the threshold does not flap; in between it keeps what it was.
**/

export interface LowBatteryPolicy {
  // %, 0 turns the check off
  threshold: number
  // %, at least the threshold
  release: number
}

export const DEFAULT_THRESHOLD = 15
export const DEFAULT_RELEASE = 25

// lowBatteryPolicy <threshold> <release>: the policy of the options of the processor, a release
// below the threshold is the threshold
export function lowBatteryPolicy(threshold: number, release: number): LowBatteryPolicy {
  var low = Number.isFinite(threshold) && threshold > 0 ? threshold : 0
  return {threshold: low, release: Number.isFinite(release) && release > low ? release : low}
}

// batteryPercent <level> <scale>: the charge in percent, null when the device does not know it
// (Android tells the level of its scale, iOS the percent with the scale 100)
export function batteryPercent(level: unknown, scale: unknown): number | null {
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 0) {
    return null
  }
  var of = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 100
  return level * 100 / of
}

// lowBatteryOf <percent> <policy>: whether the device is low, null to keep what it was (between
// the threshold and the release level); an unknown charge is not low, nor anything with the check off
export function lowBatteryOf(percent: number | null, policy: LowBatteryPolicy): boolean | null {
  if (percent === null || policy.threshold <= 0) {
    return false
  }
  if (percent < policy.threshold) {
    return true
  }
  return percent >= policy.release ? false : null
}

export default {
  DEFAULT_THRESHOLD
, DEFAULT_RELEASE
, lowBatteryPolicy
, batteryPercent
, lowBatteryOf
}
