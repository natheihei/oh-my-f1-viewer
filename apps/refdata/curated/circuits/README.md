# Curated circuit overlays

Place optional per-circuit JSON files here named `{circuitKey}.json` (using F1's own `circuitKey`, e.g. `9.json` for Austin).

During `npm run refdata:build`, any field present in a curated file overrides the auto-derived value from F1's archives while leaving unspecified fields auto-derived.

## Example (`9.json`)

```json
{
  "name": "Austin",
  "rotation": 0,
  "corners": [
    { "number": 1, "x": 3743.5, "y": -4013.4, "angle": -44.65, "distance": 6420.3 }
  ],
  "pitLoss": {
    "normal": 21.0
  },
  "marshalSectors": 18,
  "byYear": {
    "2023": {
      "pitLoss": { "normal": 22.1 }
    }
  }
}
```

- All fields are optional.
- `pitLoss` merges at the field level (`normal`, `safetyCar`, `virtualSafetyCar`), so overriding one value keeps the auto-derived values for the others.
- `byYear` applies season-specific overrides when a circuit is reprofiled or its pit-lane speed limit changes.
