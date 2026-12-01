"""Reads one screenshot (a post, story, poster...) and prints the event in it as JSON, in the
backend's field names, for the "Add from a screenshot" box on the Add event page.

    python src/parse_screenshot.py <image file> [--today YYYY-MM-DD] [--note "text"]

The server (src/screenshot-parse.ts) runs this once per upload. It uses the same parser as the
scraper (ingest.get_parser: the free vision-LLM chain, else the paid PaddleOCR + Kimi pipeline).

Prints one line of JSON on stdout:
    {"event": {"title": ..., "date": ..., "startTime": ..., "endTime": ..., "address": ...,
               "roomNumber": ..., "freeItems": [...], "description": ..., "rsvpUrl": ...}}
Fields the screenshot didn't give are null (or [] / ""). On failure: {"error": "..."} and exit 1.
"""
import argparse
import contextlib
import json
import logging
import sys

import ingest


def event_from(parsed):
    """The parser's answer -> the backend's fields, leaving gaps for the user to fill in."""
    address, room = ingest.place_and_room(parsed)
    title = parsed.get("title") if isinstance(parsed.get("title"), str) else ""
    description = parsed.get("description") if isinstance(parsed.get("description"), str) else ""
    if isinstance(parsed.get("conditions"), str) and parsed["conditions"].strip():
        description = (description + "\n\n" if description else "") + f"Conditions: {parsed['conditions'].strip()}"
    return {
        "title": title.strip()[:120] or None,
        "date": ingest.normalize_date(parsed.get("date")),
        "startTime": ingest.normalize_time(parsed.get("start_time")),
        "endTime": ingest.normalize_time(parsed.get("end_time")),
        "address": address[:300] or None,
        "roomNumber": room,
        "freeItems": ingest.free_items_of(parsed),
        "description": description.strip()[:5000],
        "rsvpUrl": ingest.normalize_url(parsed.get("rsvp_url")),
    }


def main(argv=None):
    args = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    args.add_argument("image")
    args.add_argument("--today", help="the uploader's date (YYYY-MM-DD), for 'tomorrow', 'Friday'...")
    args.add_argument("--note", default="", help="text typed alongside the screenshot")
    opts = args.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr, format="%(levelname)s %(name)s: %(message)s")

    try:
        with open(opts.image, "rb") as f:
            data = f.read()
        # The parsers print progress; keep stdout for the answer alone.
        with contextlib.redirect_stdout(sys.stderr):
            answer = ingest.get_parser().evaluate_screenshot(data, today=opts.today, note=opts.note)
        event = event_from(ingest.extract_json(answer))
    except Exception as e:  # anything: reported to the user as "couldn't read it"
        print(json.dumps({"error": f"{type(e).__name__}: {e}"}))
        return 1
    print(json.dumps({"event": event}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
