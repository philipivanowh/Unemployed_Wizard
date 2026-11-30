"""Runs the whole Python side unattended: the discovery loop forever, and build_watchlist.py
whenever it's due (every config.MIN_HOURS_BETWEEN_RUNS hours), between discovery passes.

The backend (src/scraper-worker.ts) starts this by itself when IG_ACCESS_TOKEN is set, restarts
it if it crashes, and points it at itself (BACKEND_URL, ADMIN_KEY), so on the server nothing has
to be started by hand. It can also be run directly:

    python src/worker.py

Exit codes (the backend uses them to decide whether restarting would help):
    78  not configured (API keys or IG_ACCESS_TOKEN missing): restarting won't help
    75  another discovery loop is already running (e.g. discovery.py started by hand)
"""
import logging
import sys

import build_watchlist
import config
import discovery
import watchlist
from ingest import get_parser, parser_kind
from instagram_scrapper import scrapper
from single_instance import AlreadyRunning, single_instance

EXIT_CONFIG, EXIT_BUSY = 78, 75

log = logging.getLogger("worker")


def build_watchlist_if_due():
    """build_watchlist.py once its interval has passed. Shares the Graph API limits with the loop,
    and runs in this process between passes, so the two never compete for calls."""
    if not config.AUTO_BUILD_WATCHLIST:
        return
    hours = build_watchlist.days_since(watchlist.last_run_at()) * 24
    if hours < config.MIN_HOURS_BETWEEN_RUNS:
        return
    log.info("building the watchlist (last built %s)", "never" if hours == float("inf") else f"{hours:.0f} h ago")
    build_watchlist.main(["--retire"] if config.AUTO_RETIRE else [])


def main():
    if hasattr(sys.stdout, "reconfigure"):  # captions and account names contain emoji
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
        sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    try:
        get_parser()  # fail now, not on the first post
    except RuntimeError as e:
        log.error("%s", e)
        return EXIT_CONFIG
    if not scrapper.ACCESS_TOKEN:
        log.error("set the IG_ACCESS_TOKEN environment variable")
        return EXIT_CONFIG
    log.info("worker started: %s parser, backend %s", parser_kind(), config.BACKEND_URL)

    try:
        with single_instance():
            discovery.run_forever(before_pass=build_watchlist_if_due)
    except AlreadyRunning as e:
        log.warning("%s; not starting a second one", e)
        return EXIT_BUSY
    except KeyboardInterrupt:
        log.info("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
