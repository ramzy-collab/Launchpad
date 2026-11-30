import type { Env, User } from "./env";
import { extOf, contentTypeFor, isHtmlPath } from "./mime";
import { resolveSiteForPath, siteUrl, versionPrefix, type SiteRow } from "./sites";
import { appPwaTags } from "./pwa";
import { escapeHtml } from "./util";

/** The Answers link's markup; kept here (not imported from answers.ts) so the modules don't import each other. */
export const ANSWERS_LINK =
  `<a href="/answers" data-formelab-answers style="all:initial;position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:2147483647;` +
  `font:600 13px/1 system-ui,-apple-system,'Segoe UI',sans-serif;background:#5B4CF5;color:#fff;text-decoration:none;padding:9px 14px;border-radius:999px;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer">Answers</a>`;

export interface ServeOptions {
  /** Whether to add the Answers link to an HTML page, given its text (see answers.ts showAnswersLink). */
  answersLink?: (html: string) => Promise<boolean>;
}

const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

/** `extra` is HTML (already escaped) after the message. */
export function plainPage(status: number, title: string, message: string, extra = ""): Response {
  const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#222"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${extra}</body></html>`;
  return new Response(body, {
    status,
    headers: { ...BASE_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/** The page for any address with nothing behind it. */
export const notFoundPage = () => plainPage(404, "Not found", "There is nothing here.");

/**
 * Inserts <base href="/"> as the first child of <head> (or synthesizes one), followed by
 * the tags that let the app be installed on a device (see pwa.ts).
 */
async function injectHead(res: Response, env: Env, site: SiteRow, opts: ServeOptions): Promise<Response> {
  let text = await res.text();
  // The Answers link for the app's owner and editors, at the end of the page (see answers.ts).
  if (opts.answersLink && (await opts.answersLink(text))) {
    const end = text.search(/<\/body>(?![\s\S]*<\/body>)/i);
    text = end === -1 ? text + ANSWERS_LINK : text.slice(0, end) + ANSWERS_LINK + text.slice(end);
  }
  const tag = `<base href="/">` + (await appPwaTags(env, site, text));
  if (/<head[\s>]/i.test(text)) {
    return new HTMLRewriter()
      .on("head", {
        element(el) {
          el.prepend(tag, { html: true });
        },
      })
      .transform(new Response(text, res));
  }
  // No <head>: put one right after <html ...> or the doctype, or at the very start.
  const m = /<html[^>]*>/i.exec(text) ?? /<!doctype[^>]*>/i.exec(text);
  const at = m ? m.index + m[0].length : 0;
  return new Response(text.slice(0, at) + `<head>${tag}</head>` + text.slice(at), res);
}

function candidatesFor(rel: string, spa: boolean): string[] {
  if (rel === "" || rel.endsWith("/")) return [rel + "index.html"];
  if (extOf(rel)) return [rel];
  const c = [`${rel}/index.html`, `${rel}.html`, rel];
  if (spa) c.push("index.html");
  return c;
}

/** The page for someone who signed in but may not open the app. */
export function noAccessPage(site: SiteRow, user: User): Response {
  // Someone else's sign-in on a shared computer: a way out, to sign in as themselves.
  const notYou = `<form method="post" action="/_platform/sign-out"><p>You're signed in as <b>${escapeHtml(user.email)}</b>. <button>Not you? Log out</button></p></form>`;
  if (site.visibility === "all" && !user.active) {
    return plainPage(403, "Not yet", "This app is open to Formelab members, and your account is still on the waitlist. You'll be able to open it once you're let in, or if its owner shares it with you.", notYou);
  }
  return plainPage(403, "Access denied", "You don't have access to this app. Ask whoever sent it to you to add your email.", notYou);
}

/**
 * Serves a file of the app on its own host (<host_label>.APP_DOMAIN). Identity and the
 * visibility check have already happened; this does the file lookup.
 */
export async function serveAppFile(req: Request, env: Env, site: SiteRow, opts: ServeOptions = {}): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { ...BASE_HEADERS, allow: "GET, HEAD" } });
  }
  let path: string;
  try {
    path = decodeURIComponent(new URL(req.url).pathname);
  } catch {
    return plainPage(400, "Bad request", "The address is not valid.");
  }
  if (path.includes("\0") || path.split("/").includes("..")) return plainPage(400, "Bad request", "The address is not valid.");
  return serveFromSite(req, env, site, path.slice(1), opts);
}

/**
 * Old app addresses, <ns>.APP_DOMAIN/<mount>/<rest> (and <ns>.DOMAIN/...): a permanent redirect to
 * the app's own host, keeping <rest> and the query. Nothing is served here any more.
 */
export async function legacyAppRedirect(req: Request, env: Env, ns: string): Promise<Response> {
  const url = new URL(req.url);
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return plainPage(400, "Bad request", "The address is not valid.");
  }
  if (path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  if (/^\/_(api|platform|auth)(\/|$)/.test(path)) return plainPage(404, "Not found", "Apps have moved to their own addresses. Open the app again from Formelab.");
  const site = await resolveSiteForPath(env, ns, path);
  if (!site) return plainPage(404, "Not found", "There is no app at this address.");
  const rest = site.mount_path ? path.slice(site.mount_path.length + 1) || "/" : path;
  const encoded = rest.split("/").map(encodeURIComponent).join("/");
  return new Response(null, {
    status: 301,
    headers: { ...BASE_HEADERS, "cache-control": "public, max-age=3600", location: siteUrl(env, site, req.url).slice(0, -1) + encoded + url.search },
  });
}

async function serveFromSite(req: Request, env: Env, site: SiteRow, rel: string, opts: ServeOptions): Promise<Response> {
  const prefix = versionPrefix(site);
  for (const candidate of candidatesFor(rel, !!site.spa)) {
    const html = isHtmlPath(candidate);
    const obj = await env.BUCKET.get(prefix + candidate, { onlyIf: html ? undefined : req.headers });
    if (!obj) continue;
    const headers = new Headers(BASE_HEADERS);
    headers.set("content-type", contentTypeFor(candidate));
    if (html) {
      headers.set("cache-control", "no-cache");
    } else {
      // Shared caches may keep files of apps anyone can open; a restricted app's stay in the browser (audit A11).
      headers.set("cache-control", `${site.visibility === "all" || site.public_link ? "public" : "private"}, max-age=300`);
      headers.set("etag", obj.httpEtag);
    }
    if (!("body" in obj) || !obj.body) {
      // Conditional request matched (If-None-Match): not modified.
      return new Response(null, { status: 304, headers });
    }
    if (req.method === "HEAD") {
      headers.set("content-length", String(obj.size));
      return new Response(null, { status: 200, headers });
    }
    const res = new Response(obj.body, { status: 200, headers });
    return html ? injectHead(res, env, site, opts) : res;
  }
  return plainPage(404, "Not found", "This app has no file at this address.");
}
