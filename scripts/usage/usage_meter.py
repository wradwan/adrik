#!/usr/bin/env python3
"""Adrik usage meter, part 1: what Anthropic bills, per day and model, from the Usage & Cost Admin API.

Runs on Wael's computer. The Admin API key (ANTHROPIC_ADMIN_KEY=sk-ant-admin01-...) stays in C:\\dev\\adrik\\.env: this
script reads it, sends it only to api.anthropic.com, and never prints it. Writes usage/anthropic_daily.csv (one row per
day and model: tokens and USD) and usage/anthropic_status.json, and prints a one-line summary.
  python3 scripts/usage/usage_meter.py [--days 31]
Without a key it writes the CSV header only and says so. ADRIK_ANTHROPIC_KEY_ID (optional) limits the token counts to
Adrik's own API key; costs are for the whole organization (the cost report cannot be split by key).
"""
import argparse, csv, json, os, sys, urllib.error, urllib.parse, urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone

API = os.environ.get("ADRIK_ANTHROPIC_API", "https://api.anthropic.com")
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))


def env_value(name):
    if os.environ.get(name):
        return os.environ[name]
    for p in [os.environ.get("ADRIK_ENV", ""), os.path.join(ROOT, ".env"), os.path.expanduser("~/mnt/adrik/.env"), os.path.expanduser("~/mnt/dev/adrik/.env")]:
        if p and os.path.isfile(p):
            for line in open(p, encoding="utf-8"):
                if line.startswith(name + "="):
                    return line.split("=", 1)[1].strip().strip('"')
    return None


def get(path, params, key):
    out, page = [], None
    while True:
        q = list(params) + ([("page", page)] if page else [])
        req = urllib.request.Request(f"{API}{path}?{urllib.parse.urlencode(q)}", headers={
            "x-api-key": key, "anthropic-version": "2023-06-01", "User-Agent": "AdrikUsageMeter/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                d = json.load(r)
        except urllib.error.HTTPError as e:
            raise SystemExit(f"Anthropic {path}: HTTP {e.code} {e.read().decode()[:200]}")
        out += d.get("data", [])
        if not d.get("has_more"):
            return out
        page = d.get("next_page")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=31)
    ap.add_argument("--outdir", default=os.path.join(ROOT, "usage"))
    a = ap.parse_args()
    os.makedirs(a.outdir, exist_ok=True)
    cols = ["date", "model", "uncached_input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "cost_usd"]
    csv_path, status_path = os.path.join(a.outdir, "anthropic_daily.csv"), os.path.join(a.outdir, "anthropic_status.json")
    now = datetime.now(timezone.utc)
    key = env_value("ANTHROPIC_ADMIN_KEY")
    if not key:
        with open(csv_path, "w", newline="") as f:
            csv.writer(f).writerow(cols)
        json.dump({"at": now.isoformat(timespec="seconds"), "state": "no_admin_key"}, open(status_path, "w"))
        print("no admin key: add ANTHROPIC_ADMIN_KEY=sk-ant-admin01-... to C:\\dev\\adrik\\.env (Anthropic Console → Settings → Admin keys)")
        return
    start = (now - timedelta(days=a.days)).strftime("%Y-%m-%dT00:00:00Z")
    usage_q = [("starting_at", start), ("bucket_width", "1d"), ("limit", "31"), ("group_by[]", "model")]
    key_id = env_value("ADRIK_ANTHROPIC_KEY_ID")
    if key_id:
        usage_q.append(("api_key_ids[]", key_id))
    rows = defaultdict(lambda: defaultdict(float))
    for b in get("/v1/organizations/usage_report/messages", usage_q, key):
        d = b["starting_at"][:10]
        for r in b.get("results", []):
            m = r.get("model") or "other"
            cc = r.get("cache_creation") or {}
            x = rows[(d, m)]
            x["uncached_input_tokens"] += r.get("uncached_input_tokens") or 0
            x["cache_write_tokens"] += (cc.get("ephemeral_5m_input_tokens") or 0) + (cc.get("ephemeral_1h_input_tokens") or 0)
            x["cache_read_tokens"] += r.get("cache_read_input_tokens") or 0
            x["output_tokens"] += r.get("output_tokens") or 0
    for b in get("/v1/organizations/cost_report", [("starting_at", start), ("bucket_width", "1d"), ("limit", "31"), ("group_by[]", "description")], key):
        d = b["starting_at"][:10]
        for r in b.get("results", []):
            if r.get("currency", "USD") != "USD":
                raise SystemExit(f"cost report in {r.get('currency')}, expected USD")
            rows[(d, r.get("model") or "other")]["cost_usd"] += float(r["amount"]) / 100   # amount is in cents
    with open(csv_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for (d, m) in sorted(rows):
            x = rows[(d, m)]
            w.writerow([d, m] + [int(x[c]) for c in cols[2:6]] + [f"{x['cost_usd']:.4f}"])
    last7 = sum(x["cost_usd"] for (d, m), x in rows.items() if d >= (now - timedelta(days=7)).strftime("%Y-%m-%d"))
    json.dump({"at": now.isoformat(timespec="seconds"), "state": "ok", "rows": len(rows), "key_filter": bool(key_id)}, open(status_path, "w"))
    print(f"{csv_path}: {len(rows)} day/model row(s); last 7 days ${last7:.2f}")


main()
