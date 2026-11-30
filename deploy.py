#!/usr/bin/env python3
"""Deploy the D&D character sheet to Vercel via the Direct API token.

Usage:
  python3 deploy.py --project dnd-character-sheet-staging --target preview
  python3 deploy.py --project dnd-character-sheet --target production

Uses the custom.vercel-direct credential (bearer) through the same
surrogate mechanism as bin/vercel.py. Kept in the project dir (not /tmp)
because /tmp is cleared between sessions.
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

EXCLUDE_DIRS = {"node_modules", ".git", "tests", "__pycache__"}
EXCLUDE_FILES = {"deploy.py"}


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
        dirnames[:] = [d for d in dirnames if d not in EXCLUDE_DIRS]
        for fn in filenames:
            if fn in EXCLUDE_FILES:
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, ROOT).replace(os.sep, "/")
            with open(full, "rb") as f:
                data = f.read()
            out.append((rel, data, hashlib.sha1(data).hexdigest()))
    return sorted(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--target", required=True, choices=["production", "staging"])
    args = ap.parse_args()

    files = collect_files()
    print(f"files: {len(files)}  total bytes: {sum(len(d) for _, d, _ in files)}")
    # The API requires files to exist before the deployment is created:
    # upload each one, then create the deployment referencing the shas.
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
        "target": args.target,
        "projectSettings": {"framework": None},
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
    # Poll until ready.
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
