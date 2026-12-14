import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  FastifyBaseLogger,
  FastifyError,
  FastifyInstance,
  RawServerDefault,
  RouteHandlerMethod,
} from 'fastify';
import i18next, { type i18n as I18nInstance, type Resource, type TFunction } from 'i18next';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Core language and fallback; language add-ons register additional codes (spec 07). */
export const FALLBACK_LOCALE = 'en';

/** Reads every <localesDir>/<lang>/*.json into an i18next resource bag (no HTTP backend). */
export function loadResources(localesDir: string): Resource {
  const resources: Resource = {};
  if (!existsSync(localesDir)) {
    return resources;
  }
  for (const langEntry of readdirSync(localesDir, { withFileTypes: true })) {
    if (!langEntry.isDirectory()) {
      continue;
    }
    const lang = langEntry.name.toLowerCase();
    const namespaces: Resource[string] = {};
    for (const fileEntry of readdirSync(join(localesDir, langEntry.name), {
      withFileTypes: true,
    })) {
      if (fileEntry.isFile() && fileEntry.name.endsWith('.json')) {
        const ns = fileEntry.name.slice(0, -'.json'.length);
        namespaces[ns] = JSON.parse(
          readFileSync(join(localesDir, langEntry.name, ns + '.json'), 'utf8'),
        ) as Resource[string][string];
      }
    }
    resources[lang] = namespaces;
  }
  return resources;
}

/**
 * Walks up from the module's directory until the moniki package.json is found.
 * Works unchanged in src/ (tsx, vitest) and in the compiled layout dist/server/server/.
 */
function findPackageRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string };
        if (pkg.name === 'moniki') {
          return dir;
        }
      } catch {
        // Unreadable or malformed package.json on the way up; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('package.json with name "moniki" not found in any parent directory');
    }
    dir = parent;
  }
}

/** Directory holding package.json; locales/, dist/ and addons/ hang off it
 * in every layout (src via tsx, dist/server/server via the compiled build). */
export const packageRoot = findPackageRoot(dirname(fileURLToPath(import.meta.url)));

const coreResources = loadResources(join(packageRoot, 'locales'));

const instance: I18nInstance = i18next.createInstance();

/** Language codes actually loaded from disk; resolveLocale only ever returns these. */
export const supportedLocales: readonly string[] = Object.keys(coreResources).sort();

// With resources passed inline and no backend plugin, i18next initializes
// synchronously; t is usable immediately after this call.
void instance.init({
  resources: coreResources,
  lng: FALLBACK_LOCALE,
  fallbackLng: FALLBACK_LOCALE,
  supportedLngs: [...supportedLocales],
  ns: Object.keys(coreResources[FALLBACK_LOCALE] ?? {}),
  defaultNS: 'common',
  interpolation: { escapeValue: false },
});

/** Returns a t function bound to the given locale (fallback: the core language). */
export function getT(locale: string = FALLBACK_LOCALE): TFunction {
  return instance.getFixedT(locale);
}

/** Splits an Accept-Language header into tags ordered by q value (stable for ties). */
function parseAcceptLanguage(header: string | undefined): string[] {
  if (!header) {
    return [];
  }
  const entries: { tag: string; q: number; order: number }[] = [];
  header.split(',').forEach((part, order) => {
    const segments = part.trim().split(';');
    const tag = (segments[0] ?? '').trim();
    if (!/^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(tag)) {
      return;
    }
    let q = 1;
    for (const segment of segments.slice(1)) {
      const match = /^q\s*=\s*([0-9]*\.?[0-9]+)$/i.exec(segment.trim());
      if (match?.[1] !== undefined) {
        q = Number.parseFloat(match[1]);
      }
    }
    if (q > 0) {
      entries.push({ tag, q, order });
    }
  });
  entries.sort((a, b) => b.q - a.q || a.order - b.order);
  return entries.map((entry) => entry.tag);
}

/** Maps a raw language tag to a supported locale (exact, then primary subtag) or null. */
function matchLocale(rawTag: string): string | null {
  const tag = rawTag.trim().toLowerCase().replace(/_/g, '-');
  if (tag.length === 0) {
    return null;
  }
  if (supportedLocales.includes(tag)) {
    return tag;
  }
  const primary = tag.split('-')[0] ?? '';
  return supportedLocales.includes(primary) ? primary : null;
}

/**
 * Picks the response language per spec 07: user setting first, then the
 * browser's Accept-Language header, then English. Only loaded languages are
 * ever returned; the user's locale arrives with the auth layer and is passed
 * in by callers once user settings exist.
 */
export function resolveLocale(userLocale?: string, acceptLanguage?: string): string {
  if (userLocale) {
    const matched = matchLocale(userLocale);
    if (matched) {
      return matched;
    }
  }
  for (const tag of parseAcceptLanguage(acceptLanguage)) {
    const matched = matchLocale(tag);
    if (matched) {
      return matched;
    }
  }
  return FALLBACK_LOCALE;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Translation function for the locale resolved for this request. */
    t: TFunction;
  }
}

/**
 * Wires i18n into the Fastify app: request.t resolved per request, a default
 * error handler answering { error: { code, message } } with a translated
 * message, and a 404 handler using errors:notFound. Callers that must answer
 * 404s differently (the web SPA fallback) pass their own handler.
 */
export interface I18nRegistrationOptions {
  notFoundHandler?: RouteHandlerMethod;
}

export function registerI18n<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  options: I18nRegistrationOptions = {},
): void {
  // Default is the core-language t; the onRequest hook overwrites it per request.
  app.decorateRequest('t', getT());

  app.addHook('onRequest', async (request) => {
    // No user session yet; once auth exists, pass the user's locale setting as first argument.
    request.t = getT(resolveLocale(undefined, request.headers['accept-language']));
  });

  app.setNotFoundHandler(
    options.notFoundHandler ??
      ((request, reply) => {
        reply
          .code(404)
          .send({ error: { code: 'not_found', message: request.t('errors:notFound') } });
      }),
  );

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const rawStatus = error.statusCode;
    const status =
      typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    let code = 'internal_error';
    let message = request.t('errors:internal');
    switch (status) {
      case 400:
        code = 'validation_error';
        message = request.t('errors:validation');
        break;
      case 401:
        code = 'unauthorized';
        message = request.t('errors:unauthorized');
        break;
      case 403:
        code = 'forbidden';
        message = request.t('errors:forbidden');
        break;
      case 404:
        code = 'not_found';
        message = request.t('errors:notFound');
        break;
    }
    if (status >= 500) {
      request.log.error(error, 'request failed');
    }
    reply.code(status).send({ error: { code, message } });
  });
}
