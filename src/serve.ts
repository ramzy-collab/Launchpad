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

// The look of Formelab's sign-in card (home.css), inline: these pages are served on app hosts too,
// where Formelab's stylesheets aren't. Light only, like the sign-in pages.
const PLAIN_CSS =
  "body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;box-sizing:border-box;background:#FAFAF8;background-image:radial-gradient(#E8E5DE 1px,transparent 1px);background-size:24px 24px;color:#111110;font:17px/1.55 system-ui,-apple-system,sans-serif}" +
  "main{box-sizing:border-box;width:100%;max-width:520px;background:#fff;border:1px solid #ECEAE4;border-radius:20px;box-shadow:0 1px 2px rgba(17,17,16,.05),0 12px 32px -16px rgba(17,17,16,.22);padding:clamp(28px,6vw,48px)}" +
  "h1{font-size:30px;line-height:1.15;letter-spacing:-.02em;margin:0 0 10px}p{color:#6E6D68;margin:0 0 14px}b{color:#111110}" +
  "button{font:inherit;font-weight:600;color:#5B4CF5;background:none;border:1.5px solid #ECEAE4;border-radius:12px;padding:10px 16px;margin-top:6px;cursor:pointer}" +
  "input{font:inherit;color:inherit;background:none;border:1.5px solid #ECEAE4;border-radius:12px;padding:8px 12px;max-width:100%;box-sizing:border-box;color-scheme:light dark}input:focus-visible,a:focus-visible,h3:focus-visible{outline:3px solid #5B4CF5;outline-offset:2px}" +
  "button:hover{border-color:#5B4CF5}button:focus-visible{outline:3px solid #5B4CF5;outline-offset:2px}" +
  "@media (prefers-color-scheme:dark){body{background:#161513;color:#F1EFEA;background-image:radial-gradient(#33312D 1px,transparent 1px)}main{background:#1F1E1B;border-color:#35332F}p{color:#B5B2AA}b,h1{color:#F1EFEA}a,button{color:#A89DFF}button,input{border-color:#3B3935}input:focus-visible,a:focus-visible,h3:focus-visible{outline-color:#A89DFF}button:hover,button:focus-visible{border-color:#A89DFF;outline-color:#A89DFF}}";

/** `extra` is HTML (already escaped) after the message. */
export function plainPage(status: number, title: string, message: string, extra = ""): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${PLAIN_CSS}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${extra}</main></body></html>`;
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
  const notYou = `<form method="post" action="/_platform/sign-out"><p>You're signed in as <b>${escapeHtml(user.email)}</b>.</p><button>Not you? Log out</button></form>`;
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
