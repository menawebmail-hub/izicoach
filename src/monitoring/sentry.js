import * as Sentry from "@sentry/react";
import { scrubEvent } from "./scrub.js";

// The DSN only identifies the project that receives events; it is meant to be public. Empty = reporting off.
const DSN = "https://d1d060702075c7172d06521c1440b998@o4512686854569984.ingest.de.sentry.io/4512686865055824";

export function startErrorReporting() {
  if (!DSN || !import.meta.env.PROD) return;
  Sentry.init({
    dsn: DSN,
    environment: window.location.hostname === "app.izicoach.app" ? "production" : "preview",
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    // No trail of clicks, console lines or requests: they can contain student data.
    beforeBreadcrumb: () => null,
    // Errors only: no usage sessions.
    integrations: (defaults) => defaults.filter((i) => i.name !== "BrowserSession"),
    beforeSend: scrubEvent,
  });
}
