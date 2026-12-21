# kid-limits settings file format

The file that the parent publishes and `/usr/libexec/kid-limits` fetches and stores.

```json
{
  "days": {
    "mon": {"from": "15:00", "until": "20:00", "minutes": 120},
    "tue": {"from": "15:00", "until": "20:00", "minutes": 120},
    "wed": {"from": "15:00", "until": "20:00", "minutes": 120},
    "thu": {"from": "15:00", "until": "20:00", "minutes": 120},
    "fri": {"from": "15:00", "until": "20:00", "minutes": 120},
    "sat": {"from": "10:00", "until": "20:00", "minutes": 180},
    "sun": {"from": "10:00", "until": "20:00", "minutes": 180}
  },
  "extra": {"date": "2026-12-20", "minutes": 30}
}
```

## Top level

| Key | Type | Required | Meaning |
| :---- | :---- | :---- | :---- |
| `days` | object | yes | Policy per weekday |
| `extra` | object or `null` | no | Dated extra time for one day |

## `days`

Exactly the seven keys `mon` `tue` `wed` `thu` `fri` `sat` `sun`

Each day object:

| Key | Type | Range | Meaning |
| :---- | :---- | :---- | :---- |
| `from` | string | `HH:MM`, `00:00`–`24:00` | Allowed hours start |
| `until` | string | `HH:MM`, `00:00`–`24:00` | Allowed hours end |
| `minutes` | int | 1–1440 | Daily screen-time minutes |

Rules:

* `from` must be before `until`.
* `from` `00:00` and `until` `24:00` means: no allowed-hours limit that day
* `minutes` `1440` means: no daily-minutes limit that day

## `extra`

Optional, `null` or a missing key means no extra time. Present at most once:

| Key | Type | Range | Meaning |
| :---- | :---- | :---- | :---- |
| `date` | string | `YYYY-MM-DD`, a real calendar date | The one date it applies to |
| `minutes` | int | 0–720 | Extra minutes for that date (up to 12h) |

Rules:

* Absolute total for its date: that day's `minutes` become `min(minutes + extra.minutes, 1440)`.
* Applies only to the exact `date` on the laptop's local clock; ignored on any other date.
* Never moves `until`.

## Validation

The file is accepted only if every rule holds
