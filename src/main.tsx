import { createRoot } from "react-dom/client";
import { lazy, Suspense } from "react";
import "./startup";
import App from "./App";
import PageRecovery from "./PageRecovery";
import "./styles.css";
const ScreenCheck = lazy(() => import("./ScreenCheck"));
const screenCheck = new URLSearchParams(location.search).get("screen-check") === "1";

/**
 * The built page only downloads the stylesheet (see vite.config.ts) so that the opening screen in
 * index.html can be drawn before it arrives. Apply it here, and draw the app once it is in effect.
 */
function stylesApplied(): Promise<unknown> {
  const downloads = [...document.querySelectorAll<HTMLLinkElement>('link[rel="preload"][as="style"][data-app-styles]')];
  return Promise.all(downloads.map(download => new Promise<void>(resolve => {
    const sheet = document.createElement("link");
    sheet.rel = "stylesheet";
    if (download.crossOrigin !== null) sheet.crossOrigin = download.crossOrigin;
    sheet.addEventListener("load", () => resolve());
    // Without its styles the app is still better than a spinner that never ends.
    sheet.addEventListener("error", () => resolve());
    sheet.href = download.href;
    download.replaceWith(sheet);
  })));
}

void stylesApplied().then(() => createRoot(document.getElementById("root")!).render(
  <PageRecovery>{screenCheck
    ? <Suspense fallback={<p role="status">Opening screen check…</p>}><ScreenCheck /></Suspense>
    : <App />}</PageRecovery>,
));
