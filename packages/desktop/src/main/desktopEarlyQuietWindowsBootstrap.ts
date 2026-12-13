import { app, Notification } from "electron";
import { keepZaicodeWindowQuiet, zaicodeQuietWindows } from "./zaicodeQuietWindows.js";

// Test launches only: without the switch nothing here runs.
if (zaicodeQuietWindows()) {
  app.on("browser-window-created", (_event, win) => {
    keepZaicodeWindowQuiet(win);
  });
  app.on("web-contents-created", (_event, contents) => {
    // On Windows this one activates the window that holds the page.
    contents.focus = () => undefined;
  });
  Notification.prototype.show = () => undefined;
}
