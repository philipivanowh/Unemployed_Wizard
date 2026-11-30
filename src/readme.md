The scraper is a plain Python library (no web server). Everything on the Python side runs as scripts.

Setup (once):  `pip install -r src/requirements.txt`
Settings (accounts to watch, check interval, ...) are in `src/config.py`.
Secrets come from environment variables:
    IG_ACCESS_TOKEN  the Instagram Graph API token (scraping)
    GEMINI_API_KEY   the parser (free; or another provider below)
    ADMIN_KEY      only if the backend has adding events turned off (the backend's admin key)
    BACKEND_URL    only if the backend isn't at http://localhost:3000
When the server starts the scraper itself (worker.py, see the main README), it sets ADMIN_KEY and
BACKEND_URL for it.

## Parser APIs

The parser turns a post into an event. By default (PARSER=auto) it's post_parser/free_parser.py: ONE call
to a vision model reads the poster, decides whether something is free and extracts the event. The old
pipeline makes three calls per post, two of them paid (PaddleOCR -> Jev -> Kimi). Providers are tried in
order; one that's rate limited or down is skipped for a while (90 s per-minute limit, 1 h daily quota,
5 min outage) and the next one is used. If none can answer, the post is retried on the next pass.

### Self-hosted (no keys, no limits)

Run an open-weight model with Ollama (ollama.com) and set OLLAMA_MODEL. It's tried before every cloud
provider, and it's downloaded by itself on first use. OLLAMA_URL says where Ollama runs (default
http://localhost:11434). This can be the same server as the site (docker-compose.yml runs both), or any
machine the server can reach.

    model (OLLAMA_MODEL)     RAM     notes
    qwen3-vl:2b              ~3 GB   Alibaba, Apache-2.0. Smallest that reads posters decently
    qwen3-vl:4b              ~5 GB   the default choice: good OCR of poster text, fine on a CPU
    qwen3-vl:8b              ~8 GB   best of these at reading text; slow without a GPU
    minicpm-v                ~6 GB   OpenBMB (Tsinghua), strong at OCR
    qwen3:4b + LOCAL_OCR=1   ~4 GB   text-only model + Baidu's PP-OCR run locally (pip install rapidocr
                                     onnxruntime) and PARSER_SEND_IMAGES=0: fastest on a CPU

On a CPU expect roughly one to a few minutes per post, which is fine: the loop parses only a handful of new
posts a day. Set PARSER_WORKERS=1, since parallel requests just queue. The time limit per post is
OLLAMA_TIMEOUT (900 s). A GPU makes it seconds. Keep a cloud key set as a fallback for while the model is
busy or down. A free server big enough for qwen3-vl:8b: Oracle Cloud's Always Free Ampere VM (4 cores,
24 GB RAM), when capacity is available in your region.

### Free cloud tiers

Set the key of at least one (or OLLAMA_MODEL above):

    GEMINI_API_KEY      aistudio.google.com/apikey, no card. Default model gemini-flash-lite-latest:
                        the biggest free quota (about 15 requests/min and 500/day as of late 2026).
                        GEMINI_MODEL=gemini-flash-latest reads posters better but gets ~20/day free.
    MISTRAL_API_KEY     console.mistral.ai, free "Experiment" plan (phone number, no card): about
                        1 request/s, very generous monthly tokens. Model mistral-small-latest (reads images).
    OPENROUTER_API_KEY  openrouter.ai: 50 free requests/day (1000/day after a one-time $10 top-up).
                        Model openrouter/free picks a free model; set OPENROUTER_MODEL to pin one with vision.
    OPENAI_COMPAT_BASE_URL, OPENAI_COMPAT_API_KEY, OPENAI_COMPAT_MODEL
                        any other OpenAI-compatible API with a vision model (Groq, GitHub Models, ...)

PARSER_PROVIDERS=gemini,mistral changes the order (or leaves some out). PARSER=paid forces the old
pipeline, which needs MOONSHOT_API_KEY, TYPESAFE_API_KEY and PADDLEOCR_API_KEY. With OCRSPACE_API_KEY
set (ocr.space, free, about 25,000 images/month) it uses OCR.space when PaddleOCR says it's busy,
instead of waiting minutes. Free tiers change often, so check each provider's limits page. Gemini's
and Mistral's free tiers may use requests for training, which is fine for public posts.

The discovery loop only parses new posts from the last 21 days. With 50 watched accounts that's a
handful of calls a day, well inside any one of these free tiers.

Scraping itself stays on the Instagram Graph API (business_discovery). It's free and the only
sanctioned way to read other accounts. Logged-out scrapers (instaloader, RSS bridges, Picuki-style
mirrors) get blocked within days and break Instagram's terms, and paid scraping APIs aren't free. Its
limits are the ones we set ourselves in config.py (GRAPH_*), kept well below Meta's ~200 calls/hour.

Use the scraper from Python:
    from instagram_scrapper.scrapper import fetch_posts, InstagramError
    fetch_posts("nike", limit=5)   # limit = recent posts to get, don't do more than ~10

fetch_posts returns: username, name, next_cursor, and posts[] with id, timestamp, caption,
media_type, permalink, media_url, thumbnail_url, children. Instagram only gives thumbnail_url for
videos; for photos use media_url (ingest.image_url_for does this for the parser).

Scripts (run with the TypeScript backend up, `npm run dev`):
    python src/worker.py                   discovery loop + daily watchlist build (what the server runs itself)
    python src/discovery.py                run the discovery loop forever (--once = a single pass)
    python src/build_watchlist.py          find more accounts to watch (worker.py runs it daily)
    python src/build_watchlist.py --list   print the watchlist

Which accounts get scraped: each discovery pass picks a random sample of the watchlist
(DISCOVERY_ACCOUNTS_PER_PASS, 8), favouring accounts that haven't been scraped for a while and ones
that post free food, so every account gets its turn. Accounts found in club directories, in the
backend or in @mentions join the list as "candidates" without any API call. A few of them are
mixed into each pass (DISCOVERY_CANDIDATES_PER_PASS, 3), and that scrape decides whether a candidate
is kept (it posts free food) or dropped. All the settings are in config.py.
    python src/testing.py scrape nike      print raw scraped posts
    python src/testing.py parse nike       run the parser on one scraped post, nothing is saved
    python src/testing.py uploaded nike    posts the backend already made events from
    python src/testing.py ingest nike      scrape + parse + create events in the backend

The backend remembers which posts became events (events carry instagramAccount and
instagramPostUrl; see "Instagram sources" in the main README), so nothing is uploaded twice.

Accounts to try in the demo: nike, isamcgillu (indian student assoc), mcgillmagicclub
This is still a proof of concept.
