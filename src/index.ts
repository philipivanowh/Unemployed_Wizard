import { createApp } from "./app.ts";
import { adminUsername, ensureAdminAccount, startUserCleanup } from "./auth.ts";
import { config } from "./config.ts";
import { startCoordinateBackfill } from "./events/coordinates.ts";
import { startScraperWorker } from "./scraper-worker.ts";
import { adminKey, adminKeySource, publicEditingEnabled } from "./settings.ts";

const generatedAdminPassword = await ensureAdminAccount();

createApp().listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
  console.log(`Visitors can ${publicEditingEnabled() ? "" : "NOT "}add, edit and remove events.`);
  if (adminKeySource === "env") {
    console.log("Admin: open any page with ?admin=<your ADMIN_KEY> to unlock the admin controls.");
  } else {
    console.log(`Admin: http://localhost:${config.port}/?admin=${encodeURIComponent(adminKey)}`);
  }
  if (generatedAdminPassword) {
    console.log(`Admin login created: username "${adminUsername}", password "${generatedAdminPassword}".`);
    console.log("  It won't be shown again. To choose your own, set ADMIN_PASSWORD and restart.");
  }
  startUserCleanup();
  startCoordinateBackfill();
  startScraperWorker(config.port);
});
