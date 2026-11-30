"""Makes sure only one discovery loop runs at a time (worker.py started by the backend, or
discovery.py started by hand): two would scrape the same accounts and parse the same posts twice.

The lock is an OS file lock in data/, so it's released by itself if the process dies or is killed.
"""
import os
from contextlib import contextmanager

import config

LOCK_DIR = config.SEEN_FILE.parent


class AlreadyRunning(Exception):
    pass


@contextmanager
def single_instance(name="discovery"):
    LOCK_DIR.mkdir(parents=True, exist_ok=True)
    f = open(LOCK_DIR / f"{name}.lock", "a+")
    try:
        f.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        raise AlreadyRunning(f"another {name} loop is already running (lock: {LOCK_DIR / f'{name}.lock'})")
    try:
        yield
    finally:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
        f.close()  # closing also releases the flock
