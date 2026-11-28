# School bell MQTT protocol

This contract is the interface between the ESP32 MQTT bridge and the browser dashboard. The Arduino R4 Minima remains responsible for bell timing. It must keep its locally stored schedule and continue ringing correctly while the network or broker is unavailable. The website never connects directly to the Arduino or ESP32.

## Broker and topics

The browser connects to the broker over **secure WebSockets (WSS)**. This dashboard defaults to port `8084` and path `/mqtt` for EMQX Serverless; its `config.js` is the source of the browser transport defaults. Other broker deployments may require different values. The ESP32 connects using its supported MQTT transport. Use broker ACLs to restrict each device to its own topic prefix.

For device ID `school1`, the topic prefix is:

```
schoolbell/school1/
```

The device ID is one MQTT topic level. Firmware and dashboard must agree on it. Do not include `/` in the device ID.

| Topic suffix | Direction | Retain | Payload |
|---|---|---:|---|
| `online` | Device → broker | Yes | UTF-8 `online` or `offline` |
| `status` | Device → broker | Recommended yes | JSON device status, about every 10 seconds |
| `bells` | Device → broker | Yes | JSON array of bell entries |
| `holidays` | Device → broker | Yes | JSON array of holiday entries |
| `cmd` | Browser → device | No | JSON command envelope, QoS 1 |
| `resp` | Device → browser | No | JSON response envelope |

Set the ESP32 Last Will to `offline` on the retained `online` topic. On a successful MQTT connection, publish retained `online`; on a graceful disconnect, publish retained `offline` before disconnecting. Clear or replace stale retained state as appropriate during commissioning.

The website subscribes to `online`, `status`, `bells`, `holidays`, and `resp` under its configured device prefix. It publishes only to `cmd`. The device should publish each `resp` on the matching device's `resp` topic.

## Device status

Publish a JSON object about every 10 seconds:

```json
{"t":"14:05:09","d":"28/11/2026","dow":6,"nb":12,"nh":2,"hol":false,"rssi":-60,"up":12345,"fw":"1.0"}
```

| Key | Type | Meaning |
|---|---|---|
| `t` | string | Device time, `HH:MM:SS` (24-hour) |
| `d` | string | Device date, `DD/MM/YYYY` |
| `dow` | integer | Day of week: 1 Monday through 7 Sunday |
| `nb` | integer | Number of configured bells |
| `nh` | integer | Number of configured holidays |
| `hol` | boolean | `true` when today's schedule has no bells (including a holiday or Sunday) |
| `rssi` | integer | Wi-Fi signal strength in dBm |
| `up` | integer | ESP32 uptime in seconds |
| `fw` | string | Firmware version |

The status values are informational. The website does not make the device ring based on its clock or status payload.

## Bell schedule

Publish the full schedule as a retained JSON array whenever it changes and in response to `refresh`:

```json
[{"i":0,"day":8,"h":9,"m":0,"pat":0,"dur":5,"pul":0,"pms":0,"name":"Morning"}]
```

Each entry uses:

| Key | Type | Limits / meaning |
|---|---|---|
| `i` | integer | Zero-based current array index; compact indexes after deletion |
| `day` | integer | `0` every day; `1` Monday through `7` Sunday; `8` Monday–Saturday |
| `h` | integer | Hour, 0–23 |
| `m` | integer | Minute, 0–59 |
| `pat` | integer | `0` continuous, `1` pulsed |
| `dur` | integer | Continuous ring duration in seconds, 1–255; ignored for pulsed |
| `pul` | integer | Pulse count, 1–20 for pulsed; ignored for continuous |
| `pms` | integer | Pulse ON time in milliseconds, 50–5000 for pulsed; ignored for continuous |
| `name` | string | 1–8 ASCII letters, digits or spaces |

Maximum capacity is 105 bells total and 15 entries for each day code. The day-code capacity is based on the stored value, not expanded weekdays. Sunday is considered a holiday by the bell firmware: entries for day `7` are accepted as configuration but must not ring.

Use the provided `i` values as the current indexes when processing `del`. A delete shifts the following indexes down. After any schedule mutation, republish the **entire** array with compact indexes, retained.

## Holiday schedule

Publish the full holiday list as a retained JSON array whenever it changes and in response to `refresh`:

```json
[{"i":0,"d":15,"m":8}]
```

`i` is the current zero-based list index, `d` is 1–31, and `m` is 1–12. Entries repeat each year. Maximum capacity is 10 entries. Validate month/day combinations in firmware, including leap day policy (the browser accepts a date only when it is a valid calendar date in the selected year). Republish the complete list with compact indexes after each mutation.

## Commands and responses

Commands are JSON objects published to `cmd` with QoS 1 and `retain=false`:

```json
{"id":"unique-command-id","cmd":"ring","args":{"sec":5}}
```

`id` is a unique string for each command. The device must respond on `resp` with the same ID:

```json
{"id":"unique-command-id","ok":true,"err":""}
```

For errors, set `ok` to `false` and give a short, safe-to-display explanation in `err`. The browser waits up to six seconds for a matching response. Ignore duplicate command IDs if practical, since QoS 1 may deliver a command more than once. A successful response means the command was accepted/completed; for schedule mutations also publish updated retained schedule topics. Do not claim a schedule update succeeded unless it was persisted by the controller as required.

| `cmd` | `args` | Behavior |
|---|---|---|
| `ring` | `{"sec":1}` through `{"sec":255}` | Ring manually for the requested duration |
| `stop` | `{}` | Stop a manual ring, if active |
| `add` | `{"day":0,"h":9,"m":0,"pat":0,"dur":5,"pul":0,"pms":0,"name":"Morning"}` | Add one bell, validating all limits |
| `del` | `{"i":0}` | Delete the bell at its current array index |
| `hadd` | `{"d":15,"m":8}` | Add a recurring annual holiday |
| `hdel` | `{"i":0}` | Delete holiday at its current array index |
| `time` | `{"y":2026,"mo":11,"d":28,"h":14,"mi":5,"s":9}` | Set controller RTC date and time |
| `clear` | `{}` | Clear all bells and holidays from persistent storage |
| `refresh` | `{}` | Republish retained `bells` and `holidays` |

The firmware must validate every command independently of browser-side checks. It should use the existing Arduino/RTC persistence design and should not rely on the website to maintain the schedule.

## Browser behavior and sequencing

The dashboard waits for retained `bells` and `holidays` after subscribing. After a successful `add`, `del`, `hadd`, `hdel`, or `clear`, the device republishes **both** retained schedule topics. For these mutations, the browser waits for the matching `resp` and then fresh retained `bells` and `holidays` messages before considering the UI synchronized. It does not optimistically insert, remove, or reindex schedule rows.

An edit is implemented as `del` followed by `add`. Since deletion shifts indexes, the browser waits for the republished retained array after `del` and then issues the add. Bulk import and preset apply are sequential and stop on the first failure. A `refresh` can be used to request the canonical device state again.

## Security and operations

Use TLS/WSS, unique strong credentials, broker ACLs scoped to the required device topics, and rotate credentials if exposed. Do not place broker passwords in firmware source control or static website files. The browser holds its broker password only in session storage for the active tab session; it is not remembered across sessions.
