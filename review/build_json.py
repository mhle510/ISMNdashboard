#!/usr/bin/env python3
"""
build_json.py - pre-processing for the ISMN QC review dashboard.

Reads the sm_qc station_record product (algorithm results + final record) and writes
small JavaScript data files that the review page loads on demand (one file per station),
so the page opens fast even with hundreds of stations, from a local folder or a server.

Run from the ISMN root (or pass --product):
    python3 ismndashboard/review/build_json.py --product products/station_record_v1 \
        --out ismndashboard/review/web/data

Input (all inside --product; missing optional files are skipped with a note)
    2_period/candidates.csv                 algorithm proposal: status, period, depths
    3_final/final_stations.csv              after the expert review: period, depths, actions
    1_clean/station_table/stations.csv      name, lat, lon, elevation
    1_clean/stations/<NET>/<id>.csv.gz      every depth: sm_raw, sm_flag (Stage 1), st (valid soil T)
    2_period/stations/<NET>/<id>.csv.gz     qc_period (sm_triage) keep / remove per day   (optional)
    3_final/stations/<NET>/<id>.csv.gz      sm_final, qc_reason, fill_method                (optional)
    2_period/qc_homog/homog_summary.csv     trend / step test class per depth               (optional)
    3_coupling/coupling_summary.csv         depth-coupling status and tests per depth       (optional)
    2_period/qc_period/<NET>/triage_breaks.csv  sensor changes (accepted breaks)            (optional)
    review/decisions.csv                    earlier expert decisions -> shown as annotations (optional)

Output (--out)
    stations.js      window.STATIONS = {...}   station list for the map and the work queue
    seed.js          window.SEED = [...]       earlier decisions as annotations
    st/<id>.js       __station({...})          one station: every depth, day by day

Day category per depth (string, one character per day):
    0 final value (kept)   1 range   2 stuck sensor   3 no valid soil T   4 frozen soil
    5 missing (inside the final period)   6 period consistency (sensor change / bad period)
    7 statistical outlier  8 expert review   F gap-filled   9 raw only (outside the final
    period or depth not selected)   - no value
Only needs numpy and pandas.
"""
import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime

import numpy as np
import pandas as pd

STD_DEPTHS = [5, 10, 15, 20, 30, 50, 100]
DEC_TESTS = ["missing", "low_value", "flatline", "wavelet", "granger"]   # decide the status
INFO_TESTS = ["abrupt_change"]                                           # information only
REASON_CAT = {"missing": "5", "range": "1", "streak": "2", "no_soilT": "3", "frozen": "4",
              "period": "6", "outlier": "7", "expert": "8"}
SCALE = 10000           # SM stored as integers (1e-4 m3/m3)


def safe_name(sid):
    return re.sub(r"[^A-Za-z0-9_.#-]", "_", sid)


def station_file(base, net, sid):
    return os.path.join(base, net, safe_name(sid) + ".csv.gz")


def read_opt(path, **kw):
    if os.path.exists(path):
        return pd.read_csv(path, **kw)
    print(f"  note: {path} not found, skipped")
    return None


def std_depth(x, station_depths):
    """native depth -> standard depth of this station (nearest within max(1 cm, 10 %))."""
    best = min(station_depths, key=lambda d: abs(d - x)) if station_depths else None
    if best is not None and abs(best - x) <= max(1.0, 0.1 * best):
        return best
    return None


def runs(mask):
    """[[i0, i1], ...] runs of True (inclusive)."""
    if not mask.any():
        return []
    m = np.concatenate([[False], mask, [False]]).astype(int)
    d = np.diff(m)
    return [[int(a), int(b) - 1] for a, b in zip(np.where(d == 1)[0], np.where(d == -1)[0])]


def clean_txt(v):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return ""
    return str(v)


def depth_list(v):
    return [float(x) for x in re.split(r"[;|, ]+", clean_txt(v)) if x.strip()]


def as_depth(x):
    x = float(x)
    return int(x) if x.is_integer() else x


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--product", default="products/station_record_v1")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "web", "data"))
    ap.add_argument("--networks", default="", help="comma list, default all")
    ap.add_argument("--all-stations", action="store_true",
                    help="also stations the algorithm excluded (default: candidates + kept stations)")
    ap.add_argument("--start", default="2001-01-01")
    ap.add_argument("--end", default="2025-12-31")
    a = ap.parse_args()
    P = a.product
    os.makedirs(os.path.join(a.out, "st"), exist_ok=True)
    D0, D1 = pd.Timestamp(a.start), pd.Timestamp(a.end)

    # ---- station tables ----
    cand = read_opt(os.path.join(P, "2_period", "candidates.csv"), dtype=str)
    fin = read_opt(os.path.join(P, "3_final", "final_stations.csv"), dtype=str)
    stab = read_opt(os.path.join(P, "1_clean", "station_table", "stations.csv"), dtype=str)
    if cand is None and fin is None:
        sys.exit("Neither 2_period/candidates.csv nor 3_final/final_stations.csv found in " + P)
    cand = cand if cand is not None else pd.DataFrame(columns=["station_id", "network"])
    fin = fin if fin is not None else pd.DataFrame(columns=["station_id", "network"])
    ids = set(fin.station_id)
    if a.all_stations:
        ids |= set(cand.station_id)
    else:
        ids |= set(cand.station_id[cand.get("status", pd.Series("candidate", index=cand.index)).fillna("") == "candidate"])
    info = {}
    for df in (stab, cand, fin):          # later tables win for the same field
        if df is None:
            continue
        for r in df.to_dict("records"):
            if r["station_id"] in ids:
                info.setdefault(r["station_id"], {}).update({k: v for k, v in r.items() if clean_txt(v) != ""})
    nets = {x for x in a.networks.split(",") if x}
    if nets:
        info = {k: v for k, v in info.items() if v.get("network") in nets}
    candi = cand.set_index("station_id").to_dict("index") if len(cand) else {}
    fini = fin.set_index("station_id").to_dict("index") if len(fin) else {}

    hom = read_opt(os.path.join(P, "2_period", "qc_homog", "homog_summary.csv"), dtype={"station_id": str})
    cpl = read_opt(os.path.join(P, "3_coupling", "coupling_summary.csv"), dtype={"station_id": str})
    homd = {} if hom is None else {(r["station_id"], float(r["std_depth_cm"])): r for r in hom.to_dict("records")}
    cpld = {} if cpl is None else {(r["station_id"], float(r["std_depth_cm"])): r for r in cpl.to_dict("records")}
    brk = []
    for f in glob.glob(os.path.join(P, "2_period", "qc_period", "*", "triage_breaks.csv")):
        b = pd.read_csv(f, dtype={"station_id": str, "date": str})
        if "accepted" in b:
            b = b[b["accepted"].astype(str).str.lower().isin(["true", "1"])]
        brk.append(b)
    brk = pd.concat(brk) if brk else None
    if brk is None:
        print("  note: no triage_breaks.csv found, sensor changes not shown")

    clean_dir = os.path.join(P, "1_clean", "stations")
    per_dir = os.path.join(P, "2_period", "stations")
    fin_dir = os.path.join(P, "3_final", "stations")
    stations, nbytes = {}, 0
    for k, sid in enumerate(sorted(info)):
        s = info[sid]
        net = s.get("network", "")
        f = station_file(clean_dir, net, sid)
        if not os.path.exists(f):
            print(f"  skip {sid}: no {f}")
            continue
        x = pd.read_csv(f, usecols=lambda c: c in ("date", "std_depth_cm", "sm_raw", "sm_flag", "st"))
        x["date"] = pd.to_datetime(x["date"])
        x = x[(x.date >= D0) & (x.date <= D1)]
        if x.empty:
            continue
        deps = sorted(float(d) for d in x.std_depth_cm.dropna().unique())
        t0, t1 = x.date.min(), x.date.max()
        cal = pd.date_range(t0, t1)
        n = len(cal)
        pf = station_file(per_dir, net, sid)
        per = pd.read_csv(pf, usecols=["date", "std_depth_cm", "period_keep"]) if os.path.exists(pf) else None
        ff = station_file(fin_dir, net, sid)
        fr = pd.read_csv(ff, usecols=lambda c: c in ("date", "std_depth_cm", "sm_final", "qc_reason", "fill_method")) \
            if os.path.exists(ff) else None
        for t in (per, fr):
            if t is not None:
                t["date"] = pd.to_datetime(t["date"])
        out_deps = []
        for d in deps:
            xd = x[x.std_depth_cm == d].set_index("date").reindex(cal)
            raw = pd.to_numeric(xd.sm_raw, errors="coerce").values
            flag = pd.to_numeric(xd.sm_flag, errors="coerce").values
            st = pd.to_numeric(xd.get("st"), errors="coerce").values if "st" in xd else np.full(n, np.nan)
            cat = np.where(np.isfinite(raw), "9", "-").astype("<U1")
            for code in (1, 2, 3, 4):
                cat[flag == code] = str(code)
            if per is not None:
                pk = per[per.std_depth_cm == d].set_index("date").reindex(cal)["period_keep"].astype(str).str.lower()
                cat[(pk.values == "false") & (cat == "9")] = "6"
            filled = {}
            if fr is not None and (fr.std_depth_cm == d).any():
                z = fr[fr.std_depth_cm == d].set_index("date").reindex(cal)
                inside = z.index.isin(fr.loc[fr.std_depth_cm == d, "date"])
                reason = z.qc_reason.fillna("").astype(str).values
                fm = z.fill_method.fillna("").astype(str).values
                fv = pd.to_numeric(z.sm_final, errors="coerce").values
                for r, c in REASON_CAT.items():
                    cat[inside & (reason == r)] = c
                cat[inside & (fm == "observed")] = "0"
                isf = inside & np.isin(fm, ["neighbour", "DAR", "linear"]) & np.isfinite(fv)
                cat[isf] = "F"
                filled = {int(i): int(round(fv[i] * SCALE)) for i in np.where(isf)[0]}
            frz = runs(np.isfinite(st) & (st <= 0))
            h = homd.get((sid, d), {})
            c = cpld.get((sid, d), {})
            failed = [t for t in DEC_TESTS + INFO_TESTS if clean_txt(c.get(t + "_flag")) in ("1", "1.0")]
            na = [t for t in DEC_TESTS if c and clean_txt(c.get(t + "_flag")) == ""]
            bl = []
            if brk is not None:
                bs = brk[brk.station_id == sid]
                for r in bs.to_dict("records"):
                    if std_depth(float(r.get("depth_to_cm", r.get("depth_from_cm"))), deps) == d:
                        ds = clean_txt(r["date"]).replace("-", "")[:8]
                        bl.append({"date": f"{ds[:4]}-{ds[4:6]}-{ds[6:8]}", "tests": clean_txt(r.get("tests"))})
            out_deps.append({
                "cm": as_depth(d),
                "raw": [None if not np.isfinite(v) else int(round(v * SCALE)) for v in raw],
                "cat": "".join(cat),
                "fill": filled,
                "frz": frz,
                "st": bool(np.isfinite(st).any()),
                "trend": {"class": clean_txt(h.get("class")), "change": clean_txt(h.get("change_month"))} if h else None,
                "coupling": {"status": clean_txt(c.get("status")), "failed": failed, "na": na,
                             "reference": clean_txt(c.get("is_reference")).lower() == "true"} if c else None,
                "breaks": sorted({b["date"]: b for b in bl}.values(), key=lambda b: b["date"]),
            })
        ca, fi = candi.get(sid, {}), fini.get(sid, {})
        rec = {
            "id": sid, "net": net, "name": s.get("station", sid.split("__")[-1]),
            "lat": float(s["lat"]) if clean_txt(s.get("lat")) else None,
            "lon": float(s["lon"]) if clean_txt(s.get("lon")) else None,
            "elev": clean_txt(s.get("elevation")),
            "start": cal[0].strftime("%Y-%m-%d"), "n": n,
            "algo": {"status": clean_txt(ca.get("status")) or ("candidate" if ca else ""),
                     "reason": clean_txt(ca.get("reason")),
                     "from": clean_txt(ca.get("period_from")) or (clean_txt(ca.get("year_from")) and clean_txt(ca.get("year_from")) + "-01-01"),
                     "to": clean_txt(ca.get("period_to")) or (clean_txt(ca.get("year_to")) and clean_txt(ca.get("year_to")) + "-12-31"),
                     "depths": [as_depth(v) for v in depth_list(ca.get("depths"))]} if ca else None,
            "final": {"from": clean_txt(fi.get("period_from")), "to": clean_txt(fi.get("period_to")),
                      "depths": [as_depth(v) for v in depth_list(fi.get("depths"))],
                      "actions": clean_txt(fi.get("expert_actions"))} if fi else None,
            "depths": out_deps,
        }
        js = "__station(" + json.dumps(rec, separators=(",", ":")) + ");\n"
        with open(os.path.join(a.out, "st", safe_name(sid) + ".js"), "w") as fh:
            fh.write(js)
        nbytes += len(js)
        stations[sid] = {"id": sid, "net": net, "name": rec["name"], "lat": rec["lat"], "lon": rec["lon"],
                         "file": "st/" + safe_name(sid) + ".js",
                         "depths": [dd["cm"] for dd in out_deps],
                         "algo": rec["algo"]["status"] if rec["algo"] else "",
                         "kept": rec["final"] is not None}
        if (k + 1) % 50 == 0:
            print(f"  {k + 1} / {len(info)} stations")

    # ---- earlier decisions -> seed annotations ----
    seed = []
    dec = read_opt(os.path.join(P, "review", "decisions.csv"), dtype=str, keep_default_na=False)
    if dec is not None:
        for i, r in enumerate(dec.to_dict("records")):
            if r.get("station_id") not in stations or not clean_txt(r.get("action")):
                continue
            act = r["action"].strip().upper()
            seed.append({"id": f"seed-{i}", "station_id": r["station_id"],
                         "depth_cm": as_depth(r["depth_cm"]) if clean_txt(r.get("depth_cm")) else None,
                         "start": clean_txt(r.get("from")) or None, "end": clean_txt(r.get("to")) or None,
                         "action": act, "flag": "good_confirmed" if act == "ACCEPT" else "",
                         "confidence": "", "note": clean_txt(r.get("comment")),
                         "reviewer": clean_txt(r.get("reviewer")) or "earlier review",
                         "created_at": clean_txt(r.get("date_reviewed")), "updated_at": "", "source": "decisions.csv"})
    built = datetime.now().strftime("%Y-%m-%d %H:%M")
    with open(os.path.join(a.out, "stations.js"), "w") as fh:
        fh.write("window.STATIONS = " + json.dumps({"built": built, "product": os.path.abspath(P),
                                                   "stations": list(stations.values())}, separators=(",", ":")) + ";\n")
    with open(os.path.join(a.out, "seed.js"), "w") as fh:
        fh.write("window.SEED = " + json.dumps(seed, separators=(",", ":")) + ";\n")
    print(f"Done: {len(stations)} stations, {nbytes / 1e6:.1f} MB of station files, "
          f"{len(seed)} earlier decisions -> {os.path.abspath(a.out)}")


if __name__ == "__main__":
    main()
