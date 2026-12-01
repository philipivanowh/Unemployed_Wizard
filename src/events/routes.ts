import { Router, type Request } from "express";
import { config } from "../config.ts";
import { HttpError } from "../errors.ts";
import { geocodeAddress } from "../geocode.ts";
import { findInstagramPost, isDuplicatePostError } from "../instagram.ts";
import { deleteUploads, eventImagesUpload, getUploadedImages, uploadUrl } from "../uploads.ts";
import { currentUser } from "../auth.ts";
import { isAdmin, requireEditAccess } from "../settings.ts";
import { parseScreenshotRoute } from "../screenshot-parse.ts";
import * as repo from "./repository.ts";
import { createEventSchema, listEventsQuerySchema, updateEventSchema } from "./validation.ts";

export const eventsRouter = Router();

/** Whether the request may edit or remove this event: admins any, users the ones they added. */
function canChange(req: Request, event: repo.EventRecord): boolean {
  if (isAdmin(req)) return true;
  const user = currentUser(req);
  return user !== null && event.ownerId !== null && event.ownerId === user.id;
}

function assertCanChange(req: Request, event: repo.EventRecord): void {
  if (!canChange(req, event)) throw new HttpError(403, "You can only edit or remove events you added.");
}

/** Shape returned to clients: filenames become URLs, and `editable` says whether the caller may
 *  edit or remove it. Who owns an event isn't shown. */
function serialize(event: repo.EventRecord, req: Request) {
  const { thumbnail, sourceScreenshot, pictures, ownerId: _ownerId, ...rest } = event;
  return {
    ...rest,
    thumbnailUrl: thumbnail ? uploadUrl(thumbnail) : null,
    sourceScreenshotUrl: sourceScreenshot ? uploadUrl(sourceScreenshot) : null,
    pictures: pictures.map((p) => ({ id: p.id, url: uploadUrl(p.filename) })),
    editable: canChange(req, event),
  };
}

function assertTimeOrder(startTime: string, endTime: string | null): void {
  if (endTime !== null && endTime <= startTime) {
    throw new HttpError(400, "Validation failed", [
      { path: "endTime", message: "endTime must be after startTime" },
    ]);
  }
}

/** latitude and longitude only make sense together. */
function assertCoordinatePair(latitude: number | null | undefined, longitude: number | null | undefined): void {
  if ((latitude === undefined) !== (longitude === undefined) || (latitude === null) !== (longitude === null)) {
    throw new HttpError(400, "Validation failed", [
      { path: "latitude", message: "Send latitude and longitude together" },
    ]);
  }
}

function eventId(req: Request): string {
  return String(req.params.id);
}

/**
 * Runs `fn`; if it throws, deletes the images uploaded in this request so
 * failed requests don't leave orphaned files behind.
 */
async function withUploadCleanup<T>(req: Request, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    await deleteUploads(getUploadedImages(req).all);
    throw err;
  }
}

// GET /api/events?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=50&offset=0
eventsRouter.get("/", (req, res) => {
  const query = listEventsQuerySchema.parse(req.query);
  const { events, total } = repo.listEvents(query);
  res.json({ events: events.map((e) => serialize(e, req)), total, limit: query.limit, offset: query.offset });
});

// GET /api/events/:id
eventsRouter.get("/:id", (req, res) => {
  const event = repo.getEvent(eventId(req));
  if (!event) throw new HttpError(404, "Event not found");
  res.json(serialize(event, req));
});

/** 409 for a post that was uploaded already, pointing at its event. */
function alreadyUploaded(url: string, eventId: string | null): HttpError {
  return new HttpError(409, "This Instagram post was already uploaded", { instagramPostUrl: url, eventId });
}

// POST /api/events/parse-screenshot  (multipart/form-data, `screenshot`: one image)
// Reads the event out of a screenshot and answers its fields, to fill in the Add event form.
// Nothing is saved: the form sends the screenshot again (as `sourceScreenshot`) when published.
eventsRouter.post("/parse-screenshot", requireEditAccess, ...parseScreenshotRoute);

// POST /api/events  (multipart/form-data or JSON)
// Optional `instagramAccount` + `instagramPostUrl` mark an event made from an Instagram post
// and add the post to that account's list of uploaded posts. Uploading the same post twice
// answers 409.
eventsRouter.post("/", requireEditAccess, eventImagesUpload, async (req, res) => {
  const event = await withUploadCleanup(req, async () => {
    const { latitude, longitude, instagramAccount, instagramPostUrl, ...input } = createEventSchema.parse(
      req.body ?? {},
    );
    assertCoordinatePair(latitude, longitude);
    assertTimeOrder(input.startTime, input.endTime ?? null);
    if (instagramPostUrl && !instagramAccount) {
      throw new HttpError(400, "Validation failed", [
        { path: "instagramAccount", message: "Send instagramAccount with instagramPostUrl" },
      ]);
    }
    // Checked before the address lookup, so a repeat costs nothing. The database
    // constraint below still catches two uploads of one post arriving at once.
    const uploaded = instagramPostUrl ? findInstagramPost(instagramPostUrl.shortcode) : null;
    if (uploaded) throw alreadyUploaded(uploaded.url, uploaded.eventId);

    // Use coordinates sent by the client, otherwise look the address up.
    const coords =
      latitude != null && longitude != null ? { latitude, longitude } : await geocodeAddress(input.address);
    const fields: repo.EventFields = {
      ...input,
      freeItems: input.freeItems ?? [],
      endTime: input.endTime ?? null,
      roomNumber: input.roomNumber ?? null,
      description: input.description ?? "",
      rsvpUrl: input.rsvpUrl ?? null,
      sourceUrl: input.sourceUrl ?? null,
      latitude: coords?.latitude ?? null,
      longitude: coords?.longitude ?? null,
    };

    const images = getUploadedImages(req);
    try {
      return repo.createEvent(
        fields,
        {
          thumbnail: images.thumbnail ?? null,
          pictures: images.pictures,
          sourceScreenshot: images.sourceScreenshot ?? null,
        },
        { instagramAccount: instagramAccount ?? null, instagramPost: instagramPostUrl ?? null },
        currentUser(req)?.id ?? null, // owned by whoever is logged in (the scraper isn't: admin key)
      );
    } catch (err) {
      if (instagramPostUrl && isDuplicatePostError(err)) {
        throw alreadyUploaded(instagramPostUrl.url, findInstagramPost(instagramPostUrl.shortcode)?.eventId ?? null);
      }
      throw err;
    }
  });
  res.status(201).location(`/api/events/${event.id}`).json(serialize(event, req));
});

// PATCH /api/events/:id  (multipart/form-data or JSON; all fields optional)
// - `thumbnail` file replaces the thumbnail; `removeThumbnail=true` clears it.
// - `pictures` files are appended; `removePictureIds` deletes existing ones.
// - `latitude`/`longitude` set the location; a new `address` without them is looked up again.
eventsRouter.patch("/:id", requireEditAccess, eventImagesUpload, async (req, res) => {
  const result = await withUploadCleanup(req, async () => {
    const { removePictureIds = [], removeThumbnail, removeSourceScreenshot, latitude, longitude, ...patch } =
      updateEventSchema.parse(req.body ?? {});
    assertCoordinatePair(latitude, longitude);
    const id = eventId(req);
    const existing = repo.getEvent(id);
    if (!existing) throw new HttpError(404, "Event not found");
    assertCanChange(req, existing);

    const unknownIds = removePictureIds.filter((pid) => !existing.pictures.some((p) => p.id === pid));
    if (unknownIds.length) {
      throw new HttpError(400, "Some pictures do not belong to this event", { unknownPictureIds: unknownIds });
    }

    const images = getUploadedImages(req);
    const pictureCount =
      existing.pictures.length - new Set(removePictureIds).size + images.pictures.length;
    if (pictureCount > config.maxPicturesPerEvent) {
      throw new HttpError(400, `An event can have at most ${config.maxPicturesPerEvent} pictures`);
    }

    assertTimeOrder(
      patch.startTime ?? existing.startTime,
      patch.endTime !== undefined ? patch.endTime : existing.endTime,
    );

    let location: Partial<Pick<repo.EventFields, "latitude" | "longitude">> = {};
    if (latitude !== undefined) {
      location = { latitude, longitude };
    } else if (patch.address !== undefined && patch.address !== existing.address) {
      const coords = await geocodeAddress(patch.address);
      location = { latitude: coords?.latitude ?? null, longitude: coords?.longitude ?? null };
    }

    return repo.updateEvent(id, { ...patch, ...location }, {
      thumbnail: images.thumbnail ?? (removeThumbnail ? null : undefined),
      sourceScreenshot: images.sourceScreenshot ?? (removeSourceScreenshot ? null : undefined),
      addPictures: images.pictures,
      removePictureIds,
    })!;
  });

  // Committed: now it's safe to remove files that are no longer referenced.
  await deleteUploads(result.orphanedFiles);
  res.json(serialize(result.event, req));
});

// DELETE /api/events/:id
eventsRouter.delete("/:id", requireEditAccess, async (req, res) => {
  const existing = repo.getEvent(eventId(req));
  if (!existing) throw new HttpError(404, "Event not found");
  assertCanChange(req, existing);
  const files = repo.deleteEvent(eventId(req));
  if (!files) throw new HttpError(404, "Event not found");
  await deleteUploads(files);
  res.status(204).end();
});

// DELETE /api/events/:id/pictures/:pictureId
eventsRouter.delete("/:id/pictures/:pictureId", requireEditAccess, async (req, res) => {
  const id = eventId(req);
  const pictureId = String(req.params.pictureId);
  const existing = repo.getEvent(id);
  if (!existing) throw new HttpError(404, "Event not found");
  assertCanChange(req, existing);
  if (!existing.pictures.some((p) => p.id === pictureId)) throw new HttpError(404, "Picture not found");

  const result = repo.updateEvent(id, {}, { removePictureIds: [pictureId] })!;
  await deleteUploads(result.orphanedFiles);
  res.json(serialize(result.event, req));
});
