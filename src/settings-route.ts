import { Router } from "express";
import { z } from "zod";
import type { Request } from "express";
import { currentUser, publicUser } from "./auth.ts";
import { isAdmin, publicEditingEnabled, requireAdmin, setPublicEditing } from "./settings.ts";

// GET /api/settings        -> { publicEditing, admin, canEdit, user } for the caller
// PUT /api/settings        -> admin only; body { "publicEditing": true | false }
//
// canEdit: the caller may add events (and change their own) right now. A visitor who isn't
// logged in gets false; the pages still offer Add/Edit/Remove and send them to the login page.

export const settingsRouter = Router();

function accessFor(req: Request) {
  const publicEditing = publicEditingEnabled();
  const admin = isAdmin(req);
  const user = currentUser(req);
  return { publicEditing, admin, canEdit: admin || (publicEditing && user !== null), user: publicUser(user) };
}

settingsRouter.get("/", (req, res) => {
  res.set("Cache-Control", "no-store").json(accessFor(req));
});

const updateSchema = z.object({ publicEditing: z.boolean() });

settingsRouter.put("/", requireAdmin, (req, res) => {
  const { publicEditing } = updateSchema.parse(req.body ?? {});
  setPublicEditing(publicEditing);
  res.json(accessFor(req));
});
