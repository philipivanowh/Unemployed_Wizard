import { config } from "./config.ts";
import { buildingAddressLine, findMcGillBuilding, rankMcGillBuildings } from "./mcgill-buildings.ts";

// Address -> coordinates using Photon (https://photon.komoot.io), a free geocoder built on
// OpenStreetMap data. It copes with loosely typed addresses and building names better than
// Nominatim.
//
// Every search stays inside Montreal (config.geocoderBbox) and, when several places match
// equally well, the one nearest McGill (config.geocoderCenter) wins.
//
// OpenStreetMap stores Montreal streets under their French names ("Rue Sherbrooke Ouest"),
// so English-style addresses ("845 Sherbrooke St W") are also searched in French form.
//
// McGill building names and nicknames ("Trottier", "SSMU") are recognised without the
// geocoder, from the list in mcgill-buildings.ts.

export interface Coordinates {
  latitude: number;
  longitude: number;
  /** What was matched, e.g. "Université McGill, 845 Rue Sherbrooke Ouest, Montréal". */
  label?: string;
}

interface Candidate {
  label: string;
  latitude: number;
  longitude: number;
  houseNumber: string | null;
  /** Place name, e.g. "Université McGill" (null for plain addresses). */
  name: string | null;
  /** "845 Rue Sherbrooke Ouest" */
  street: string | null;
  city: string | null;
}

/** One entry in the address field's suggestion list. */
export interface Suggestion {
  /** Main line, e.g. "Trottier Building" or "845 Rue Sherbrooke Ouest". */
  label: string;
  /** Second line, e.g. "3630 University St · McGill" or "Montréal". */
  detail: string;
  /** What to put in the address field when it's picked. */
  address: string;
  latitude: number;
  longitude: number;
  kind: "mcgill" | "place";
}

const MIN_INTERVAL_MS = 1000; // be gentle with the free public server
const CACHE_LIMIT = 1000;
const RESULTS_PER_QUERY = 10;

/** Query -> candidates from Photon. */
const cache = new Map<string, Candidate[]>();
let queue: Promise<unknown> = Promise.resolve();
let lastRequestAt = 0;

export function geocodingEnabled(): boolean {
  return config.geocoderUrl !== "" && config.geocoderUrl !== "off";
}

/**
 * Best location for an address in Montreal, nearest McGill when several match. Returns
 * null if geocoding is off, nothing matched, or the lookup failed (failures are logged
 * and not cached, so they can be retried).
 *
 * If the address starts with a house number, only a building with that number on that
 * street counts: a pin somewhere along a long street (or on a look-alike street across
 * town) would be worse than no pin.
 */
export async function geocodeAddress(address: string): Promise<Coordinates | null> {
  // Rooms and floors aren't places: "3459 McTavish St, Room M3-37F" matches nothing as a whole.
  const query = stripRooms(address.trim()) || address.trim();
  if (!query) return null;
  // Just "McGill University" (or "McGill, Montreal"): the main campus, not whatever small place
  // with "McGill" and "University" in its name or street is nearest.
  const parts = query.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.every((p) => GENERIC_PART.test(p)) && /mcgill/i.test(query) && config.geocoderCenter) {
    return { ...config.geocoderCenter, label: "McGill University, 845 Sherbrooke St W" };
  }
  let failure: unknown = null;
  // Most precise first; the first one that finds something wins (see lookupAttempts).
  for (const text of lookupAttempts(query)) {
    // "Trottier", "SSMU", "Trottier Building, 3630 University St": a McGill building we know.
    const building = findMcGillBuilding(text);
    if (building) {
      return { latitude: building.latitude, longitude: building.longitude, label: buildingAddressLine(building) };
    }
    if (!geocodingEnabled()) continue;
    try {
      const candidates: Candidate[] = [];
      for (const q of [text, frenchStreetVariant(text)]) if (q) candidates.push(...(await photonSearch(q)));
      const best = pickBest(text, candidates);
      if (best) return { latitude: best.latitude, longitude: best.longitude, label: best.label };
    } catch (err) {
      failure = err; // a timeout on one attempt shouldn't stop the others
    }
  }
  if (failure) {
    // Not cached: the hourly backfill tries again (events/coordinates.ts).
    console.warn(`Geocoding failed for "${address}":`, failure instanceof Error ? failure.message : failure);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Making loosely written addresses findable
//
// Addresses typed by people, or read off posters by the scraper's parser, carry extras the
// geocoder can't match: "Gerts Bar, McGill University", "3459 McTavish St, Room M3-37F",
// "SSMU Ballroom, 3480 McTavish". So the address is tried whole, then part by part.

/** A part that is only a room, floor or unit: "Room M3-37F", "Rm 101", "Salle 2.45", "#204", "3rd floor". */
const ROOM_PART =
  /^(?:(?:room|rm|salle|local|suite|ste|unit|apt|floor|fl|level|niveau|[ée]tage)\b\.?\s*#?\s*[\w.-]*|#\s*\w+|\d+(?:st|nd|rd|th|e|er|re)?\s+(?:floor|[ée]tage))$/i;
/** A room inside a part: "Burnside Hall Room 1B45" -> "Burnside Hall". */
const ROOM_INLINE = /\s*\b(?:room|rm|salle|local|suite)\.?\s*#?\s*[a-z]?\d[\w.-]*/gi;
/** Parts that don't narrow anything down inside Montreal. */
const GENERIC_PART =
  /^(?:(?:the\s+)?mcgill(?:\s+university)?(?:\s+campus)?|universit[ée]\s+mcgill|montr[ée]al|qc|qu[ée]bec|canada|h\d[a-z]\s*\d[a-z]\d)$/i;
/** A kind of venue after a name: "Gerts Bar" -> "Gerts", "SSMU Ballroom" -> "SSMU". */
const VENUE_SUFFIX =
  /\s+(?:bar|caf[ée]|cafeteria|caf[ée]t[ée]ria|lounge|ballroom|pub|restaurant|auditorium|atrium|lobby|foyer|cafe)$/i;

/** "3459 McTavish St, Room M3-37F" -> "3459 McTavish St". */
export function stripRooms(address: string): string {
  return address
    .split(",")
    .map((part) => part.replace(ROOM_INLINE, "").trim())
    .filter((part) => part && !ROOM_PART.test(part))
    .join(", ");
}

/**
 * What to look up, in order: the whole address, then each part on its own (parts with a house
 * number first, since they're the most precise), then parts without a trailing venue word.
 * "Gerts Bar, McGill University" -> ["Gerts Bar, McGill University", "Gerts Bar", "Gerts"].
 */
export function lookupAttempts(address: string): string[] {
  const parts = address
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !GENERIC_PART.test(p));
  parts.sort((a, b) => Number(/^\d/.test(b)) - Number(/^\d/.test(a)));
  const shortened = parts.map((p) => p.replace(VENUE_SUFFIX, "")).filter((p) => p.length >= 3);
  const seen = new Set<string>();
  return [address, ...parts, ...shortened].filter((text) => {
    const key = text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Suggestions while someone types an address: matching McGill buildings first (instant,
 * from mcgill-buildings.ts), then places and addresses from the geocoder. The geocoder is
 * skipped when the text has no digits and already names a McGill building, to keep requests
 * to the free server down. `complete` is false if the geocoder couldn't be reached.
 */
export async function suggestAddresses(text: string, limit = 6): Promise<{ suggestions: Suggestion[]; complete: boolean }> {
  const query = text.trim();
  const ranked = rankMcGillBuildings(query).slice(0, 5);
  const buildings = ranked.map((r) => r.building);
  const suggestions: Suggestion[] = buildings.map((b) => ({
    label: b.name,
    detail: `${b.address} · McGill`,
    address: buildingAddressLine(b),
    latitude: b.latitude,
    longitude: b.longitude,
    kind: "mcgill",
  }));

  // "trottier" or "ssmu" clearly means a building; "sherbrooke" only brushes "Carrefour Sherbrooke".
  const skipGeocoder = !/\d/.test(query) && (ranked[0]?.score ?? 0) >= 80;
  if (!geocodingEnabled() || query.length < 3 || skipGeocoder) return { suggestions: suggestions.slice(0, limit), complete: true };

  try {
    const candidates = await photonSearch(frenchStreetVariant(query) ?? query);
    const number = query.match(/^\s*(\d+[a-z]?)\b/i)?.[1]?.toLowerCase();
    const words = streetWords(query);
    const ranked = candidates
      .map((c, i) => {
        const labelWords = new Set(normalizeText(c.label).split(/[^a-z0-9]+/));
        const exact = number !== undefined && c.houseNumber?.toLowerCase() === number && words.some((w) => labelWords.has(w));
        return { c, i, exact };
      })
      .sort((a, b) => Number(b.exact) - Number(a.exact) || a.i - b.i)
      .map(({ c }) => c);

    const taken = new Set(suggestions.map((s) => normalizeText(s.label)));
    for (const c of ranked) {
      if (suggestions.length >= limit) break;
      const main = c.name ?? c.street ?? c.label;
      if (taken.has(normalizeText(main)) || taken.has(normalizeText(c.label))) continue;
      taken.add(normalizeText(main));
      taken.add(normalizeText(c.label));
      const rest = [c.name ? c.street : null, c.city].filter((x): x is string => Boolean(x));
      suggestions.push({
        label: main,
        detail: rest.join(", "),
        address: [c.name, c.street, c.city].filter(Boolean).join(", "),
        latitude: c.latitude,
        longitude: c.longitude,
        kind: "place",
      });
    }
    return { suggestions, complete: true };
  } catch (err) {
    console.warn(`Address suggestions failed for "${query}":`, err instanceof Error ? err.message : err);
    return { suggestions, complete: false };
  }
}

// ---------------------------------------------------------------------------
// Ranking

function pickBest(address: string, candidates: Candidate[]): Candidate | null {
  const number = address.match(/^\s*(\d+[a-z]?)\b/i)?.[1]?.toLowerCase();
  const words = streetWords(address);

  const scored = candidates.map((c) => {
    const labelWords = new Set(normalizeText(c.label).split(/[^a-z0-9]+/));
    return {
      c,
      sameNumber: number !== undefined && c.houseNumber?.toLowerCase() === number,
      sameStreet: words.some((w) => labelWords.has(w)),
      distance: distanceFromCenter(c),
    };
  });

  // "845 Sherbrooke St W": the building must have that number and be on that street.
  const usable =
    number === undefined ? scored : scored.filter((s) => s.sameNumber && (words.length === 0 || s.sameStreet));
  usable.sort(
    (a, b) =>
      Number(b.sameNumber) - Number(a.sameNumber) ||
      Number(b.sameStreet) - Number(a.sameStreet) ||
      a.distance - b.distance,
  );
  return usable[0]?.c ?? null;
}

/** Approximate distance in km from config.geocoderCenter (McGill); 0 if no center is set. */
function distanceFromCenter(c: Candidate): number {
  const center = config.geocoderCenter;
  if (!center) return 0;
  const kmPerDegLat = 111.32;
  const kmPerDegLon = kmPerDegLat * Math.cos((center.latitude * Math.PI) / 180);
  return Math.hypot((c.latitude - center.latitude) * kmPerDegLat, (c.longitude - center.longitude) * kmPerDegLon);
}

function normalizeText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// English -> French street address

const STREET_TYPES: Record<string, string> = {
  street: "rue",
  st: "rue",
  avenue: "avenue",
  ave: "avenue",
  av: "avenue",
  boulevard: "boulevard",
  blvd: "boulevard",
  boul: "boulevard",
  road: "chemin",
  rd: "chemin",
  place: "place",
  pl: "place",
  square: "square",
  sq: "square",
};

const DIRECTIONS: Record<string, string> = {
  w: "Ouest",
  west: "Ouest",
  e: "Est",
  east: "Est",
  n: "Nord",
  north: "Nord",
  s: "Sud",
  south: "Sud",
};

const FRENCH_START = /^(rue|avenue|av|boulevard|boul|chemin|ch|place|côte|cote|square|carré|allée|ruelle)\b/i;

/** "845 Sherbrooke St W, Montreal" -> "845 rue Sherbrooke Ouest, Montreal". Null if it doesn't apply. */
export function frenchStreetVariant(address: string): string | null {
  const [first = "", ...rest] = address.split(",");
  const match = first.trim().match(/^(\d+[a-z]?)\s+(.+?)\s+(\p{L}+)\.?(?:\s+(\p{L}+)\.?)?$/iu);
  if (!match) return null;
  const [, number, name = "", word1 = "", word2] = match;
  if (FRENCH_START.test(name)) return null; // already "rue …"

  let streetType = STREET_TYPES[word1.toLowerCase()];
  let direction = word2 ? DIRECTIONS[word2.toLowerCase()] : undefined;
  if (word2 && !direction) return null;
  if (!streetType) {
    // "845 Sherbrooke West": no street type, the last word is the direction.
    if (word2 || !DIRECTIONS[word1.toLowerCase()]) return null;
    direction = DIRECTIONS[word1.toLowerCase()];
    streetType = "rue";
  }
  const street = `${number} ${streetType} ${name}${direction ? ` ${direction}` : ""}`;
  return [street, ...rest].join(",");
}

const GENERIC_WORDS = new Set([
  ...Object.keys(STREET_TYPES),
  ...Object.keys(DIRECTIONS),
  ...["rue", "ouest", "est", "nord", "sud", "chemin", "cote", "des", "les", "montreal", "quebec", "canada"],
]);

/** Distinctive words of the street part of an address: "1455 De Maisonneuve Blvd W" -> ["maisonneuve"]. */
function streetWords(address: string): string[] {
  return normalizeText(address.split(",")[0] ?? "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^\d/.test(w) && !GENERIC_WORDS.has(w));
}

// ---------------------------------------------------------------------------
// Photon

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    housenumber?: string;
    street?: string;
    city?: string;
    district?: string;
  };
}

function toCandidate(feature: PhotonFeature): Candidate | null {
  const [longitude, latitude] = feature.geometry?.coordinates ?? [];
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const p = feature.properties ?? {};
  const street = [p.housenumber, p.street].filter(Boolean).join(" ");
  const city = p.city ?? p.district ?? null;
  const parts = [p.name, street, city].filter((x): x is string => Boolean(x));
  return {
    label: [...new Set(parts)].join(", ") || "Unnamed place",
    latitude: latitude!,
    longitude: longitude!,
    houseNumber: p.housenumber ?? null,
    name: p.name ?? null,
    street: street || null,
    city,
  };
}

async function photonSearch(query: string): Promise<Candidate[]> {
  const key = query.toLowerCase().replace(/\s+/g, " ");
  const cached = cache.get(key);
  if (cached) return cached;

  // Requests run one at a time so they stay under the rate limit.
  const request = queue.then(async () => {
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestAt = Date.now();

    const params = new URLSearchParams({ q: query, limit: String(RESULTS_PER_QUERY) });
    if (config.geocoderBbox) params.set("bbox", config.geocoderBbox);
    if (config.geocoderCenter) {
      params.set("lat", String(config.geocoderCenter.latitude));
      params.set("lon", String(config.geocoderCenter.longitude));
    }
    const res = await fetch(`${config.geocoderUrl.replace(/\/+$/, "")}/api/?${params}`, {
      headers: { "User-Agent": config.geocoderUserAgent, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Geocoder responded with HTTP ${res.status}`);
    const body = (await res.json()) as { features?: PhotonFeature[] };
    return (body.features ?? []).flatMap((f) => toCandidate(f) ?? []);
  });
  queue = request.catch(() => undefined);

  const results = await request;
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, results);
  return results;
}
