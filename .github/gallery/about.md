# Zebrunner STF

- A fork of [DeviceFarmer/stf](https://github.com/DeviceFarmer/stf): the screen, touch, keys, apps, logs and shell of a device in a browser, and a REST API of the devices.
- iOS and tvOS devices through WebDriverAgent and go-ios, next to the Android devices.
- The sign-in through Zebrunner, access tokens kept as hashes, the enrolled device hosts (nodes) with their own tokens and CURVE keys.
- Remote debug (`adb connect`) over TLS for the user who holds the device only, the cleanup of a device between its uses.

The image is a part of [Zebrunner MCloud](https://github.com/zebrunner/mcloud), the device farm of [Zebrunner](https://zebrunner.com/): the STF units of the head of the farm, deployed by [Zebrunner MCloud](https://github.com/zebrunner/mcloud) (`TAG_STF`), and the base of the device image [mcloud-device](https://github.com/zebrunner/mcloud-device).

The source code, the documentation and the issues: [zebrunner/stf](https://github.com/zebrunner/stf). The license: [Apache License 2.0](https://github.com/zebrunner/stf/blob/develop/LICENSE).
