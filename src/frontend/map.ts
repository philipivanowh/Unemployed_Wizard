// Map page: upcoming events as pins on an OpenStreetMap map, limited to the area box
// (area-data.ts); "Back to McGill" returns. Townspeople walk the
// area's real walkways on a daily routine, crowds gather at events in the area while
// they're on, and "Take me there" draws a walking route. Event popups have Edit and Remove
// buttons when editing is allowed (see admin.ts). Events at the same place share one pin, which
// shows how many there are; clicking the "N upcoming events" header opens a list of them all.
// index.html loads Leaflet (global `L`), leaflet-rotate, npc.ts, walk-graph.ts, routine.ts,
// crowds.ts, route-guide.ts, area-data.ts, area.ts and admin.ts before this file.

interface MapEvent {
  id: string;
  title: string;
  date: string;
  startTime: string;
  endTime: string | null;
  address: string;
  roomNumber: string | null;
  freeItems: string[];
  description: string;
  thumbnailUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Where to RSVP or register, if anywhere. */
  rsvpUrl: string | null;
  /** Where it was announced: the scraped Instagram post, or a link added by hand. */
  instagramPostUrl: string | null;
  sourceUrl: string | null;
  /** The screenshot it was added from. */
  sourceScreenshotUrl: string | null;
  /** The viewer may edit or remove it: they added it, or they're the admin. */
  editable: boolean;
}

// ---------------------------------------------------------------------------
// Map

// MAP_ROTATION (the map's bearing) lives in area.ts, shared with the map editor.

const areaRings = DOWNTOWN_AREAS.map((area) => area.ring);
const areaBounds = L.latLngBounds(areaRings.flat());

/** Where "Back to McGill" goes: McGill's main campus, 845 Sherbrooke St W. */
const MCGILL: L.LatLngTuple = [45.5048, -73.5772];

const eventMap = L.map("map", {
  zoomSnap: 0.25,
  // Fixed rotation: no rotate button, and no Shift+wheel, right-drag or touch gestures to change it.
  rotate: true,
  rotateControl: false,
  shiftKeyRotate: false,
  pitchDrag: false,
  touchRotate: false,
});
// Order matters: leaflet-rotate crashes if the bearing is set before the map has a view.
// Show the area, rotate, then fit again for the rotated view.
eventMap.fitBounds(areaBounds);
eventMap.setBearing(MAP_ROTATION);
eventMap.fitBounds(areaBounds);

// The area is the whole explorable map: the view never leaves the box (pixel-world.ts).
/** Zoom used by "Back to McGill": the opening view's zoom, so it looks like the start. */
const homeZoom = limitViewToArea(eventMap, areaRings, MAP_ROTATION);
eventMap.setView(MCGILL, homeZoom, { animate: false });

// OpenStreetMap's tile servers require this attribution and are meant for light use.
// maxZoom 20 is one step past the street map's last zoom, where the pixel-art layer is drawn 2x.
// (It's set here, not on the map, because a map maxZoom upsets the opening fitBounds above.)
const streetMap = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  // Only the tiles that cover the area are fetched; nothing outside it is drawn.
  bounds: areaBounds,
  maxNativeZoom: 19,
  maxZoom: 20,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(eventMap);

// Pixel-art terrain and buildings inside the area outline (pixel-world.ts). Until it has
// loaded, or if the map data can't be fetched, the street map shows there instead.
const pixelWorld = new PixelWorld(eventMap, { bearing: MAP_ROTATION, rings: areaRings, isInArea: isInDowntown });
pixelWorld
  .start(areaBounds.pad(0.01))
  .then(() => {
    // The pixel art now covers every part of the map you can reach, so the street map's tiles
    // are no longer fetched. Its data (OpenStreetMap) still gets credited.
    eventMap.attributionControl.addAttribution('&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors');
    streetMap.remove();
  })
  .catch((err) => console.warn("Couldn't draw the pixel-art map; showing the street map.", err));

// "Back to McGill" button, under the zoom buttons.
const HomeControl = L.Control.extend({
  onAdd(): HTMLElement {
    const box = L.DomUtil.create("div", "leaflet-bar leaflet-control home-control");
    const link = L.DomUtil.create("a", "", box);
    link.href = "#";
    link.textContent = "Back to McGill";
    link.title = "Back to McGill";
    link.setAttribute("role", "button");
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.on(link, "click", (e) => {
      L.DomEvent.preventDefault(e);
      eventMap.closePopup();
      eventMap.setView(MCGILL, homeZoom);
    });
    return box;
  },
});
new HomeControl({ position: "topleft" }).addTo(eventMap);

// ---------------------------------------------------------------------------
// Background music (public/music.mp3), looping. Browsers only allow sound after the visitor
// interacts with the page, so it starts on their first click, tap or key press. The button
// under "Back to McGill" turns it on and off, and the choice is remembered.

const MUSIC_VOLUME = 0.35;
const MUSIC_OFF_KEY = "freeEvents.musicOff";
const music = new Audio("/music.mp3");
music.loop = true;
music.preload = "none"; // the file is big: only download it once it's going to play
music.volume = MUSIC_VOLUME;
let musicOn = (() => {
  try {
    return localStorage.getItem(MUSIC_OFF_KEY) !== "1";
  } catch {
    return true;
  }
})();
let musicLink: HTMLAnchorElement | null = null;

function showMusicState(): void {
  if (!musicLink) return;
  const playing = musicOn && !music.paused;
  musicLink.textContent = playing ? "♪ Music on" : "♪ Music off";
  musicLink.title = playing ? "Turn the music off" : "Turn the music on";
  musicLink.classList.toggle("off", !playing);
}

function playMusic(): void {
  if (!musicOn) return;
  // play() fails until the visitor has interacted with the page; the next interaction retries.
  music.play().then(showMusicState, () => undefined);
}

const MusicControl = L.Control.extend({
  onAdd(): HTMLElement {
    const box = L.DomUtil.create("div", "leaflet-bar leaflet-control home-control music-control");
    musicLink = L.DomUtil.create("a", "", box);
    musicLink.href = "#";
    musicLink.setAttribute("role", "button");
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.on(musicLink, "click", (e) => {
      L.DomEvent.preventDefault(e);
      musicOn = music.paused;
      try {
        if (musicOn) localStorage.removeItem(MUSIC_OFF_KEY);
        else localStorage.setItem(MUSIC_OFF_KEY, "1");
      } catch {
        // storage blocked: the choice lasts until the page is closed
      }
      if (musicOn) playMusic();
      else music.pause();
      showMusicState();
    });
    showMusicState();
    return box;
  },
});
new MusicControl({ position: "topleft" }).addTo(eventMap);
music.addEventListener("play", showMusicState);
music.addEventListener("pause", showMusicState);
// Start with the first interaction anywhere on the page (the music button handles its own click).
const startMusic = (e: Event) => {
  if (e.target instanceof Element && e.target.closest(".music-control")) return;
  if (music.paused) playMusic();
};
window.addEventListener("pointerdown", startMusic, true);
window.addEventListener("keydown", startMusic, true);
music.addEventListener(
  "playing",
  () => {
    window.removeEventListener("pointerdown", startMusic, true);
    window.removeEventListener("keydown", startMusic, true);
  },
  { once: true },
);

// ---------------------------------------------------------------------------
// Event pins

/** How often to check for new events and update which ones are live. */
const EVENT_REFRESH_MS = 60_000;
const LIVE_CHECK_MS = 15_000;

type LocatedEvent = MapEvent & { latitude: number; longitude: number };

function localDateIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const formatClock = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function formatWhen(event: MapEvent): string {
  const day = new Date(`${event.date}T00:00:00`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const time = (hhmm: string) => formatClock(new Date(`${event.date}T${hhmm}:00`));
  return `${day} · ${time(event.startTime)}${event.endTime ? `–${time(event.endTime)}` : ""}`;
}

function makeElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text; // textContent, so event text can't inject HTML
  if (className) element.className = className;
  return element;
}

/** RSVP, and where the event came from (its post, or the screenshot it was added from). */
function eventLinks(event: MapEvent): HTMLElement | null {
  const row = makeElement("p", undefined, "event-links");
  const link = (text: string, href: string, className?: string) => {
    const a = makeElement("a", text, className);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    row.append(a);
  };
  if (event.rsvpUrl) link("RSVP", event.rsvpUrl, "rsvp");
  const post = event.instagramPostUrl ?? event.sourceUrl;
  if (post) link(/instagram\.com/i.test(post) ? "Instagram post" : "Source post", post);
  if (event.sourceScreenshotUrl) link(post ? "Screenshot" : "Source screenshot", event.sourceScreenshotUrl);
  return row.childElementCount ? row : null;
}

/** "Happening now · until 7:00 PM" or "Starts in 12 min", if it applies. */
function liveBadge(event: LocatedEvent): HTMLElement | null {
  const now = gameClock.now;
  const phase = eventPhase(event, now);
  const { start, end } = eventWindow(event);
  if (phase === "live") return makeElement("div", `Happening now · until ${formatClock(end)}`, "live-badge");
  if (phase === "soon") {
    const minutes = Math.max(1, Math.round((start.getTime() - now.getTime()) / 60_000));
    return makeElement("div", `Starts in ${minutes} min`, "live-badge soon");
  }
  return null;
}

function eventPopup(event: LocatedEvent): HTMLElement {
  const popup = makeElement("div", undefined, "event-popup");
  if (event.thumbnailUrl) {
    const img = makeElement("img");
    img.src = event.thumbnailUrl;
    img.alt = "";
    popup.append(img);
  }
  const badge = liveBadge(event);
  if (badge) popup.append(badge);
  popup.append(makeElement("h3", event.title));
  popup.append(makeElement("p", formatWhen(event)));
  popup.append(
    makeElement("p", event.roomNumber ? `${event.address}, room ${event.roomNumber}` : event.address, "muted"),
  );
  if (event.freeItems.length > 0) popup.append(makeElement("p", `Free: ${event.freeItems.join(", ")}`, "free"));
  if (event.description) {
    const text = event.description.length > 160 ? `${event.description.slice(0, 157)}…` : event.description;
    popup.append(makeElement("p", text));
  }
  const links = eventLinks(event);
  if (links) popup.append(links);
  const go = makeElement("button", "Take me there", "take-me-there");
  go.type = "button";
  go.addEventListener("click", () => {
    eventMap.closePopup();
    void routeGuide.start(event);
  });
  popup.append(go);
  // Visitors who aren't logged in also get the buttons: they lead to the login page.
  if (event.editable || (!loggedIn() && editAccess.publicEditing)) popup.append(...editControls(event));
  return popup;
}

// ---------------------------------------------------------------------------
// Editing (Edit / Remove in the popup, the "Add event" link, the admin bar)

/** Until the server answers, show no edit controls. */
let editAccess: EditAccess = { publicEditing: false, admin: false, canEdit: false, user: null };

/** Logged in, or an admin by key: changes go straight to the server instead of the login page. */
function loggedIn(): boolean {
  return editAccess.user !== null || editAccess.admin;
}

function applyEditAccess(access: EditAccess): void {
  editAccess = access;
  const addLink = document.getElementById("add-event-link") as HTMLAnchorElement | null;
  if (addLink) {
    addLink.hidden = !(access.publicEditing || access.admin);
    addLink.href = loggedIn() ? "/add-event.html" : loginUrl("/add-event.html");
  }
  mountUserBadge(document.querySelector("header"), access);
}

async function refreshEditAccess(): Promise<void> {
  const access = await fetchEditAccess();
  applyEditAccess(access);
  mountAdminBar(access, applyEditAccess);
}

/** "Edit" and "Remove" buttons; Remove asks once more before deleting. */
function editControls(event: LocatedEvent): HTMLElement[] {
  const actions = makeElement("div", undefined, "event-actions");
  const note = makeElement("p", undefined, "action-note");
  note.hidden = true;

  const edit = makeElement("a", "Edit");
  const editPage = `/add-event.html?edit=${encodeURIComponent(event.id)}`;
  edit.href = loggedIn() ? editPage : loginUrl(editPage);

  const remove = makeElement("button", "Remove", "danger");
  remove.type = "button";
  let armed = false;
  remove.addEventListener("click", async () => {
    if (!loggedIn()) {
      goToLogin(`/?event=${encodeURIComponent(event.id)}`); // back to this pin afterwards
      return;
    }
    if (!armed) {
      armed = true;
      remove.textContent = "Yes, remove";
      remove.classList.add("confirm");
      note.textContent = `Remove “${event.title}” for everyone? This can't be undone.`;
      note.className = "action-note";
      note.hidden = false;
      return;
    }
    remove.disabled = true;
    remove.textContent = "Removing…";
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(event.id)}`, { method: "DELETE", headers: adminHeaders() });
      if (res.status === 401) {
        goToLogin(`/?event=${encodeURIComponent(event.id)}`); // the session ran out
        return;
      }
      if (!res.ok && res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      eventMap.closePopup();
      await refreshEvents();
    } catch (err) {
      note.textContent = `Couldn't remove it: ${err instanceof Error ? err.message : err}`;
      note.className = "action-note error";
      note.hidden = false;
      remove.disabled = false;
      remove.textContent = "Try again";
      if (/turned off/i.test(note.textContent)) void refreshEditAccess();
    }
  });

  actions.append(edit, remove);
  return [actions, note];
}

// Pin colours: blue for upcoming events, green while an event is on, black in its last
// ENDING_SOON_MINUTES. They update with the live check (LIVE_CHECK_MS).
const ENDING_SOON_MINUTES = 15;
type PinState = "upcoming" | "live" | "ending";
const PIN_COLOURS: Record<PinState, string> = { upcoming: "#2563eb", live: "#16a34a", ending: "#111827" };
const pinIcons = new Map<string, L.DivIcon>();
const PIN_PATH = "M12.5 0C5.6 0 0 5.6 0 12.5 0 21.9 12.5 41 12.5 41S25 21.9 25 12.5C25 5.6 19.4 0 12.5 0z";

/** A map pin in the state's colour, the same size and anchor as Leaflet's default pin. For
 * several events at one place: a second pin peeks out behind it and the head shows the count. */
function pinIcon(state: PinState, count = 1): L.DivIcon {
  const cacheKey = `${state}:${count}`;
  let icon = pinIcons.get(cacheKey);
  if (!icon) {
    const c = PIN_COLOURS[state];
    const pin = `<path d="${PIN_PATH}" fill="${c}" stroke="rgba(0,0,0,0.35)" stroke-width="1"/>`;
    if (count > 1) {
      const label = count > 99 ? "99+" : String(count);
      const size = label.length > 1 ? 9.5 : 12;
      icon = L.divIcon({
        className: `event-pin event-pin-${state} event-pin-multi`,
        html:
          `<svg viewBox="0 -3 30 44" width="30" height="44" aria-hidden="true">` +
          `<path d="${PIN_PATH}" transform="translate(5 -3)" fill="${c}" fill-opacity="0.55" stroke="rgba(0,0,0,0.35)" stroke-width="1"/>` +
          pin +
          `<circle cx="12.5" cy="12.5" r="8" fill="#ffffff"/>` +
          `<text x="12.5" y="12.5" dy="0.36em" text-anchor="middle" font-size="${size}" font-weight="700" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" fill="${c}">${label}</text></svg>`,
        iconSize: [30, 44],
        iconAnchor: [12.5, 44],
        popupAnchor: [1, -37],
      });
    } else {
      icon = L.divIcon({
        className: `event-pin event-pin-${state}`,
        html: `<svg viewBox="0 0 25 41" width="25" height="41" aria-hidden="true">${pin}<circle cx="12.5" cy="12.5" r="4.6" fill="#ffffff"/></svg>`,
        iconSize: [25, 41],
        iconAnchor: [12.5, 41],
        popupAnchor: [1, -34],
      });
    }
    pinIcons.set(cacheKey, icon);
  }
  return icon;
}

function pinState(event: LocatedEvent, now: Date): PinState {
  const phase = eventPhase(event, now);
  if (phase !== "live") return "upcoming";
  return eventWindow(event).end.getTime() - now.getTime() <= ENDING_SOON_MINUTES * 60_000 ? "ending" : "live";
}

/** Every upcoming event with a location, by id (all get pins). */
const eventsById = new Map<string, LocatedEvent>();
/** Every upcoming event, located or not, soonest first (the event list). */
let upcomingEvents: MapEvent[] = [];

/** One pin: every event at the same spot (the same geocoded address or McGill building). */
interface Place {
  marker: L.Marker;
  /** Soonest first. */
  ids: string[];
  state: PinState | null;
  count: number;
}
const placesByKey = new Map<string, Place>();
const placeKeyById = new Map<string, string>();
/** Events less than about a metre apart share a pin. */
const placeKey = (event: LocatedEvent) => `${event.latitude.toFixed(5)},${event.longitude.toFixed(5)}`;
const bySoonest = (a: MapEvent, b: MapEvent) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`);

function placeEvents(place: Place): LocatedEvent[] {
  return place.ids.flatMap((id) => eventsById.get(id) ?? []);
}

/** A place's pin is green if any of its events is on, black if one is ending, else blue. */
function placeState(place: Place, now: Date): PinState {
  const states = placeEvents(place).map((event) => pinState(event, now));
  return states.includes("live") ? "live" : states.includes("ending") ? "ending" : "upcoming";
}

function refreshPlaceIcon(place: Place, now: Date): void {
  const state = placeState(place, now);
  if (state === place.state && place.count === place.ids.length) return;
  place.state = state;
  place.count = place.ids.length;
  place.marker.setIcon(pinIcon(state, place.count));
}

/** Switches a place's popup between its list and one event. The click is stopped first: the
 * button it came from leaves the page, and Leaflet would take it for a click on the map and
 * close the popup. */
function swapPopup(e: Event, place: Place, showId?: string): void {
  e.stopPropagation();
  place.marker.setPopupContent(placePopup(place, showId));
}

/** The popup of a place: the event itself, or for several a list to pick one from. */
function placePopup(place: Place, showId?: string): HTMLElement {
  const events = placeEvents(place);
  if (events.length === 1) return eventPopup(events[0]!);
  const shown = showId ? events.find((event) => event.id === showId) : undefined;
  if (shown) {
    const popup = eventPopup(shown);
    const back = makeElement("button", `← All ${events.length} events here`, "back-to-place");
    back.type = "button";
    back.addEventListener("click", (e) => swapPopup(e, place));
    popup.prepend(back);
    return popup;
  }

  const popup = makeElement("div", undefined, "event-popup place-popup");
  popup.append(makeElement("h3", `${events.length} events here`));
  popup.append(makeElement("p", events[0]!.address, "muted"));
  const list = makeElement("ul", undefined, "place-events");
  for (const event of events) {
    const item = makeElement("button", undefined, "place-event");
    item.type = "button";
    const live = eventPhase(event, gameClock.now) === "live";
    item.append(makeElement("span", event.title, "place-event-title"));
    item.append(makeElement("span", (live ? "Now · " : "") + formatWhen(event), live ? "place-event-when live" : "place-event-when"));
    item.addEventListener("click", (e) => swapPopup(e, place, event.id));
    const li = makeElement("li");
    li.append(item);
    list.append(li);
  }
  popup.append(list);
  return popup;
}

/** Centres the map on an event and opens it in its pin's popup. */
function showEventOnMap(id: string): void {
  const event = eventsById.get(id);
  const place = placesByKey.get(placeKeyById.get(id) ?? "");
  if (!event || !place) return;
  eventMap.setView([event.latitude, event.longitude], Math.max(eventMap.getZoom(), 17));
  place.marker.setPopupContent(placePopup(place, id));
  place.marker.openPopup();
}
const liveRingsById = new Map<string, L.Marker>();
/** Events inside the walkway area: townspeople visit these and crowds gather there. */
let downtownEvents: LocatedEvent[] = [];
let eventSummary = "";

// Pulsing rings for live events sit just under the pins.
const liveRingPane = eventMap.createPane("liveRings", eventMap.getPane("norotatePane"));
liveRingPane.style.zIndex = "590";
liveRingPane.style.pointerEvents = "none";

async function refreshEvents(): Promise<void> {
  const status = document.getElementById("map-status");
  try {
    const res = await fetch(`/api/events?from=${localDateIso(new Date())}&limit=100`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { events: MapEvent[]; total: number };

    const located = data.events.flatMap((event): LocatedEvent[] =>
      event.latitude !== null && event.longitude !== null
        ? [{ ...event, latitude: event.latitude, longitude: event.longitude }]
        : [],
    );
    downtownEvents = located.filter((event) => isInDowntown(event.latitude, event.longitude));
    upcomingEvents = [...data.events].sort(bySoonest);

    // Group the events by place, then add new pins, update changed ones, remove empty ones.
    eventsById.clear();
    placeKeyById.clear();
    const groups = new Map<string, string[]>();
    for (const event of [...located].sort(bySoonest)) {
      eventsById.set(event.id, event);
      const key = placeKey(event);
      placeKeyById.set(event.id, key);
      groups.set(key, [...(groups.get(key) ?? []), event.id]);
    }
    for (const [key, ids] of groups) {
      let place = placesByKey.get(key);
      if (!place) {
        const first = eventsById.get(ids[0]!)!;
        const marker = L.marker([first.latitude, first.longitude], { icon: pinIcon("upcoming") }).addTo(eventMap);
        const newPlace: Place = { marker, ids, state: null, count: 0 };
        // Built when opened, so the live badge is always current. Picking one of several events
        // swaps the content; closing the popup brings back the list for next time.
        const content = () => placePopup(newPlace);
        marker.bindPopup(content).on("popupclose", () => marker.getPopup()?.setContent(content));
        placesByKey.set(key, newPlace);
        place = newPlace;
      }
      place.ids = ids;
      const titles = placeEvents(place).map((event) => event.title);
      const title = titles.length > 1 ? `${titles.length} events: ${titles.join(", ")}` : (titles[0] ?? "");
      place.marker.options.title = title;
      place.marker.getElement()?.setAttribute("title", title);
    }
    for (const [key, place] of placesByKey) {
      if (groups.has(key)) continue;
      place.marker.remove();
      placesByKey.delete(key);
    }

    const missing = data.events.length - located.length;
    eventSummary =
      data.events.length === 0
        ? "No upcoming events yet"
        : `${located.length} upcoming event${located.length === 1 ? "" : "s"}` +
          (missing > 0 ? ` · ${missing} without a location` : "");
    updateLive();
    renderEventList();
  } catch (err) {
    console.error("Failed to load events", err);
    if (status && !eventSummary) status.textContent = "Couldn't load events";
  }
}

/** Marks live events, keeps crowds in sync, and updates the header. */
function updateLive(): void {
  gameClock.update();
  const now = gameClock.now;
  let liveCount = 0;
  for (const event of eventsById.values()) {
    const phase = eventPhase(event, now);
    const live = phase === "live";
    if (live) liveCount++;
    const ring = liveRingsById.get(event.id);
    if ((live || phase === "soon") && !ring) {
      const icon = L.divIcon({ className: `live-ring${live ? "" : " soon"}`, html: "<span></span>", iconSize: [56, 56], iconAnchor: [28, 28] });
      liveRingsById.set(event.id, L.marker([event.latitude, event.longitude], { icon, pane: "liveRings", interactive: false, keyboard: false }).addTo(eventMap));
    } else if (ring && !live && phase !== "soon") {
      ring.remove();
      liveRingsById.delete(event.id);
    } else if (ring) {
      ring.getElement()?.classList.toggle("soon", !live);
    }
  }
  for (const [id, ring] of liveRingsById) {
    if (!eventsById.has(id)) {
      ring.remove();
      liveRingsById.delete(id);
    }
  }
  for (const place of placesByKey.values()) refreshPlaceIcon(place, now);
  crowds?.sync(downtownEvents, now, false);

  const status = document.getElementById("map-status");
  if (status instanceof HTMLButtonElement) {
    status.textContent = eventSummary + (liveCount > 0 ? ` · ${liveCount} happening now` : "");
    status.disabled = upcomingEvents.length === 0 && listPanel?.hidden !== false;
  }
}

// ---------------------------------------------------------------------------
// Event list: opens from the "N upcoming events" button in the header.

const listButton = document.getElementById("map-status") as HTMLButtonElement | null;
const listPanel = document.getElementById("event-list");
const listItems = document.getElementById("event-list-items");
const listTitle = document.getElementById("event-list-title");

function dayHeading(date: string): string {
  const today = localDateIso(new Date());
  const tomorrow = localDateIso(new Date(Date.now() + 86_400_000));
  if (date === today) return "Today";
  if (date === tomorrow) return "Tomorrow";
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

function renderEventList(): void {
  if (!listItems || !listTitle) return;
  const count = upcomingEvents.length;
  listTitle.textContent = count === 0 ? "No upcoming events" : `${count} upcoming event${count === 1 ? "" : "s"}`;
  const now = gameClock.now;
  const rows: HTMLElement[] = [];
  let day = "";
  for (const event of upcomingEvents) {
    if (event.date !== day) {
      day = event.date;
      rows.push(makeElement("li", dayHeading(day), "list-day"));
    }
    const located = eventsById.get(event.id);
    const sharing = located ? (placesByKey.get(placeKeyById.get(event.id) ?? "")?.ids.length ?? 1) : 0;
    const item = makeElement(located ? "button" : "div", undefined, "list-event");
    if (item instanceof HTMLButtonElement) {
      item.type = "button";
      item.addEventListener("click", () => {
        if (window.matchMedia("(max-width: 640px)").matches) closeEventList(false);
        showEventOnMap(event.id);
      });
    }
    const phase = located ? eventPhase(located, now) : "upcoming";
    const when = makeElement("span", formatWhen(event).replace(/^[^·]*· /, ""), "list-when");
    if (phase === "live") when.prepend(makeElement("span", "Now", "list-live"));
    item.append(when, makeElement("span", event.title, "list-title"));
    const where = event.roomNumber ? `${event.address}, room ${event.roomNumber}` : event.address;
    item.append(makeElement("span", where, "list-where"));
    if (event.freeItems.length > 0) item.append(makeElement("span", `Free: ${event.freeItems.join(", ")}`, "list-free"));
    if (!located) item.append(makeElement("span", "Not on the map: its address couldn't be found", "list-note"));
    else if (sharing > 1) item.append(makeElement("span", `${sharing} events at this place`, "list-note"));
    const li = makeElement("li");
    li.append(item);
    rows.push(li);
  }
  listItems.replaceChildren(...rows);
}

function openEventList(): void {
  if (!listPanel || !listButton) return;
  renderEventList();
  listPanel.hidden = false;
  listButton.setAttribute("aria-expanded", "true");
  eventMap.invalidateSize();
  listTitle?.focus();
}

function closeEventList(returnFocus = true): void {
  if (!listPanel || !listButton || listPanel.hidden) return;
  listPanel.hidden = true;
  listButton.setAttribute("aria-expanded", "false");
  eventMap.invalidateSize();
  if (returnFocus) listButton.focus();
}

listButton?.addEventListener("click", () => (listPanel?.hidden ? openEventList() : closeEventList()));
document.getElementById("event-list-close")?.addEventListener("click", () => closeEventList());
listPanel?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeEventList();
});

// ---------------------------------------------------------------------------
// People on the map
//
// Residents (routine.ts), event crowds (crowds.ts) and the route guide all walk the area's
// real paths (OpenStreetMap, via /api/walkways). Positions are map pixel coordinates at
// NPC_MAP_ZOOM. Each person is drawn into a small canvas inside a Leaflet marker, so Leaflet
// keeps them on the map while panning and zooming, and stacks nearer people in front.

/** How many residents walk around (crowds and the guide come on top). */
const NPC_COUNT = 30;
/** How many of them keep night hours (out from the evening until dawn; routine.ts). */
const NIGHT_WALKER_COUNT = 10;
const NPC_MAP_ZOOM = 16;

// Own pane: above the live rings (590) but below the event pins (600), so people never
// cover a pin. It sits beside the pins in leaflet-rotate's "norotatePane" so people
// stay upright on a rotated map. People are scenery: nothing on them reacts to the
// mouse, so clicks and hovers go straight through to the pins and the map.
const npcPane = eventMap.createPane("npc", eventMap.getPane("norotatePane"));
npcPane.style.zIndex = "595";
npcPane.style.pointerEvents = "none";

// While Leaflet animates a zoom (about 250 ms) it moves the markers itself; moving them
// then would make them jump. The time limit means a missed zoomend can never freeze them.
let zoomAnimationUntil = 0;
eventMap.on("zoomanim", () => (zoomAnimationUntil = performance.now() + 400));
eventMap.on("zoomend", () => (zoomAnimationUntil = 0));

const gameClock = new GameClock();
const gameClockEl = document.getElementById("game-clock");

interface WalkerView {
  walker: Walker;
  marker: L.Marker;
  ctx: CanvasRenderingContext2D;
  lastFrame: string;
}
const walkers: WalkerView[] = [];

const npcCanvasSize = { x: NPC_CELL_W * NPC_SIZE, y: NPC_CELL_H * NPC_SIZE };
const npcAnchor = { x: NPC_FEET_X * NPC_SIZE, y: NPC_FEET_Y * NPC_SIZE };
const npcDpr = window.devicePixelRatio || 1;

const toMapPoint = (lat: number, lng: number): WalkPoint => {
  const p = eventMap.project([lat, lng], NPC_MAP_ZOOM);
  return { x: p.x, y: p.y };
};
const toLatLng = (p: WalkPoint) => eventMap.unproject([p.x, p.y], NPC_MAP_ZOOM);

/** A new person, facing by how their walk looks on the rotated map. */
function makeNpc(appearance?: NpcAppearance): Npc {
  const npc = new Npc({ appearance });
  npc.viewRotation = (MAP_ROTATION * Math.PI) / 180;
  return npc;
}

let walkGraph: WalkGraph | null = null;
let crowds: CrowdManager | null = null;

async function loadWalkGraph(): Promise<WalkGraph | null> {
  const b = areaBounds.pad(0.01);
  const params = new URLSearchParams({
    south: b.getSouth().toFixed(4),
    west: b.getWest().toFixed(4),
    north: b.getNorth().toFixed(4),
    east: b.getEast().toFixed(4),
  });
  try {
    const res = await fetch(`/api/walkways?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return WalkGraph.fromData((await res.json()) as WalkwayGraphData, toMapPoint, isInDowntown);
  } catch (err) {
    console.warn("Couldn't load walkways; people will walk in straight lines.", err);
    return null;
  }
}

/** Without walkway data: straight lines between the named spots (or points in the area). */
function fallbackGraph(): WalkGraph {
  const spots = DOWNTOWN_SPOTS.filter((s) => isInDowntown(s.lat, s.lng)).map((s) => toMapPoint(s.lat, s.lng));
  const points = spots.length >= 2 ? spots : areaRings.flat().map(([lat, lng]) => toMapPoint(lat, lng));
  return WalkGraph.fromPoints(points);
}

/** Where residents spend their day: the named spots, upcoming events, and a few street corners. */
function routinePlaces(graph: WalkGraph): RoutinePlace[] {
  const at = (lat: number, lng: number) => {
    const p = toMapPoint(lat, lng);
    return graph.nearest(p.x, p.y);
  };
  const places: RoutinePlace[] = [
    ...DOWNTOWN_SPOTS.filter((s) => isInDowntown(s.lat, s.lng)).map((s) => ({ name: s.name, node: at(s.lat, s.lng) })),
    ...downtownEvents.map((e) => ({ name: e.title, node: at(e.latitude, e.longitude) })),
  ];
  const corners = ["a street corner", "a quiet block", "a shady spot", "a bench", "the crosswalk", "a friend's place"];
  for (const name of corners) {
    if (places.length >= 10) break;
    places.push({ name, node: graph.randomNode() });
  }
  return places;
}

/** Puts anyone who walks on the map. */
function addWalker(walker: Walker): void {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(npcCanvasSize.x * npcDpr);
  canvas.height = Math.round(npcCanvasSize.y * npcDpr);
  canvas.style.width = `${npcCanvasSize.x}px`;
  canvas.style.height = `${npcCanvasSize.y}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const marker = L.marker(toLatLng(walker.npc), {
    icon: L.divIcon({
      html: canvas,
      className: "npc-marker",
      iconSize: [npcCanvasSize.x, npcCanvasSize.y],
      iconAnchor: [npcAnchor.x, npcAnchor.y],
    }),
    pane: "npc",
    interactive: false, // no clicks, hovers or cursor change
    keyboard: false,
  }).addTo(eventMap);
  walkers.push({ walker, marker, ctx, lastFrame: "" });
}

async function startPeople(): Promise<void> {
  const [graph] = await Promise.all([loadWalkGraph(), eventsLoaded]);
  walkGraph = graph;
  const network = graph ?? fallbackGraph();
  const places = routinePlaces(network);
  for (let i = 0; i < NPC_COUNT; i++) {
    const resident = new Resident(makeNpc(), network, places, Math.random, i < NIGHT_WALKER_COUNT);
    resident.placeAt(gameClock);
    addWalker(resident);
  }
  crowds = new CrowdManager(network, toMapPoint, () => makeNpc(), addWalker);
  crowds.sync(downtownEvents, gameClock.now, true);
  updateLive();
  requestAnimationFrame(frame);
}

let lastFrameTime = performance.now();

function frame(now: number): void {
  const dt = Math.min(0.1, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  gameClock.update();
  if (gameClockEl && gameClockEl.textContent !== gameClock.label) gameClockEl.textContent = gameClock.label;

  const worldScale = Math.pow(2, eventMap.getZoom() - NPC_MAP_ZOOM);
  const settled = now > zoomAnimationUntil;
  for (let i = walkers.length - 1; i >= 0; i--) {
    const view = walkers[i]!;
    const { walker, marker, ctx } = view;
    const npc = walker.npc;
    npc.worldScale = worldScale;
    walker.update(dt, gameClock);
    if (walker.done) {
      marker.remove();
      walkers.splice(i, 1);
      continue;
    }
    if (settled) marker.setLatLng(toLatLng(npc));

    const key = npc.frameKey;
    if (key !== view.lastFrame) {
      view.lastFrame = key;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.setTransform(npcDpr, 0, 0, npcDpr, 0, 0);
      npc.draw(ctx, npcAnchor);
      // People at home are hidden.
      const el = marker.getElement();
      if (el) el.style.visibility = npc.opacity > 0 ? "visible" : "hidden";
    }
  }

  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// "Take me there"

let guideWalker: RouteGuideWalker | null = null;

const routeGuide = new RouteGuide({
  map: eventMap,
  graph: () => walkGraph,
  toPoint: toMapPoint,
  toLatLng,
  onGuide: (points, target) => {
    guideWalker?.dismiss();
    guideWalker = null;
    if (!points || !target) return;
    // A guide in a bright cap and orange shirt, easy to follow.
    const look = randomNpcAppearance();
    look.hat = { style: "cap", color: "#e8c547" };
    look.top = { style: "tshirt", color: "#e8833a", accent: look.top.accent };
    guideWalker = new RouteGuideWalker(makeNpc(look), points, target.title);
    addWalker(guideWalker);
  },
});

// The login check comes first: the pin opened below shows Edit/Remove depending on it.
const eventsLoaded = Promise.all([refreshEvents(), refreshEditAccess()]).then(() => {
  // /?event=<id> (the Add Event page and the login page link here) opens that event's pin.
  const focusId = new URLSearchParams(location.search).get("event");
  if (focusId && eventsById.has(focusId)) showEventOnMap(focusId);
});
setInterval(() => {
  void refreshEvents();
  void refreshEditAccess();
}, EVENT_REFRESH_MS);
setInterval(updateLive, LIVE_CHECK_MS);

void startPeople();
