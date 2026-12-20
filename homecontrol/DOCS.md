# Home Control reliability recorder

The recorder watches Home Assistant's state changes and keeps a private history of when each device was available, unavailable or unknown. That history is the input for the Home Control reliability report.

## What it can and cannot do

- **Read-only.** The add-on uses the token Home Assistant gives every add-on with API access (`homeassistant_api`). Home Assistant has no read-only version of that token, so in principle it could do more. The recorder sends only four kinds of messages: authentication, event subscriptions (state changes and registry updates), reads of the current states and the entity and device registries, and heartbeats. A test checks every message it sends.
- **No published network ports** and no Supervisor API access. Home Assistant handles report sign-in through Ingress.
- **Nothing leaves your home.** There is no telemetry. If the trial ever asks to count installations, it will be a separate option that is off until you turn it on.

## Options

| Option | Default | Meaning |
|---|---|---|
| `retention_days` | 30 | How many days of history to keep (1–3650). Older history is deleted. |
| `switched_lights` | none | Lights whose power a wall or door switch cuts, by entity ID (`light.hall_lamp`). Such a light goes unavailable whenever the switch is off. The report still shows it, at the end of the list, but its outages aren't counted as dropouts and don't join other devices' shared dropouts. The `homecontrol_wall_switch` label does the same (see Labels). |

## Labels

You can also set the recorder up with Home Assistant labels (**Settings → Areas, labels & zones → Labels**). Create a label with one of these names and put it on a device or on a single entity:

| Label | On a device | On an entity |
|---|---|---|
| `homecontrol_wall_switch` | The device is cut by a wall switch: shown at the end of the report, its outages not counted as dropouts, as with `switched_lights`. | The same for the device the entity belongs to. |
| `homecontrol_ignore` | The device is left out of the report, its counts and shared dropouts. | Only that entity is left out; the device is judged by its other entities. |

A label named "HomeControl wall switch" works too: Home Assistant gives it the ID `homecontrol_wall_switch`. Adding or removing a label takes effect within seconds, without restarting the add-on. History is still recorded for labelled devices, so removing `homecontrol_ignore` brings a device back with its full history.

## How a device is judged

A device is available while any of its entities is. A device that has a connectivity sensor (a `binary_sensor` with the *connectivity* device class, such as Tado's *Connection state*) is judged by that sensor alone: off or unavailable means the device is offline. Cloud integrations keep a device's other entities available after it loses its connection, so without this its outages would go unseen.

Devices behind a bridge or hub (Home Assistant's *connected via*) are listed right after it. When the bridge goes offline and takes them along, that counts once, under the bridge.

## Your data

History is stored in the add-on's private data folder (`/data/home-assistant.sqlite`). It contains entity and device names and IDs, and availability times. It survives restarts and updates and is included in Home Assistant backups of the add-on. Uninstalling the add-on deletes it.

## The report

Start the add-on and click **Open Web UI**. Enable **Show in sidebar** to keep the report in the Home Assistant menu. It uses the existing history in `/data` and accepts connections only from the Ingress proxy. With SSH access to the host, you can also export the history for the diagnostic:

```sh
docker exec addon_<repository>_homecontrol node /app/addon.ts export 2026-11-01T00:00:00Z 2026-11-15T00:00:00Z
```

## Security

Found a security problem? Write to security@devitalsoftware.com. Please include the add-on version and what an attacker can do. We reply within 72 hours, and every version gets security fixes for at least five years after its release.
