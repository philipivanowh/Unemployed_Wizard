"""A post parser built on free vision-LLM APIs: ONE call per post reads the image, decides whether
the post offers something free, and extracts the event, replacing the paid three-step pipeline
(PaddleOCR -> Jev -> Kimi) in post_parser.py.

Providers are tried in order; one that is rate limited or down is skipped for a while and the next
one is used, so a free tier running out doesn't stop the loop. Which providers exist depends on
the API keys set (see PROVIDERS below and src/readme.md):

    OLLAMA_MODEL         a model you host yourself with Ollama (e.g. qwen3-vl:4b): no key, no limits.
                         OLLAMA_URL says where it runs (default http://localhost:11434). Tried first.
    GEMINI_API_KEY       Google AI Studio, free tier (default model: Flash-Lite, the largest free quota)
    MISTRAL_API_KEY      Mistral "Experiment" plan, free (mistral-small-latest reads images)
    OPENROUTER_API_KEY   OpenRouter's free models (":free" models / the openrouter/free router)
    OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_API_KEY + OPENAI_COMPAT_MODEL
                         any other OpenAI-compatible API with a vision model (Groq, GitHub Models, ...)

Each provider's model can be changed with <NAME>_MODEL (e.g. GEMINI_MODEL=gemini-flash-latest).
PARSER_PROVIDERS (e.g. "mistral,gemini") picks and orders them; the default is the order above.

evaluate_post() takes the same post_info dict as post_parser.PostParser and returns the same JSON
string, so ingest.py treats both alike.
"""
import base64
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone

import requests

log = logging.getLogger("free_parser")

SYSTEM_PROMPT = """You read Instagram posts from student clubs and organizations around McGill
University in Montreal, and find posts that offer something FREE or discounted (free food above all,
also free merch, giveaways, raffles, discounts). You get the post's caption, the date it was posted,
and its image(s). Read the text printed on the images carefully: event posters often only show the
date, time and place in the image.

Answer with ONE JSON object and nothing else, in this schema:
{
  "is_deal": true | false,
  "title": "string|null",
  "description": "string|null",
  "date": "YYYY-MM-DD|null",
  "start_time": "HH:MM|null",
  "end_time": "HH:MM|null",
  "offer_type": "free_item|discount|raffle|other|null",
  "offer_category": "food|service|clothing|merch|event|other|null",
  "location": "string|null",
  "address_line_1": "string|null",
  "address_line_2": "string|null",
  "conditions": "string|null",
  "free_items": ["string"],
  "rsvp_url": "string|null"
}

Rules:
- is_deal is true only if the post offers something at no cost, a discount, or a raffle/giveaway.
  A plain event announcement with nothing free is false. If false, every other field is null.
- title: a short name for the event that says what is free, e.g. "Free pizza at the CS study night".
- description: one or two sentences.
- date: the date of the event, not of the post. If the post only says a weekday or "tomorrow",
  work it out from the posting date. If the event is a recurring one, use the next occurrence.
- Times are 24-hour HH:MM ("18:30"). Leave a field null if it can't be worked out.
- location: the place as written (building, room, venue). address_line_1: a street address if one
  is given or the building is well known (e.g. "3480 McTavish St"). address_line_2: the room.
- conditions: who can get it and any limits (e.g. "McGill student ID", "first 50 people").
- free_items: what is free, as short items ("pizza", "coffee", "tote bags"). [] if unclear.
- rsvp_url: a link to RSVP, register or get tickets, if one is written out in full or nearly
  (e.g. "forms.gle/abc123", "https://lu.ma/xyz"). null for "link in bio" or anything you can't read.
- if any information is inferable or guessable, you may make an educated guess.
"""

# For a screenshot someone uploads to add an event themselves: they already decided it belongs on
# the map, so extract it whatever it offers.
SCREENSHOT_PROMPT = SYSTEM_PROMPT + """
This time the image is a screenshot (of a post, story, poster, email or message) that a user uploaded
to add the event to the map themselves. Always extract the event: set is_deal to true and fill every
field you can, even if nothing is clearly free. "today" is the date the screenshot was uploaded; use
it to work out weekdays and relative dates. The caption is usually empty: read everything from the image.
"""

NOT_A_DEAL = json.dumps({"is_deal": False, **{k: None for k in (
    "title", "description", "date", "start_time", "end_time", "offer_type", "offer_category",
    "location", "address_line_1", "address_line_2", "conditions")}})

MAX_IMAGE_BYTES = 7 * 1024 * 1024


class ProviderError(Exception):
    """A provider failed. `retry_after` (seconds) is set when it should be left alone for a while
    (rate limit, quota, outage); None means the request itself failed and others may work."""

    def __init__(self, message, retry_after=None):
        super().__init__(message)
        self.retry_after = retry_after


# --- providers -------------------------------------------------------------------------------


def _retry_after(response, default):
    try:
        return max(1.0, float(response.headers.get("Retry-After", "")))
    except ValueError:
        return default


def _check(response, name):
    """Raise a ProviderError for a failed HTTP answer, with a cooldown when it's the provider's
    capacity (not our request) that failed."""
    if response.status_code == 200:
        return
    text = response.text[:300].replace("\n", " ")
    if response.status_code == 429:
        # A daily quota won't come back in a minute; a per-minute one will.
        per_day = re.search(r"per ?day|daily|PerDay", response.text, re.I)
        raise ProviderError(f"{name}: rate limited ({text})", _retry_after(response, 3600 if per_day else 90))
    if response.status_code in (401, 403):
        raise ProviderError(f"{name}: key refused (HTTP {response.status_code}): {text}", 6 * 3600)
    if response.status_code >= 500:
        raise ProviderError(f"{name}: server error {response.status_code}: {text}", 300)
    raise ProviderError(f"{name}: HTTP {response.status_code}: {text}")


class Gemini:
    """Google's Gemini API (native REST, which takes inline images and can force JSON output)."""

    name = "gemini"
    URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

    def __init__(self, session):
        self.session = session
        self.key = os.environ["GEMINI_API_KEY"]
        self.model = os.getenv("GEMINI_MODEL", "gemini-flash-lite-latest")

    def ask(self, text, images, timeout, system=SYSTEM_PROMPT):
        parts = [{"text": text}] + [{"inline_data": {"mime_type": mime, "data": b64}} for mime, b64 in images]
        body = {
            "system_instruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0},
        }
        r = self.session.post(self.URL.format(model=self.model), json=body, timeout=timeout,
                              headers={"x-goog-api-key": self.key})
        _check(r, self.name)
        try:
            candidate = r.json()["candidates"][0]
            return "".join(p.get("text", "") for p in candidate["content"]["parts"])
        except (KeyError, IndexError, ValueError):
            # Blocked by a safety filter or empty: this post, not the provider.
            raise ProviderError(f"gemini: no answer ({r.text[:200]})")


class OpenAICompatible:
    """Any /chat/completions API that takes images as data: URLs."""

    def __init__(self, session, name, base_url, key, model):
        self.session, self.name = session, name
        self.url = base_url.rstrip("/") + "/chat/completions"
        self.key, self.model = key, model

    def ask(self, text, images, timeout, system=SYSTEM_PROMPT):
        content = [{"type": "text", "text": text}] + [
            {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}} for mime, b64 in images]
        body = {
            "model": self.model,
            "temperature": 0,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}],
        }
        r = self.session.post(self.url, json=body, timeout=timeout,
                              headers={"Authorization": f"Bearer {self.key}"})
        _check(r, self.name)
        try:
            return r.json()["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, ValueError):
            raise ProviderError(f"{self.name}: no answer ({r.text[:200]})")


class Ollama:
    """A model hosted with Ollama (ollama.com), on this machine or another one: open weights, no
    key, no quota. On a CPU a post takes a minute or two, which is fine for a few posts a day."""

    name = "ollama"

    def __init__(self, session):
        self.session = session
        self.url = os.getenv("OLLAMA_URL", "http://localhost:11434").rstrip("/")
        self.model = os.environ["OLLAMA_MODEL"]
        # CPUs are slow and Ollama queues parallel requests, so allow much longer than a cloud API.
        self.timeout = float(os.getenv("OLLAMA_TIMEOUT", "900"))
        _prepare_ollama(self)

    def ask(self, text, images, timeout, system=SYSTEM_PROMPT):
        user = {"role": "user", "content": text}
        if images:
            user["images"] = [b64 for _, b64 in images]
        body = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}, user],
            "format": "json",
            "stream": False,
            "keep_alive": os.getenv("OLLAMA_KEEP_ALIVE", "30m"),  # stay loaded between posts of a pass
            "options": {"temperature": 0, "num_ctx": int(os.getenv("OLLAMA_NUM_CTX", "8192"))},
        }
        r = self.session.post(f"{self.url}/api/chat", json=body, timeout=max(timeout, self.timeout))
        if r.status_code == 404:
            raise ProviderError(f"ollama: model {self.model} isn't downloaded (ollama pull {self.model})", 600)
        _check(r, self.name)
        try:
            return r.json()["message"]["content"] or ""
        except (KeyError, ValueError):
            raise ProviderError(f"ollama: no answer ({r.text[:200]})")


_ollama_prepared = set()
_ollama_lock = threading.Lock()


def _prepare_ollama(provider):
    """Download the model on first use, so a fresh server needs nothing done by hand. Once per
    process (every parser thread makes a provider); if Ollama is down, the other providers are used."""
    with _ollama_lock:
        key = (provider.url, provider.model)
        if key in _ollama_prepared:
            return
        _ollama_prepared.add(key)
        try:
            tags = provider.session.get(f"{provider.url}/api/tags", timeout=10).json().get("models", [])
            names = {m.get("name") for m in tags} | {m.get("model") for m in tags}
            if provider.model in names or f"{provider.model}:latest" in names:
                return
            log.info("downloading %s into Ollama (once; this can take several minutes)", provider.model)
            r = provider.session.post(f"{provider.url}/api/pull", json={"model": provider.model, "stream": False},
                                      timeout=3600)
            log.info("ollama pull %s: %s", provider.model, r.text[:200])
        except (requests.RequestException, ValueError) as e:
            log.warning("Ollama at %s isn't reachable (%s); other providers will be used meanwhile", provider.url, e)


def _openai_compat(name, base_url, key_var, default_model=None):
    def make(session):
        model = os.getenv(f"{name.upper()}_MODEL", default_model or "")
        if not model:
            raise KeyError(f"{name.upper()}_MODEL")
        return OpenAICompatible(session, name, base_url or os.environ["OPENAI_COMPAT_BASE_URL"],
                                os.environ[key_var], model)
    return make


# name -> (environment variables it needs, factory)
PROVIDERS = {
    "ollama": (("OLLAMA_MODEL",), Ollama),
    "gemini": (("GEMINI_API_KEY",), Gemini),
    "mistral": (("MISTRAL_API_KEY",), _openai_compat("mistral", "https://api.mistral.ai/v1",
                                                      "MISTRAL_API_KEY", "mistral-small-latest")),
    "openrouter": (("OPENROUTER_API_KEY",), _openai_compat("openrouter", "https://openrouter.ai/api/v1",
                                                            "OPENROUTER_API_KEY", "openrouter/free")),
    "openai_compat": (("OPENAI_COMPAT_BASE_URL", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL"),
                      _openai_compat("openai_compat", None, "OPENAI_COMPAT_API_KEY")),
}


def configured_providers():
    """Names of the providers whose keys are set, in the order they're tried."""
    order = [p.strip().lower() for p in os.getenv("PARSER_PROVIDERS", ",".join(PROVIDERS)).split(",") if p.strip()]
    return [p for p in order if p in PROVIDERS and all(os.getenv(v) for v in PROVIDERS[p][0])]


# Cooldowns are shared by every parser in the process (discovery.py runs one per thread).
_cooldowns = {}
_cooldowns_lock = threading.Lock()


def _cooling(name):
    with _cooldowns_lock:
        return _cooldowns.get(name, 0) - time.time()


def _cool_down(name, seconds):
    with _cooldowns_lock:
        _cooldowns[name] = max(_cooldowns.get(name, 0), time.time() + seconds)


# --- local OCR (optional) --------------------------------------------------------------------
# LOCAL_OCR=1 reads the text on each image on this machine with RapidOCR (Baidu's open PP-OCR
# models on ONNX Runtime; `pip install rapidocr onnxruntime`) and adds it to the prompt. With
# PARSER_SEND_IMAGES=0 the images themselves aren't sent, so a small text-only model (e.g.
# OLLAMA_MODEL=qwen3:4b) can do the rest, which is much faster on a CPU than a vision model.

LOCAL_OCR = os.getenv("LOCAL_OCR", "0").strip().lower() in ("1", "true", "yes", "on")
SEND_IMAGES = os.getenv("PARSER_SEND_IMAGES", "1").strip().lower() not in ("0", "false", "no", "off")
_ocr_engine = None
_ocr_lock = threading.Lock()  # one engine for every thread; it isn't documented as thread-safe


def _ocr(b64):
    """The image's text, or "" if local OCR fails (the model still sees the caption, and the image
    unless PARSER_SEND_IMAGES=0), so a broken OCR install doesn't make every post retry forever."""
    try:
        return _run_ocr(b64)
    except Exception as e:
        log.warning("local OCR failed: %s: %s", type(e).__name__, e)
        return ""


def _run_ocr(b64):
    global _ocr_engine
    import cv2
    import numpy as np

    image = cv2.imdecode(np.frombuffer(base64.b64decode(b64), dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return ""
    with _ocr_lock:
        if _ocr_engine is None:
            try:
                from rapidocr import RapidOCR  # rapidocr 2+
            except ImportError:
                from rapidocr_onnxruntime import RapidOCR  # the older package
            _ocr_engine = RapidOCR()
        result = _ocr_engine(image)
    if hasattr(result, "txts"):  # rapidocr 2+: an output object
        return " ".join(result.txts or ())
    lines = result[0] if isinstance(result, tuple) else result  # older: ([box, text, score], ...), elapsed
    return " ".join(line[1] for line in lines or ())


# --- the parser ------------------------------------------------------------------------------


def _mime_of(data):
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


class FreeParser:
    def __init__(self, max_images=3, timeout=90):
        self.session = requests.Session()
        self.max_images, self.timeout = max_images, timeout
        names = configured_providers()
        if not names:
            raise RuntimeError("no free parser provider configured")
        self.providers = [PROVIDERS[n][1](self.session) for n in names]

    def _images(self, post_info):
        """[(mime, base64)] for the post's photos (videos give their cover picture)."""
        urls = post_info.get("image_urls") or [post_info.get("thumbnail_url")]
        images = []
        for url in [u for u in urls if u][: self.max_images]:
            try:
                r = self.session.get(url, timeout=20)
                r.raise_for_status()
            except requests.RequestException as e:
                log.warning("couldn't download a post image: %s", e)
                continue
            mime = _mime_of(r.content)
            if mime and len(r.content) <= MAX_IMAGE_BYTES:
                images.append((mime, base64.b64encode(r.content).decode("ascii")))
        return images

    def evaluate_post(self, post_info):
        images = self._images(post_info)
        if not images and not (post_info.get("caption") or "").strip():
            return NOT_A_DEAL
        prompt = {
            "posted_at": post_info.get("timestamp"),
            "today": datetime.now(timezone.utc).date().isoformat(),
            "caption": post_info.get("caption") or "",
        }
        return self._ask(prompt, images, SYSTEM_PROMPT)

    def evaluate_screenshot(self, data, today=None, note=""):
        """Reads an uploaded screenshot (the image's bytes) and returns the same JSON string, always
        as an event (SCREENSHOT_PROMPT). `note` is optional text the user typed alongside it."""
        mime = _mime_of(data)
        if not mime:
            raise ValueError("not a JPEG, PNG, WebP or GIF image")
        prompt = {"today": today or datetime.now(timezone.utc).date().isoformat(), "caption": note or ""}
        return self._ask(prompt, [(mime, base64.b64encode(data).decode("ascii"))], SCREENSHOT_PROMPT)

    def _ask(self, prompt, images, system):
        if LOCAL_OCR:
            prompt["image_text"] = [_ocr(b64) for _, b64 in images]
        if not SEND_IMAGES:  # a text-only model reads the OCR'd text instead
            images = []
        prompt["images_attached"] = len(images)
        text = json.dumps(prompt, ensure_ascii=False)

        errors = []
        for provider in self.providers:
            wait = _cooling(provider.name)
            if wait > 0:
                errors.append(f"{provider.name}: paused for {wait / 60:.0f} more min")
                continue
            try:
                answer = provider.ask(text, images, self.timeout, system=system)
            except requests.RequestException as e:
                _cool_down(provider.name, 120)
                errors.append(f"{provider.name}: {type(e).__name__}: {e}")
                continue
            except ProviderError as e:
                if e.retry_after:
                    _cool_down(provider.name, e.retry_after)
                    log.warning("%s; using the next provider for %.0f min", e, e.retry_after / 60)
                errors.append(str(e))
                continue
            if re.search(r"\{.*\}", answer or "", re.DOTALL):
                log.debug("%s answered", provider.name)
                return answer
            errors.append(f"{provider.name}: answer had no JSON: {answer[:200]!r}")
        # Every provider failed or is paused: ingest.py turns this into a retry on the next pass.
        raise RuntimeError("no parser provider could answer: " + "; ".join(errors))
