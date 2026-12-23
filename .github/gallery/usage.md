# Usage of stf

## Run

Deploy it with the farm: the installation guide of [Zebrunner MCloud](https://github.com/zebrunner/mcloud) (the head) and [mcloud-agent](https://github.com/zebrunner/mcloud-agent) (the device hosts) sets its configuration. The units of the image, their environment variables and their routes are in [ZEBRUNNER.md](https://github.com/zebrunner/stf/blob/develop/ZEBRUNNER.md).

## Tags

| Tag | The image |
| --- | --- |
| `<version>`, e.g. `3.1.3` | a release, never overwritten: [the releases](https://github.com/zebrunner/stf/releases) |
| `<version>-develop-latest` | the newest build of the `develop` branch, the only one kept (its label `org.opencontainers.image.version` is `<version>-develop-<sha>`, the first 7 characters of the commit) |

Use a release in production. The other tags are the builds of the earlier processes and are not supported.
