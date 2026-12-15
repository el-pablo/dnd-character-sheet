#!/usr/bin/env python3
"""Deploy the React rebuild to a SEPARATE Vercel project (preview only).

Usage:
  python3 deploy-react-preview.py --project legion-ledger-react

Deploys the React client source (Vercel runs `npm run build`) plus the
unchanged backend (api/ + lib/ + package.json) to a new preview
deployment. NEVER targets legion-ledger or legion-ledger-staging.

Mechanism: same as deploy.py (Vercel Direct API via the
custom.vercel-direct credential surrogate): upload each file to
/v2/files with its sha1 digest, then POST /v13/deployments with the
file list, poll to READY.

Env vars (DATABASE_URL, BLOB_STORE_ID, DB_STORE=postgres) must be set
on the project BEFORE the first deploy, copied from
legion-ledger-staging via the Vercel API (GET /v9/projects/<id>/env).
This script does NOT set them — set them first, then run this.
"""
import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

BASE = "https://api.vercel.com"
TEAM = "team_th4nSJWOOfvgHXXfIMwGKeiR"
ROOT = os.path.dirname(os.path.abspath(__file__))

# Only these trees go to the preview: the client source (Vercel runs
# `npm run build` itself, so src/ + index.html + vite.config.js must
# be uploaded — an earlier attempt uploaded dist/ only and the Vercel
# build failed with "Cannot resolve entry module index.html") plus
# the unchanged backend (api/ + lib/ + package.json).
INCLUDE_DIRS = {"dist", "api", "lib", "src"}
INCLUDE_FILES = {"package.json", "vercel.json", "index.html", "vite.config.js"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def authed_request(url, data=None, method=None, headers=None):
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    add_surrogate_to_request(req, "custom.vercel-direct",
                             allowed_hosts=["api.vercel.com"])
    return req


def call_json(url, data=None, method=None, headers=None, exit_on_error=True):
    req = authed_request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:2000]
        if exit_on_error:
            print(json.dumps({"error": e.code, "detail": detail}))
            sys.exit(1)
        return {"error": e.code, "detail": detail}


def collect_files():
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        rel_dir = os.path.relpath(dirpath, ROOT)
        if rel_dir == ".":
            # At the root: only descend into the included trees.
            dirnames[:] = [d for d in dirnames if d in INCLUDE_DIRS]
        for fn in filenames:
            rel = os.path.relpath(os.path.join(dirpath, fn), ROOT).replace(os.sep, "/")
            top = rel.split("/")[0]
            if top in INCLUDE_DIRS or rel in INCLUDE_FILES:
                full = os.path.join(dirpath, fn)
                with open(full, "rb") as f:
                    data = f.read()
                out.append((rel, data, hashlib.sha1(data).hexdigest()))
    return sorted(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", default="legion-ledger-react")
    args = ap.parse_args()

    files = collect_files()
    print(f"files: {len(files)}  total bytes: {sum(len(d) for _, d, _ in files)}")
    for rel, data, sha in files:
        res = call_json(
            f"{BASE}/v2/files",
            data=data,
            method="POST",
            headers={"Content-Type": "application/octet-stream",
                     "x-vercel-digest": sha,
                     "x-vercel-size": str(len(data))},
            exit_on_error=False,
        )
        print("uploaded:", rel, res if res.get("error") else "ok")
    body = {
        "name": args.project,
        # No "target": the API only accepts 'production', 'staging' or
        # a custom environment id — omitting it creates a preview
        # deployment ("preview" as a value 400s).
        "projectSettings": {"framework": "vite"},
        "files": [{"file": rel, "sha": sha, "size": len(data)}
                  for rel, data, sha in files],
    }
    dep = call_json(
        f"{BASE}/v13/deployments?teamId={TEAM}",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    dep_id = dep.get("id")
    print("deployment:", dep_id, "state:", dep.get("readyState"))
    for _ in range(40):
        time.sleep(5)
        cur = call_json(f"{BASE}/v13/deployments/{dep_id}?teamId={TEAM}")
        state = cur.get("readyState")
        print("state:", state)
        if state in ("READY", "ERROR", "CANCELED"):
            print(json.dumps({"id": dep_id, "readyState": state,
                              "url": cur.get("url"),
                              "alias": cur.get("alias")}, indent=2))
            sys.exit(0 if state == "READY" else 1)
    print("timed out waiting for deployment", dep_id)
    sys.exit(1)


if __name__ == "__main__":
    main()
