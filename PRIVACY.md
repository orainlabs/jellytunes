# Privacy Policy

JellyTunes is developed by Orain Labs. We believe in transparency and minimal data collection.

## Update Check

JellyTunes looks for a new version when it starts, about once a day while it keeps running, and when you ask for it in the About screen. Release builds only; development builds never ask.

The request goes to our endpoint (`api.orainlabs.dev`). That endpoint asks GitHub for the latest release of `orainlabs/jellytunes` and passes the answer back. GitHub receives the app version, platform and CPU architecture from our endpoint, not from your computer. The request carries the app version, the platform (`mac`, `windows`, `linux` or `linux-snap`), the CPU architecture and whether you turned statistics off.

## What We Count

With **Anonymous usage statistics** on, each update check adds 1 to a daily counter for the combination of:

- app version (for example `v1.2.0`)
- platform
- country

The country comes from your connection. We do not store your IP address. We store the date only, not the time. Counters are deleted after 90 days.

No account, name, library content, device or file name is sent or stored.

## Why

The counters tell us which versions and platforms are in use, so we can prioritize bug fixes and compatibility work.

## How to Opt Out

Toggle **Anonymous usage statistics** off in the About screen. The update check still happens, because it is how you learn about a new version. The request is marked as opted out and nothing is counted.

## Questions?

Contact us at [hi@orainlabs.dev](mailto:hi@orainlabs.dev) or open an issue on [GitHub](https://github.com/orainlabs/jellytunes/issues).
