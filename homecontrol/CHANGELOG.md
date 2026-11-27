# Changelog

## 0.3.0

- A bridge going offline counts once, under the bridge. The devices behind it are listed right after it, and the bridge says how many went with it.
- New option `switched_lights`: lights cut by a wall switch are shown but not counted as dropouts.
- Builds on Home Assistant's own Supervisor (the image now starts from `node:24-alpine` directly).

## 0.2.0

- Open the reliability report from the Home Assistant sidebar using Ingress.

## 0.1.0

- First version for the trial: records device availability from Home Assistant with the Supervisor's token, keeps history in `/data`, read-only.
