# Changelog

## 0.4.1

- Set the add-on up with Home Assistant labels, on a device or on a single entity: `homecontrol_wall_switch` marks it as cut by a wall switch (like the `switched_lights` option), `homecontrol_ignore` leaves it out of the report and its counts. Adding or removing a label takes effect without restarting the add-on.

## 0.4.0

- Cloud devices such as Tado are judged by their connectivity sensor (for example *Connection state*): off means the device is offline, even while its temperature and battery still show. When their Internet Bridge loses its connection, that counts once, under the bridge, not as a dropout on every device behind it.
- "Did the fix help?" markers set themselves: a firmware update, a device paired again under a new id, or new batteries (a jump to 90 % or more after days under 90 %) marks the device, and the report compares around its latest marker when no time is chosen.

## 0.3.0

- A bridge going offline counts once, under the bridge. The devices behind it are listed right after it, and the bridge says how many went with it.
- New option `switched_lights`: lights cut by a wall switch are shown but not counted as dropouts.
- Builds on Home Assistant's own Supervisor (the image now starts from `node:24-alpine` directly).

## 0.2.0

- Open the reliability report from the Home Assistant sidebar using Ingress.

## 0.1.0

- First version for the trial: records device availability from Home Assistant with the Supervisor's token, keeps history in `/data`, read-only.
