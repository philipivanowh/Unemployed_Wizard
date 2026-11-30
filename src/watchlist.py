"""The saved watchlist: accounts build_watchlist.py found, and what it learned about them.

config.WATCHLIST_FILE (data/watchlist.json) looks like:

    {"accounts": {"someclub": {
        "status": "active",          # active | candidate | rejected | unavailable | retired
        "reason": "4 food posts in its last 30",
        "sources": ["@otherclub", "directory"],   # where it was found
        "name": "Some Club", "followers": 812,
        "posts_checked": 30, "food_posts": 4, "last_post_at": "2026-11-20T18:00:00+00:00",
        "checked_at": "...", "added_at": "..."}}}

The discovery loop scrapes a random sample of "active" and "candidate" accounts on each pass
(pick_accounts). The others are remembered so they aren't looked at again before config.RECHECK_DAYS.
"""
import json
import os
import random
import time
from datetime import datetime, timezone

import config


def normalize(username):
    return (username or "").strip().lstrip("@").lower()


def _read(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    # Replace in one step, so another script never reads a half-written file. On Windows this
    # fails while the other script has the file open (only for an instant), so try a few times.
    for attempt in range(5):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.5)


def load():
    """{username: entry}. An unreadable file counts as empty."""
    return _read(config.WATCHLIST_FILE).get("accounts", {})


def last_run_at():
    """When build_watchlist.py last ran (ISO time), or None."""
    return _read(config.WATCHLIST_FILE).get("last_run_at")


def save(accounts, last_run=None):
    data = {"accounts": dict(sorted(accounts.items()))}
    data["last_run_at"] = last_run or last_run_at()
    _write(config.WATCHLIST_FILE, data)


# --- posts the discovery loop already fetched ---------------------------------
# build_watchlist.py reads these for watched accounts' @mentions and food-post rates instead of
# fetching the same accounts from the Graph API again.

RECENT_POSTS_KEPT = 50


def remember_posts(fetched):
    """fetched: {username: [post, ...]}, merged into config.RECENT_POSTS_FILE (newest kept)."""
    if not fetched:
        return
    cache = _read(config.RECENT_POSTS_FILE)
    now = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
    for username, posts in fetched.items():
        old = {p["id"]: p for p in cache.get(username, {}).get("posts", [])}
        for p in posts:
            old[p["id"]] = {"id": p["id"], "caption": p.get("caption"), "timestamp": p.get("timestamp")}
        newest = sorted(old.values(), key=lambda p: p.get("timestamp") or "", reverse=True)[:RECENT_POSTS_KEPT]
        cache[username] = {"fetched_at": now, "posts": newest}
    _write(config.RECENT_POSTS_FILE, cache)


def recent_posts():
    """{username: {"fetched_at", "posts": [{id, caption, timestamp}]}}"""
    return _read(config.RECENT_POSTS_FILE)


# --- which accounts a discovery pass scrapes ----------------------------------

# How much likelier an account is to be picked, by what's known about it.
PICK_WEIGHT = {"seed": 3, "food": 3, "active": 2, "candidate": 1}
# Time since an account was last scraped multiplies its weight, up to this many hours, so every
# account's turn comes round, and the ones waiting longest go first.
STALE_CAP_HOURS = 7 * 24


def pool():
    """{username: kind} of every account the discovery loop may scrape: config.WATCHLIST ("seed"),
    active accounts ("food" if they've posted food, else "active") and candidates."""
    out = {normalize(u): "seed" for u in config.WATCHLIST}
    for u, a in load().items():
        if u in out:
            continue
        if a.get("status") == "active":
            out[u] = "food" if (a.get("food_posts") or 0) > 0 else "active"
        elif a.get("status") == "candidate":
            out[u] = "candidate"
    return out


def _hours_since(stamp):
    try:
        when = datetime.fromisoformat(stamp)
    except (TypeError, ValueError):
        return STALE_CAP_HOURS  # never scraped
    return (datetime.now(timezone.utc) - when).total_seconds() / 3600


def pick_accounts(count, max_candidates):
    """A random sample of `count` accounts from the pool, at most `max_candidates` of them
    candidates. Weighted (PICK_WEIGHT x hours since last scraped), drawn without repeats.
    Returns [(username, kind)]."""
    fetched = recent_posts()
    keyed = []
    for username, kind in pool().items():
        hours = min(STALE_CAP_HOURS, _hours_since(fetched.get(username, {}).get("fetched_at")))
        weight = PICK_WEIGHT[kind] * max(hours, 0.25)
        # Efraimidis-Spirakis: the top `count` keys are a weighted sample without replacement.
        keyed.append((random.random() ** (1 / weight), username, kind))
    keyed.sort(reverse=True)
    picked, candidates = [], 0
    for _, username, kind in keyed:
        if kind == "candidate":
            if candidates >= max_candidates:
                continue
            candidates += 1
        picked.append((username, kind))
        if len(picked) >= count:
            break
    return picked


def update_account(username, **fields):
    """Change one saved account (e.g. status="unavailable"), keeping everything else."""
    accounts = load()
    accounts[normalize(username)] = {**accounts.get(normalize(username), {}), **fields}
    save(accounts)
