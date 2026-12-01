// POST /api/events/parse-screenshot: reads the event out of an uploaded screenshot (a post, story,
// poster...) so the Add event form can be filled in from it. The reading is done by
// src/parse_screenshot.py with the scraper's parser (free vision models, else the paid pipeline),
// run once per upload. Nothing is saved here; the image is deleted when it has been read.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, RequestHandler } from "express";
import multer from "multer";
import { currentUser, localToday } from "./auth.ts";
import { config } from "./config.ts";
import { HttpError } from "./errors.ts";

export interface ParsedScreenshot {
  title: string | null;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
  address: string | null;
  roomNumber: string | null;
  freeItems: string[];
  description: string;
  rsvpUrl: string | null;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const upload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (_req, _file, cb) => cb(null, `screenshot-${randomUUID()}`),
  }),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (IMAGE_TYPES.has(file.mimetype)) cb(null, true);
    else cb(new HttpError(400, "Use a JPEG, PNG, WebP or GIF screenshot."));
  },
}).single("screenshot");

// --- limits: the parser shares its free API quota with the scraper --------------------------

const MAX_RUNNING = 2;
const MAX_WAITING = 6;
let running = 0;
const waiting: (() => void)[] = [];

async function slot(): Promise<() => void> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new HttpError(503, "Lots of screenshots are being read right now. Try again in a minute.");
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  return () => {
    running--;
    waiting.shift()?.();
  };
}

const HOUR_MS = 60 * 60_000;
const recent = new Map<string, number[]>();

function checkRate(req: Request): void {
  const who = currentUser(req)?.id ?? "admin-key";
  const now = Date.now();
  const times = (recent.get(who) ?? []).filter((t) => now - t < HOUR_MS);
  if (times.length >= config.screenshotsPerHour) {
    throw new HttpError(429, "You've read a lot of screenshots this hour. Fill in the form by hand, or try again later.");
  }
  times.push(now);
  recent.set(who, times);
}

// --- running the parser -----------------------------------------------------------------------

function runParser(file: string, today: string): Promise<ParsedScreenshot> {
  return new Promise((resolve, reject) => {
    const proc = spawn(config.python, ["-u", config.screenshotScript, file, "--today", today], {
      cwd: path.dirname(config.screenshotScript),
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
    const timer = setTimeout(() => proc.kill(), config.screenshotTimeoutMs);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`couldn't start ${config.python}: ${err.message}`));
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").pop() ?? "";
      let answer: { event?: ParsedScreenshot; error?: string } = {};
      try {
        answer = JSON.parse(line) as typeof answer;
      } catch {
        // below
      }
      if (answer.event) return resolve(answer.event);
      if (signal) return reject(new Error("timed out"));
      reject(new Error(answer.error ?? `exit code ${code}: ${stderr.trim().split("\n").pop() ?? ""}`));
    });
  });
}

const parse: RequestHandler = async (req, res) => {
  const file = req.file;
  if (!file) throw new HttpError(400, "Choose a screenshot to read.", [{ path: "screenshot", message: "Required" }]);
  try {
    checkRate(req);
    const today = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.today ?? "")) ? String(req.body.today) : localToday();
    const release = await slot();
    let event: ParsedScreenshot;
    try {
      event = await runParser(file.path, today);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`Screenshot parse failed: ${message}`);
      if (/No parser is configured/i.test(message)) {
        throw new HttpError(503, "Reading screenshots isn't set up on this server yet (no parser API key). Fill in the form by hand.");
      }
      if (message === "timed out") throw new HttpError(504, "Reading the screenshot took too long. Try again, or fill in the form by hand.");
      throw new HttpError(502, "Couldn't read the screenshot right now. Try again, or fill in the form by hand.");
    } finally {
      release();
    }
    res.json({ event });
  } finally {
    fs.promises.unlink(file.path).catch(() => {});
  }
};

export const parseScreenshotRoute: RequestHandler[] = [upload, parse];
