# The whole app in one container: the Node server, which also runs the Python scraper
# (src/worker.py) by itself. Keep /app/data and /app/uploads on a persistent volume: they hold
# the database, the uploaded photos and the scraper's memory (posts seen, API call ledger).
#
#   docker build -t unemployed-wizard .
#   docker run -p 3000:3000 -v wizard-data:/app/data -v wizard-uploads:/app/uploads \
#     -e IG_ACCESS_TOKEN=... -e GEMINI_API_KEY=... -e ADMIN_KEY=... unemployed-wizard
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY src/requirements.txt src/requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir -r src/requirements.txt
ENV PYTHON=/opt/venv/bin/python

COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:frontend

ENV PORT=3000
# Event dates are Montreal dates: "today" (which logins still have upcoming events) uses this.
ENV TZ=America/Montreal
EXPOSE 3000
CMD ["node", "src/index.ts"]
