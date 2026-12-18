/**
 * The Community web app, served by the server itself (same origin as the API,
 * which is what lets the session be a SameSite=Strict cookie).
 *
 * Files come from the built client (`config.local.webDist`); any other page
 * load is the app's own route and gets `index.html`. Paths are resolved inside
 * the build directory and nowhere else (no `..`, no symlinks out of it).
 * Responses carry headers that keep the app out of other sites' frames and
 * its addresses out of Referer headers.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** Paths that are the server's, never the app's: a miss there is the server's 404, not index.html. */
const SERVER_PREFIXES = ['/api/', '/auth/', '/ws', '/webhook/', '/openai/', '/uploads/', '/preview-proxy/', '/health', '/info'];

/** Headers every app response carries. */
export const WEB_APP_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/** The inline `<script>` bodies of an HTML page (those without `src`). */
export function inlineScripts(html: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1])) continue;
    out.push(match[2]);
  }
  return out;
}

/**
 * The page's Content-Security-Policy: scripts from this origin, plus exactly
 * the inline scripts the build put in `index.html` (by hash), so an injected
 * one never runs; no framing by other sites, no plugins, no <base> hijack.
 */
export function contentSecurityPolicy(indexHtml: string): string {
  const hashes = inlineScripts(indexHtml).map((body) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  return [
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(' ')}`.trim(),
  ].join('; ');
}

export interface WebClientOptions {
  /** The client build directory. */
  webDist: string;
}

/** The file under `root` that `urlPath` names, or null when it names none (or would leave `root`). */
export function resolveWebFile(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const candidate = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) return null;
  try {
    const real = fs.realpathSync(candidate);
    if (real !== root && !real.startsWith(root + path.sep)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** Whether the build at `webDist` is there to serve. */
export function webClientBuilt(webDist: string): boolean {
  return fs.existsSync(path.join(webDist, 'index.html'));
}

/**
 * Serve the app. Registered last, after every server route: it answers only
 * GET/HEAD requests nothing else did.
 */
export function registerWebClient(app: Hono<any>, options: WebClientOptions): void {
  const root = fs.existsSync(options.webDist) ? fs.realpathSync(options.webDist) : path.resolve(options.webDist);

  // The policy follows the build's index.html (re-read when a rebuild replaces it).
  let policy: { mtimeMs: number; csp: string } | null = null;
  const cspFor = (indexFile: string): string => {
    const mtimeMs = fs.statSync(indexFile).mtimeMs;
    if (!policy || policy.mtimeMs !== mtimeMs) policy = { mtimeMs, csp: contentSecurityPolicy(fs.readFileSync(indexFile, 'utf8')) };
    return policy.csp;
  };

  const serve = (file: string, cache: string) => {
    const body = fs.readFileSync(file);
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const index = resolveWebFile(root, '/index.html');
    return new Response(body, {
      status: 200,
      headers: {
        ...WEB_APP_HEADERS,
        ...(index ? { 'Content-Security-Policy': cspFor(index) } : {}),
        'Content-Type': type,
        'Content-Length': String(body.length),
        'Cache-Control': cache,
      },
    });
  };

  const handler = (urlPath: string): Response | null => {
    const lower = urlPath.toLowerCase();
    if (SERVER_PREFIXES.some((prefix) => lower === prefix.replace(/\/$/, '') || lower.startsWith(prefix))) return null;
    const file = urlPath === '/' ? null : resolveWebFile(root, urlPath);
    // Vite's hashed bundles never change under the same name.
    if (file) return serve(file, lower.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    // A file-like path that is not there is a 404, not the app (a missing bundle must not parse as HTML).
    if (path.posix.extname(urlPath) !== '') return null;
    const index = resolveWebFile(root, '/index.html');
    return index ? serve(index, 'no-cache') : null;
  };

  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    const response = handler(c.req.path);
    if (!response) return next();
    return response;
  });
}
