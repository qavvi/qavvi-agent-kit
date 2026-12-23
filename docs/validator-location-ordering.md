# When the closest validator depends on how you measure

The [SIMD-0674 draft at 2a456ae](https://github.com/solana-foundation/solana-improvement-documents/blob/2a456ae23ad34c6e5855b9548a8646a3af6ea822/proposals/0674-validator-location-registration.md#L291-L312) compares squared straight-line distances through Earth (`dist2`). It says these comparisons always preserve the order of distances along the surface. That holds on a sphere. Here is a counterexample on the WGS84 ellipsoid.

Start at latitude 0°, longitude 0°, height zero. The point due north is closer by chord. The point due east is closer along the surface by about 1,063 meters.

| Destination | Rounded ECEF coordinates (m) | Draft `dist2` (m²) | WGS84 surface distance (m) |
| --- | --- | ---: | ---: |
| 60° N, 0° | `(3197105, 0, 5500477)` | 40,374,211,812,553 | 6,654,072.819 |
| 0°, 59.765° E | `(3211697, 5510502, 0)` | 40,391,974,565,604 | 6,653,009.367 |

## Reproduce the comparison

From the Agent Kit repository root, run the offline checker and compare `distanceSquaredMeters`. Both destinations and the starting point `(6378137, 0, 0)` pass the draft coordinate checks.

```sh
node cli/validator-location.mjs --lat-lon 0 0 --to --lat-lon 60 0
node cli/validator-location.mjs --lat-lon 0 0 --to --lat-lon 0 59.765
```

Independently compute the shortest surface paths from the original latitude and longitude with [GeographicLib 2.1](https://pypi.org/project/geographiclib/2.1/). Its [inverse geodesic calculation](https://geographiclib.sourceforge.io/html/python/code.html#geographiclib.geodesic.Geodesic.Inverse) returns `s12` in meters. In a Python virtual environment, run

```sh
python -m pip install geographiclib==2.1
python - <<'PY'
from geographiclib.geodesic import Geodesic

for lat, lon in [(60, 0), (0, 59.765)]:
    path = Geodesic.WGS84.Inverse(0, 0, lat, lon)
    print(f"{path['s12']:.3f}")
PY
```

Rounding cannot explain the reversal. The two chords differ by about 1,398 meters. The starting coordinates are exact, and rounding each destination to the nearest meter on each axis changes its chord length by at most √3/2 meters.

The draft's integer comparison remains deterministic. Clients should keep using `dist2` to match the proposal. This example only concerns the geometric interpretation. It makes no prediction about network latency or a particular leader schedule.
