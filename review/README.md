# ISMN QC Review (branch `review`)

Expert review of the in situ soil moisture records: see what the algorithm did, mark periods, and
write the result as `decisions.csv` for `sm_qc/run_after_review.sh`.

```
 products/station_record_v1 (Discover)
        │  1. pre-processing          python3 build_json.py
        ▼
 web/data/  stations.js, seed.js, st/<station>.js
        │
   ┌────┴───────────────────────────┐
   ▼ PHASE 1  local                 ▼ PHASE 2  shared
 open web/index.html             python3 server/app.py serve   (or podman-compose up -d)
 annotations in your browser     annotations on the server, every reviewer, login by token
   └──────── Export decisions.csv ┘
                    │
        bash sm_qc/run_after_review.sh
```

## 1. Pre-processing (once after every pipeline run)

```bash
git clone -b review https://github.com/mhle510/ismndashboard.git
cd ismndashboard/review
python3 build_json.py --product /discover/nobackup/projects/hydro-proc/datasets/ISMN/products/station_record_v1
```

| Option | Default | Meaning |
|---|---|---|
| `--product` | `products/station_record_v1` | sm_qc station_record product |
| `--out` | `web/data` | where the data files go |
| `--networks` | all | e.g. `SCAN,USCRN` |
| `--all-stations` | off | also stations the algorithm excluded |
| `--start`, `--end` | 2001-01-01, 2025-12-31 | days written |

Needs numpy and pandas. One file per station (about 0.2-0.3 MB), loaded only when the station is opened.

## 2. Phase 1: local (one reviewer, no server)

Copy the `web` folder to your laptop and open `web/index.html` in a browser.

- Your annotations are kept in this browser only. **Export decisions.csv** often, to keep a copy.
- **Import decisions.csv** adds another reviewer's file (or the earlier Google Sheet decisions).

## 3. Phase 2: shared (several reviewers)

Without a container (Python 3.9+, nothing to install):
```bash
cd review/server
python3 app.py add-user HL --role admin       # prints HL's access token
python3 app.py add-user Elise                 # one token per reviewer
python3 app.py serve --port 8000              # open http://<host>:8000
python3 app.py export > decisions.csv         # all annotations, for run_after_review.sh
```

With a container (Podman or Docker):
```bash
cd review
podman-compose up -d                          # or: docker compose up -d
podman-compose exec review python3 /app/server/app.py add-user HL --role admin
```

| Item | Where |
|---|---|
| Annotations | `state/annotations.sqlite` (**back this up**: it is the reviewers' work) |
| Users and tokens | `state/users.csv` (send each reviewer only their own token) |
| Earlier decisions | `web/data/seed.js`, imported once at the first start |
| API description | top of `server/app.py` |

Access is by token for an invited group. For a public site, put it behind NASA login (Earthdata / ORCID) first.

## 4. The page

| Part | What it shows |
|---|---|
| Map and work queue | colour by review state: no annotation, annotated by you, disagreement |
| Depths | each real depth in its own panel; 5, 10, 20, 50, 100 cm ticked by default; Separate or Overlay |
| Lines | grey = raw SM, black = final SM |
| Removed days | dots by reason (range, stuck, no valid soil T, period consistency, outlier, expert review); gap-filled = cyan ▲ |
| Frozen soil | blue shading where soil T ≤ 0 °C (that depth's soil T) |
| Algorithm evidence | amber box = algorithm period; green dotted lines = final period; orange dashed = sensor change; trend and coupling badges per depth |
| Annotations | coloured boxes: red = remove, green = keep, purple = new period, grey = note |

### Annotate

1. Choose **Apply to series** (one depth or all depths).
2. **Span**: drag across a chart, or type the dates. **Point**: click one day.
3. Choose a **flag** (list below), a **decision for the pipeline**, a **confidence**, and an optional note. Save.

| Decision | Depth | Dates | decisions.csv |
|---|---|---|---|
| DELETE | optional (blank = all) | optional | removes days |
| RESTORE | optional | optional | brings back days removed by the period / outlier tests |
| SET_PERIOD | – | needed | new period for the station |
| ADD_DEPTH / DROP_DEPTH | needed | – | keep / remove a depth |
| EXCLUDE_STATION | – | – | removes the station |
| ACCEPT | – | – | keep the algorithm result |
| NOTE | optional | optional | comment only, not exported |

Flags (design document §6.5): out_of_range_low, out_of_range_high, spike, step_change, flatline, noise,
implausible_dynamics, no_response_to_rain, frozen_soil, snow_influence, saturation_ponding, dryout_decoupling,
sensor_failure, sensor_change, calibration_drift, maintenance_disturbance, missing_gap, good_confirmed,
suspect_unknown_cause, other (free text). The flag, confidence and note go into the `comment` column.

### Agreement rules

| Term | Rule |
|---|---|
| Disagreement | two reviewers, overlapping dates and depth, one removes and the other keeps (or two SET_PERIOD > 30 days apart) |
| Majority | the decision type (remove / keep / period) held by more than half of the reviewers of that station |
