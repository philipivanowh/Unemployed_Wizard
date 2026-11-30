import { spawn, type ChildProcess } from "node:child_process";
import { config } from "./config.ts";
import { adminKey } from "./settings.ts";

// Runs the Python scraper (src/worker.py: the discovery loop plus build_watchlist.py once a day)
// as a child of the server, so nothing has to be started by hand on the server. It is pointed at
// this server (BACKEND_URL) with the admin key, so it can add events even when visitor editing is
// off. If it exits it is restarted, waiting longer after each quick crash. Its output is printed
// with a "[scraper]" prefix and the last lines are kept for GET /api/scraper.

const EXIT_CONFIG = 78; // worker.py: API keys missing; restarting won't help
const EXIT_BUSY = 75; // worker.py: a discovery loop is already running elsewhere
const MAX_LOG_LINES = 300;
const MIN_RESTART_MS = 30_000;
const MAX_RESTART_MS = 15 * 60_000;

type State = "disabled" | "starting" | "running" | "waiting" | "stopped";

const status = {
  mode: config.scraper,
  state: "disabled" as State,
  reason: "",
  pid: null as number | null,
  startedAt: null as string | null,
  restarts: 0,
  lastExit: null as { code: number | null; signal: string | null; at: string } | null,
  nextStartAt: null as string | null,
};
const lines: string[] = [];
let child: ChildProcess | null = null;
let restartDelay = MIN_RESTART_MS;
let restartTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;

function remember(text: string) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    console.log(`[scraper] ${line}`);
    lines.push(line);
  }
  if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
}

function scheduleStart(delayMs: number, port: number) {
  status.state = "waiting";
  status.nextStartAt = new Date(Date.now() + delayMs).toISOString();
  restartTimer = setTimeout(() => start(port), delayMs);
}

function start(port: number) {
  restartTimer = null;
  status.state = "starting";
  status.nextStartAt = null;
  const startedAt = Date.now();
  const proc = spawn(config.python, ["-u", config.scraperScript], {
    env: {
      ...process.env,
      BACKEND_URL: `http://127.0.0.1:${port}`,
      ADMIN_KEY: adminKey,
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child = proc;
  proc.stdout!.setEncoding("utf8").on("data", remember);
  proc.stderr!.setEncoding("utf8").on("data", remember);

  proc.on("spawn", () => {
    status.state = "running";
    status.reason = "";
    status.pid = proc.pid ?? null;
    status.startedAt = new Date(startedAt).toISOString();
  });
  proc.on("error", (err) => {
    // Usually: Python isn't installed or PYTHON points nowhere. "exit" may not follow.
    remember(`couldn't start ${config.python}: ${err.message} (set PYTHON to the interpreter's path)`);
  });
  proc.on("close", (code, signal) => {
    child = null;
    status.pid = null;
    status.lastExit = { code, signal, at: new Date().toISOString() };
    if (shuttingDown) return;
    if (code === EXIT_CONFIG) {
      status.state = "stopped";
      status.reason = "not configured: set the API keys shown in the log, then restart the server";
      remember(`stopped: ${status.reason}`);
      return;
    }
    status.restarts += 1;
    if (code === EXIT_BUSY) {
      status.reason = "another discovery loop is running (started by hand?); checking again later";
      scheduleStart(10 * 60_000, port);
      return;
    }
    // A worker that ran a while crashed for a new reason: restart soon. Quick crashes back off.
    restartDelay = Date.now() - startedAt > 10 * 60_000 ? MIN_RESTART_MS : Math.min(restartDelay * 2, MAX_RESTART_MS);
    status.reason = `exited (code ${code ?? signal}); restarting`;
    remember(`worker exited (code ${code ?? signal}); restarting in ${Math.round(restartDelay / 1000)} s`);
    scheduleStart(restartDelay, port);
  });
}

function stop() {
  shuttingDown = true;
  if (restartTimer) clearTimeout(restartTimer);
  child?.kill();
}

/** Starts the scraper if SCRAPER (and IG_ACCESS_TOKEN, for "auto") say so. Call once the server listens. */
export function startScraperWorker(port: number): void {
  if (config.scraper === "off" || (config.scraper !== "on" && !process.env.IG_ACCESS_TOKEN?.trim())) {
    status.reason = config.scraper === "off" ? "SCRAPER=off" : "IG_ACCESS_TOKEN isn't set";
    console.log(`Scraper: not started (${status.reason}).`);
    return;
  }
  console.log(`Scraper: starting ${config.python} ${config.scraperScript}`);
  process.once("exit", stop);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      stop();
      process.exit(0);
    });
  }
  start(port);
}

/** What GET /api/scraper shows admins. */
export function scraperStatus() {
  return { ...status, log: lines.slice(-150) };
}
