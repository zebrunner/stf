#!/bin/bash
# Fork (Zebrunner): boots an iOS simulator and starts WebDriverAgent on it for test/zebrunner-ios,
# see .github/workflows/zebrunner-ios.yml. Prints the UDID of the simulator.
#
# usage: zebrunner-ios-simulator.sh <ios-major> [<runtime-version-to-download>]
# The simulator and WebDriverAgent keep running; stop them with `xcrun simctl shutdown <udid>`.
# env:   WDA_REF (the WebDriverAgent release), WDA_DIR (where to unpack it), LOG_DIR
set -euo pipefail

ios_major="$1"
download_version="${2:-}"
wda_ref="${WDA_REF:-v16.15.0}"
wda_dir="${WDA_DIR:-$PWD/.wda}"
log_dir="${LOG_DIR:-$PWD/ios-logs}"
mkdir -p "$log_dir"
# The stages reached, for the verdict of the leg (zebrunner-ci.mts ios-verdict)
stages="$log_dir/stages"
: > "$stages"

note() {
  echo "=== $* ===" >&2
}

# runtime <major>: the identifier of the newest installed iOS runtime of that major version, of the ones with an
# iPhone other than the iPhone Duo when there is one: some images of Xcode 27.1 also have a runtime of the same version
# for the Duo only (iOS-27-2-iPhone19-4), on which the runner of WDA never starts (see iphone)
runtime() {
  xcrun simctl list runtimes -j | node -e "
    let d = ''
    process.stdin.on('data', (c) => { d += c })
    process.stdin.on('end', () => {
      const all = JSON.parse(d).runtimes
        .filter((r) => r.platform === 'iOS' && r.isAvailable && r.version.split('.')[0] === '$1')
        .sort((a, b) => a.version.localeCompare(b.version, undefined, {numeric: true}))
      const phones = all.filter((r) => (r.supportedDeviceTypes || [])
        .some((t) => t.productFamily === 'iPhone' && !/[.]iPhone-Duo/.test(t.identifier)))
      const found = (phones.length ? phones : all).pop()
      process.stdout.write(found ? found.identifier : '')
    })"
}

# iphone <runtime>: the newest iPhone type the runtime supports, by the iOS version it came with.
# Not the iPhone Duo of Xcode 27.1 when the runtime has another iPhone: XCTest fails to background
# the runner of WDA on it ("Failed to background test runner") on every launch (#1083: the image had
# an iOS 27.1 runtime with the Duo only, the iOS 27.2 one of 2026-11-25 has all the iPhones)
iphone() {
  local types
  types=$(xcrun simctl list devicetypes -j)
  xcrun simctl list runtimes -j | TYPES="$types" node -e "
    let d = ''
    process.stdin.on('data', (c) => { d += c })
    process.stdin.on('end', () => {
      const since = {}
      JSON.parse(process.env.TYPES).devicetypes.forEach((t) => { since[t.identifier] = t.minRuntimeVersion || 0 })
      const r = JSON.parse(d).runtimes.find((r) => r.identifier === '$1')
      const all = (r.supportedDeviceTypes || [])
        .filter((t) => t.productFamily === 'iPhone')
        .sort((a, b) => (since[a.identifier] || 0) - (since[b.identifier] || 0))
      console.error('iPhone types: ' + all.map((t) => t.identifier.split('.').pop()).join(' '))
      const others = all.filter((t) => !/[.]iPhone-Duo/.test(t.identifier))
      const phones = others.length ? others : all
      process.stdout.write(phones.length ? phones[phones.length - 1].identifier : '')
    })"
}

# wda_sha256 <ref>-<arch>: the sha256 of WebDriverAgentRunner-Build-Sim-<arch>.zip of the release
# (the digests of its assets on https://github.com/appium/WebDriverAgent/releases), a new WDA_REF
# needs its own
wda_sha256() {
  case "$1" in
    v16.15.0-arm64) echo 447270266d582a5f69b59910ca24a76a821560347e0d77703844a8f9dfb42807 ;;
    v16.15.0-x86_64) echo 247624a6bfc83a014c2b307b98ce24c6bf0fb4273675398c88df05f326a2a98d ;;
  esac
}

# download_wda <arch> <sha256>: the simulator build of the release (Xcode 16.4, iOS 13 and later)
# instead of a build of the sources, which took 1.5-7.5 minutes of every leg
download_wda() {
  local zip="$wda_dir/wda-$wda_ref-$1.zip"
  mkdir -p "$wda_dir"
  curl -fsSL --retry 3 --retry-all-errors -o "$zip" \
    "https://github.com/appium/WebDriverAgent/releases/download/$wda_ref/WebDriverAgentRunner-Build-Sim-$1.zip"
  echo "$2  $zip" | shasum -a 256 -c -
  unzip -q -o "$zip" -d "$wda_dir"
  rm "$zip"
}

# wait_wda: the download started below, while the simulator boots
wait_wda() {
  if [[ -n "${wda_download:-}" ]] && ! wait "$wda_download"; then
    echo "::error::WebDriverAgent $wda_ref could not be downloaded, see $log_dir/wda-download.log" >&2
    exit 1
  fi
}

runner="$wda_dir/WebDriverAgentRunner-Runner.app"
if [[ ! -d "$runner" ]]; then
  arch=$(uname -m)
  sum=$(wda_sha256 "$wda_ref-$arch")
  if [[ -z "$sum" ]]; then
    echo "::error::no sha256 of WebDriverAgent $wda_ref for $arch in $0" >&2
    exit 1
  fi
  note "downloading WebDriverAgent $wda_ref ($arch)"
  download_wda "$arch" "$sum" > "$log_dir/wda-download.log" 2>&1 &
  wda_download=$!
fi

note "Xcode: $(xcodebuild -version | tr '\n' ' ')"
echo "xcode=$(xcodebuild -version | head -1 | sed 's/^Xcode //')" >> "$stages"
runtime_id=$(runtime "$ios_major")
if [[ -z "$runtime_id" && -n "$download_version" ]]; then
  note "downloading the iOS $download_version runtime"
  # xcodes also has the runtimes Xcode no longer offers, and installs them as root
  xcodebuild -downloadPlatform iOS -buildVersion "$download_version" >&2 ||
    sudo xcodes runtimes install "iOS $download_version" >&2 ||
    true
  runtime_id=$(runtime "$ios_major")
fi
if [[ -z "$runtime_id" ]]; then
  echo "::error::no iOS $ios_major simulator runtime for this Xcode" >&2
  xcrun simctl list runtimes >&2
  exit 1
fi

echo "runtime=$(echo "$runtime_id" | sed -e 's/.*iOS-//' -e 's/-/./g')" >> "$stages"
device_type=$(iphone "$runtime_id")
note "runtime $runtime_id, device $device_type"
udid=$(xcrun simctl create "stf-ios-$ios_major" "$device_type" "$runtime_id")
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b >&2
echo "simulator=$udid" >> "$stages"

wait_wda
note "starting WebDriverAgent"
# The runner app starts its tests itself when launched, `xcodebuild test` hung on iOS 16
runner_id=com.facebook.WebDriverAgentRunner.xctrunner
xcrun simctl install "$udid" "$runner"

# WDA answers within two minutes of a launch, the first one on an older runtime included. A
# runner that hangs without a word (iOS 16), or whose UI testing fails to start ("Failed to
# background test runner", iOS 27), does not come back: it is launched again, the last time on a
# rebooted simulator
attempts=3
attempt_seconds=240
for attempt in $(seq 1 "$attempts"); do
  wda_log="$log_dir/wda.log"
  if (( attempt > 1 )); then
    wda_log="$log_dir/wda-$attempt.log"
  fi
  if (( attempt == attempts )); then
    note "rebooting the simulator"
    xcrun simctl shutdown "$udid" >&2 || true
    xcrun simctl boot "$udid"
    xcrun simctl bootstatus "$udid" -b >&2
  fi

  xcrun simctl launch --console-pty "$udid" "$runner_id" > "$wda_log" 2>&1 &
  launcher=$!
  echo "$launcher" > "$log_dir/wda.pid"
  deadline=$((SECONDS + attempt_seconds))
  while (( SECONDS < deadline )); do
    if curl -sf --max-time 5 http://127.0.0.1:8100/status > /dev/null; then
      note "WebDriverAgent is up (attempt $attempt)"
      echo "wda=up" >> "$stages"
      echo "$udid"
      exit 0
    fi
    if ! kill -0 "$launcher" 2> /dev/null || grep -q "Failed to initialize for UI testing" "$wda_log"; then
      break
    fi
    sleep 2
  done

  note "WebDriverAgent did not start (attempt $attempt of $attempts)"
  tail -50 "$wda_log" >&2
  kill "$launcher" 2> /dev/null || true
  xcrun simctl terminate "$udid" "$runner_id" 2> /dev/null || true
done
echo "::error::WebDriverAgent did not start" >&2
exit 1
