"""Event discovery loop.

Runs until stopped (Ctrl+C). Each pass: for each watched Instagram account, fetch its recent
posts, skip the ones already handled, run the new ones through the parser (OCR + LLMs) and push
the resulting events to the TypeScript backend. Passes repeat as often as the Graph API limits
allow (see pass_interval); a pass that fails is retried a few minutes later, and a cooldown is
waited out. Nothing short of Ctrl+C or missing API keys ends the loop.

Which posts count as "already handled":
  - posts that became events: the backend keeps that list itself (ingest.py asks for it)
  - posts judged not to be events: remembered in config.SEEN_FILE, so the paid parser calls
    aren't repeated for them every pass

    python src/discovery.py            # run forever (Ctrl+C to stop)
    python src/discovery.py --once     # one pass, then exit (handy for testing / cron)

Settings (WATCHLIST, DISCOVERY_MIN_INTERVAL, ...) are in config.py. Besides config.WATCHLIST it checks
the accounts build_watchlist.py saved in config.WATCHLIST_FILE.
Needs the TS backend running and a parser's API key set (see "Parser APIs" in src/readme.md).
The server normally runs this loop itself (worker.py); only one loop can run at a time.
"""
import argparse
import json
import logging
import sys
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait

import build_watchlist
import config
import watchlist
from ingest import (TransientError, check_edit_access, get_parser, is_recent, post_age_days,
                    process_post, shortcode_of, uploaded_shortcodes)
from instagram_scrapper import scrapper, throttle
from instagram_scrapper.scrapper import InstagramError, fetch_posts
from single_instance import AlreadyRunning, single_instance

log = logging.getLogger("discovery")


def load_seen():
    """Ids of posts already judged not to be events."""
    try:
        return set(json.loads(config.SEEN_FILE.read_text()))
    except (FileNotFoundError, json.JSONDecodeError):
        return set()


def save_seen(seen):
    config.SEEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    config.SEEN_FILE.write_text(json.dumps(sorted(seen)))


def collect_posts(accounts, seen):
    """Scrape the accounts ([(username, kind)] from watchlist.pick_accounts) and return
    [(account, post)] still worth parsing: recent, not judged before, and not already an event.
    Calls are spaced out by the shared Graph API limits (instagram_scrapper/throttle.py). If
    Instagram or those limits say stop, the accounts not reached yet wait for a later pass.
    Returns (jobs, accounts scraped). Raises TransientError if the backend can't be asked."""
    jobs, fetched = [], {}
    scraped = 0
    try:
        for done_count, (username, kind) in enumerate(accounts):
            # A candidate's first scrape is also its vetting: read more of its posts (same one call).
            limit = config.CANDIDATE_POSTS if kind == "candidate" else config.POSTS_PER_ACCOUNT
            try:
                result = fetch_posts(username, limit=limit)
            except InstagramError as e:
                if e.fatal:
                    log.error("stopped scraping after %d of %d accounts (HTTP %s, code %s): %s",
                              done_count, len(accounts), e.status, e.code, e.message.rstrip("."))
                    break
                log.warning("%s: can't be read (HTTP %s): %s", username, e.status, e.message)
                if kind != "seed":  # private, personal, renamed or gone: stop picking it
                    watchlist.update_account(username, status="unavailable", checked_at=_now_iso(),
                                             reason=f"can't be read: {e.message[:150]}")
                continue
            account = result["username"] or username.strip().lstrip("@").lower()  # one spelling, used for the backend
            jobs += [(account, p) for p in _worth_parsing(account, result["posts"], seen)]
            fetched[account.lower()] = result["posts"]
            scraped += 1
    finally:
        watchlist.remember_posts(fetched)  # build_watchlist.py reuses these instead of calling again
    # Newest first: the likeliest to be about events that haven't happened yet.
    return sorted(jobs, key=lambda job: post_age_days(job[1])), scraped


def _update_watchlist():
    """Judge the candidates just scraped, and turn active accounts' @mentions into candidates
    (build_watchlist.update_from_cache; no network calls)."""
    try:
        changes = build_watchlist.update_from_cache(retire=config.AUTO_RETIRE)
    except Exception:
        log.exception("couldn't update the watchlist")
        return
    found = sum(new == "candidate" and old != "candidate" for _, old, new, _ in changes)
    for username, old, new, reason in changes:
        if new != "candidate" and old != new:
            log.info("watchlist: %s %s -> %s (%s)", username, old or "new", new, reason)
    if found:
        log.info("watchlist: %d new candidate(s) from @mentions", found)


def _worth_parsing(account, posts, seen):
    fresh = [p for p in posts if p["id"] not in seen and is_recent(p)]
    if fresh:  # only ask the backend when there's something to filter
        done = uploaded_shortcodes(account)
        fresh = [p for p in fresh if shortcode_of(p["permalink"]) not in done]
    log.info("%s: %d post(s) fetched, %d new and recent", account, len(posts), len(fresh))
    return fresh


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())


def discover_once():
    """One pass: a random sample of the watchlist (watchlist.pick_accounts; reread every pass, so
    accounts build_watchlist.py adds are picked up). Returns {"accounts", "scraped", "created"}."""
    seen = load_seen()
    pool_size = len(watchlist.pool())
    accounts = watchlist.pick_accounts(config.DISCOVERY_ACCOUNTS_PER_PASS, config.DISCOVERY_CANDIDATES_PER_PASS)
    candidates = sum(kind == "candidate" for _, kind in accounts)
    log.info("discovery pass started: %d of %d accounts (%d candidate(s)): %s", len(accounts), pool_size,
             candidates, ", ".join(u for u, _ in accounts))
    started = time.time()
    result = {"accounts": len(accounts), "scraped": 0, "created": 0}
    try:
        check_edit_access()  # before any paid call: would the backend accept the events?
        jobs, result["scraped"] = collect_posts(accounts, seen)
        _update_watchlist()
    except InstagramError as e:
        log.error("Instagram refused every request (HTTP %s, code %s): %s. Skipping this pass; if it's the "
                  "token, set a new one in IG_ACCESS_TOKEN.", e.status, e.code, e.message.rstrip("."))
        return result
    except TransientError as e:  # backend down or editing off: nothing was spent
        log.warning("can't ingest right now: %s", e)
        return result
    log.info("scraped in %.0fs; parsing %d post(s), %d at a time", time.time() - started, len(jobs), config.PARSER_WORKERS)

    # After one temporary failure (OCR service busy, backend down) don't start more slow, paid
    # attempts; the posts not started yet wait for the next pass.
    stop = threading.Event()

    def work(job):
        if stop.is_set():
            return "deferred", {}
        outcome, info = process_post(job[1], job[0])
        if outcome == "retry":
            stop.set()
        return outcome, info

    counts = {"created": 0, "skipped": 0, "retry": 0, "deferred": 0}
    with ThreadPoolExecutor(max_workers=config.PARSER_WORKERS) as pool:
        futures = {pool.submit(work, job): job for job in jobs}
        pending = set(futures)
        try:
            while pending:
                # Short waits: on Windows, Ctrl+C can't interrupt a long one.
                done, pending = wait(pending, timeout=0.5, return_when=FIRST_COMPLETED)
                for future in done:
                    _report(future, futures[future], counts, seen)
        except KeyboardInterrupt:
            # Don't start anything new. Posts already being parsed are finished (their paid calls
            # are under way); unfinished ones aren't remembered, so the next run picks them up.
            stop.set()
            for future in futures:
                future.cancel()
            running = sum(not f.done() for f in futures)
            if running:
                log.warning("stopping: finishing %d post(s) already being parsed (Ctrl+C again to quit now)", running)
            raise

    log.info("discovery pass done in %.0fs: %d created, %d skipped, %d to retry, %d left for the next pass",
             time.time() - started, counts["created"], counts["skipped"], counts["retry"], counts["deferred"])
    result["created"] = counts["created"]
    return result


def _report(future, job, counts, seen):
    """Log one parsed post, and remember it if it can never become an event."""
    if future.cancelled():
        return
    account, post = job
    outcome, info = future.result()
    counts[outcome] += 1
    if outcome == "created":
        log.info("%s: created event %s from %s", account, info["event"].get("id"), post["permalink"])
    elif outcome == "skipped":
        # Can never become an event: remember it so it's never paid for again.
        seen.add(info["post_id"])
        save_seen(seen)
        log.info("%s: skipped %s: %s", account, post["permalink"], info["reason"])
    elif outcome == "retry":
        log.warning("%s: will retry %s: %s", account, post["permalink"], info["reason"])


def pass_interval(accounts):
    """Seconds from the start of one pass to the next: as often as our share of the daily Graph
    API calls allows (one call per account), but never more often than DISCOVERY_MIN_INTERVAL."""
    calls_per_day = config.GRAPH_MAX_CALLS_PER_DAY * config.DISCOVERY_SHARE_OF_DAILY_CALLS
    return max(config.DISCOVERY_MIN_INTERVAL, accounts * 86400 / max(calls_per_day, 1))


def _until(seconds):
    return f"{time.strftime('%H:%M', time.localtime(time.time() + seconds))} (in {seconds / 60:.0f} min)"


def run_forever(before_pass=None):
    """Pass after pass until Ctrl+C. A crash in one pass is logged and the loop carries on.
    before_pass: called (crashes logged, not raised) before each pass; worker.py builds the
    watchlist there."""
    while True:
        if before_pass:
            try:
                before_pass()
            except Exception:
                log.exception("the step before the discovery pass crashed")
        started = time.time()
        try:
            result = discover_once()
        except Exception:
            log.exception("the discovery pass crashed")
            result = None

        if result and result["scraped"]:
            wait = pass_interval(result["accounts"]) - (time.time() - started)
        else:  # nothing scraped: backend down, Graph API paused, or a crash
            wait = config.DISCOVERY_RETRY_SECONDS
            paused, why = throttle.wait_needed(scrapper.ACCESS_TOKEN)
            if paused > wait and why != "spacing between calls":
                wait = paused + 5
                log.info("Graph API paused (%s)", why)
        wait = max(10, wait)
        log.info("next pass at %s", _until(wait))
        time.sleep(wait)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true", help="run a single pass and exit")
    ap.add_argument("-v", "--verbose", action="store_true", help="also log why posts were skipped")
    args = ap.parse_args()

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    try:
        get_parser()  # fail fast if the API keys aren't set, rather than on the first post
    except RuntimeError as e:
        sys.exit(f"error: {e}")
    if not scrapper.ACCESS_TOKEN:
        sys.exit("error: set the IG_ACCESS_TOKEN environment variable")

    try:
        with single_instance():  # the backend's worker.py may already be running the loop
            discover_once() if args.once else run_forever()
    except AlreadyRunning as e:
        sys.exit(f"error: {e}")
    except KeyboardInterrupt:
        log.info("stopped")
