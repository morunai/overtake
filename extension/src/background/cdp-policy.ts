// Validation for raw CDP commands coming from agents. The extension is the
// authority: the MCP server validates too, but cannot be trusted to.

import { ErrorCode, OvertakeError, INPUT_METHODS } from '../../../shared/protocol.ts';
import { KNOWN_CDP_METHODS } from './cdp-known-methods.ts';
import { refusedPageUrl } from '../../../shared/local-url.ts';

const METHOD_RE = /^[A-Z][A-Za-z]{1,40}\.[a-z][A-Za-z]{1,60}$/;

/** Methods an agent may never call directly, with the reason surfaced to it. */
const DENY: Record<string, string> = {
  'Input.setIgnoreInputEvents': 'reserved for the Overtake input gate',
  'Input.setInterceptDrags': 'browser_drag handles native HTML5 drags; left on, it would swallow the user\'s own drags',
  'Network.getAllCookies': 'reads cookies for every site in the user profile',
  'Storage.getCookies': 'reads cookies for every site in the user profile',
  'Network.clearBrowserCookies': 'clears cookies for the whole user profile',
  'Network.clearBrowserCache': 'clears the whole profile cache',
  'Storage.clearCookies': 'clears cookies for the whole user profile',
  'Storage.setCookies': 'writes cookies at profile scope; use Network.setCookie for the page',
  'Runtime.disable': 'Overtake needs to know the page\'s script contexts to keep commands out of those of extensions',
  'HeapProfiler.addInspectedHeapObject': 'it hands objects of browser extensions to the page',
  'HeapProfiler.getObjectByHeapObjectId': 'it reaches objects of browser extensions',
  'Page.addCompilationCache': 'it replaces the compiled code of scripts',
  'Page.produceCompilationCache': 'it is only of use with Page.addCompilationCache',
  'Browser.close': 'closes the user\'s browser',
  'Browser.crash': 'crashes the user\'s browser',
  'Browser.crashGpuProcess': 'crashes the user\'s browser',
  'Target.createTarget': 'use browser_tabs (tabs are created inside the owned Space)',
  'Target.closeTarget': 'use browser_tabs to close agent-opened tabs',
  'Target.attachToBrowserTarget': 'browser-wide attachment is not allowed',
  'Target.exposeDevToolsProtocol': 'would expose CDP to page script',
  'Page.setDownloadBehavior': 'changes the profile-wide download setting',
  'Browser.setDownloadBehavior': 'changes the profile-wide download setting',
  'SystemInfo.getProcessInfo': 'not needed for page automation',
  'Network.setCookieControls': 'changes third-party cookie handling for the whole profile',
  'Storage.getTrustTokens': 'reads Private State Tokens for every site in the user profile',
  'Storage.clearTrustTokens': 'clears Private State Tokens at profile scope',
  'Storage.runBounceTrackingMitigations': 'deletes state for many sites in the user profile',
  'Browser.resetPermissions': 'resets site permissions for the whole user profile',
  'ServiceWorker.stopAllWorkers': 'stops service workers of every site in the user profile',
  'Browser.cancelDownload': 'cancels downloads anywhere in the user profile, including the user\'s own',
  'Browser.executeBrowserCommand': 'runs browser UI commands outside the tab',
  'Browser.getBrowserCommandLine': 'reveals how the user\'s browser was started',
  'Target.createBrowserContext': 'browser contexts are browser-wide; tabs are created inside the owned Space',
  'Target.disposeBrowserContext': 'browser contexts are browser-wide',
  'Target.getBrowserContexts': 'lists browser-wide contexts',
  'Target.sendMessageToTarget': 'it carries a command inside its params, which would skip every check here; use sessionId',
  'Target.setRemoteLocations': 'changes browser-wide network port forwarding',
  'Network.enableDeviceBoundSessions': 'changes device-bound session handling for the whole user profile',
  'Network.deleteDeviceBoundSession': 'deletes a device-bound session of any site in the user profile',
  'Memory.getBrowserSamplingProfile': 'samples memory of the whole browser, not the tab',
  'Tracing.requestMemoryDump': 'dumps the memory of every browser process, not the tab',
  'Cast.startDesktopMirroring': 'mirrors the user\'s whole desktop',
  // chrome.debugger does not expose these today; denied so a Chrome that does cannot turn off
  // certificate checks for the whole browser.
  'Security.setIgnoreCertificateErrors': 'turns off certificate checks for the whole browser',
  'Security.setOverrideCertificateErrors': 'lets the agent accept invalid certificates; the user decides on Chrome\'s warning page',
  'Security.handleCertificateError': 'accepts an invalid certificate; the user decides on Chrome\'s warning page',
  // In older Chrome versions only.
  'Browser.addPrivacySandboxEnrollmentOverride': 'changes Privacy Sandbox enrollment for the whole browser',
  'Browser.addPrivacySandboxCoordinatorKeyConfig': 'changes Privacy Sandbox keys for the whole user profile',
  'Network.setIPProtectionProxyBypassEnabled': 'changes IP Protection for the whole user profile',
  'Network.setRequestInterception': 'it is not stopped when the human takes over, so the human\'s requests would hang; use Fetch.enable',
};

/**
 * Domains denied as a whole, including methods Chrome adds later: everything in them acts on
 * the whole user profile or the browser, not on the carrier tab.
 */
const DENY_DOMAINS: Record<string, string> = {
  BackgroundService: 'it records, reads and clears background service events (push, sync, notifications, payments) for every site in the user profile',
  PWA: 'it installs, uninstalls and launches web apps across the user profile',
  Extensions: 'it reads and changes other extensions and their storage',
  Tethering: 'it opens browser-wide port bindings',
};

// Raw CDP runs on the carrier tab, but some methods take an origin, storage key or
// cookie domain as a parameter and act on that site's data anywhere in the profile.
// Those may only name the carrier tab's own site. Domains that are mostly about
// another origin's data allow only the methods listed here: anything else in them
// (including methods Chrome adds later) is denied.

type Params = Record<string, unknown>;
/** Checks one call against the tab's current URL; returns why it is denied, or null. */
type ScopeCheck = (p: Params, tab: URL) => string | null;

/** Methods with no origin parameter in otherwise scoped domains. */
const UNSCOPED = new Set([
  'Storage.getStorageKeyForFrame', 'Storage.getStorageKey', 'Storage.getRelatedWebsiteSets',
  'Storage.getAffectedUrlsForThirdPartyCookieMetadata', 'Storage.setInterestGroupTracking',
  'Storage.setInterestGroupAuctionTracking', 'Storage.setSharedStorageTracking', 'Storage.setAttributionReportingTracking',
  'IndexedDB.enable', 'IndexedDB.disable', 'DOMStorage.enable', 'DOMStorage.disable',
  'ServiceWorker.enable', 'ServiceWorker.disable', 'ServiceWorker.setForceUpdateOnPageLoad',
]);
const SCOPED_DOMAINS = new Set(['Storage', 'IndexedDB', 'CacheStorage', 'DOMStorage', 'ServiceWorker', 'FileSystem']);

function originOf(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

/** A serialized storage key is the origin with a trailing slash, then optional ^-separated partition parts. */
const storageKeyOrigin = (v: unknown) => (typeof v === 'string' ? originOf(v.split('^')[0]) : null);

const sameOrigin = (what: string, o: string | null, tab: URL) =>
  o === tab.origin ? null : `${what} must be the tab's own origin (${tab.origin})`;

const byOrigin = (key: string): ScopeCheck => (p, tab) => sameOrigin(key, originOf(p[key]), tab);
const byStorageKey = (key: string): ScopeCheck => (p, tab) => sameOrigin(key, storageKeyOrigin(p[key]), tab);

/** securityOrigin, storageKey or storageBucket.storageKey: every one given must be the tab's origin, and one is required. */
const byStorageId: ScopeCheck = (p, tab) => {
  const what = 'securityOrigin/storageKey/storageBucket';
  const given: (string | null)[] = [];
  // Chrome treats an empty securityOrigin or storageKey as omitted.
  if (p.securityOrigin !== undefined && p.securityOrigin !== '') given.push(originOf(p.securityOrigin));
  if (p.storageKey !== undefined && p.storageKey !== '') given.push(storageKeyOrigin(p.storageKey));
  if (p.storageBucket !== undefined) {
    const b = p.storageBucket;
    given.push(b && typeof b === 'object' ? storageKeyOrigin((b as Params).storageKey) : null);
  }
  if (!given.length) return `${what} must name the tab's own origin (${tab.origin})`;
  for (const o of given) { const r = sameOrigin(what, o, tab); if (r) return r; }
  return null;
};

/** DOMStorage takes the same ids inside storageId. */
const byDomStorageId: ScopeCheck = (p, tab) =>
  p.storageId && typeof p.storageId === 'object' ? byStorageId(p.storageId as Params, tab) : 'storageId must name the tab\'s own origin';

/** Cache ids are "<storage key or origin>|<cache name>". */
const byCacheId: ScopeCheck = (p, tab) => {
  const id = typeof p.cacheId === 'string' ? p.cacheId : '';
  const i = id.indexOf('|');
  return sameOrigin('cacheId', i > 0 ? storageKeyOrigin(id.slice(0, i)) : null, tab);
};

/**
 * A cookie url or domain must be the tab's own host. A parent domain is not accepted:
 * without the public suffix list, github.io and example.com look alike, and Chrome
 * accepts a host-only cookie on a public suffix through CDP.
 */
function cookieHost(what: string, host: string, tab: URL): string | null {
  // Canonicalize like Chrome does (IDN to punycode, case), so bücher.example matches xn--bcher-kva.example.
  let h = '';
  try { h = new URL(`http://${host.replace(/^\./, '')}/`).hostname; } catch { /* not a host */ }
  const t = tab.hostname.toLowerCase();
  return h && h === t ? null : `${what} must be the tab's own host (${t})`;
}

/** Cookie params (url and/or domain) must name the tab's host; one of them is required. */
function cookieTarget(c: unknown, tab: URL): string | null {
  if (!c || typeof c !== 'object') return 'cookie params must be an object';
  // Chrome treats an empty url or domain as omitted.
  const url = (c as Params).url === '' ? undefined : (c as Params).url;
  const domain = (c as Params).domain === '' ? undefined : (c as Params).domain;
  if (url === undefined && domain === undefined) return `a cookie url or domain is required and must be the tab's own site (${tab.hostname})`;
  if (url !== undefined) {
    let u: URL | null = null;
    try { u = typeof url === 'string' ? new URL(url) : null; } catch { /* invalid */ }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return 'a cookie url must be an http(s) URL of the tab\'s own site';
    const r = cookieHost('a cookie url', u.hostname, tab);
    if (r) return r;
  }
  if (domain !== undefined) return typeof domain === 'string' ? cookieHost('a cookie domain', domain, tab) : 'a cookie domain must be a string';
  return null;
}

const SCOPED: Record<string, ScopeCheck> = {
  'Network.setCookie': (p, tab) => cookieTarget(p, tab),
  'Network.setCookies': (p, tab) => {
    if (!Array.isArray(p.cookies) || !p.cookies.length) return 'cookies must be a non-empty array';
    for (const c of p.cookies) { const r = cookieTarget(c, tab); if (r) return r; }
    return null;
  },
  'Network.deleteCookies': (p, tab) => cookieTarget(p, tab),
  // With urls Chrome returns any site's cookies (HttpOnly included). Without, the page's and
  // every subframe's: checkCdpScope fills in the tab's own URL instead.
  'Network.getCookies': (p, tab) => {
    if (!Array.isArray(p.urls) || !p.urls.length) return 'urls must be a non-empty array';
    for (const u of p.urls) { const r = cookieTarget({ url: u }, tab); if (r) return r; }
    return null;
  },
  'Storage.clearDataForOrigin': byOrigin('origin'),
  'Storage.getUsageAndQuota': byOrigin('origin'),
  'Storage.overrideQuotaForOrigin': byOrigin('origin'),
  'Storage.trackCacheStorageForOrigin': byOrigin('origin'),
  'Storage.untrackCacheStorageForOrigin': byOrigin('origin'),
  'Storage.trackIndexedDBForOrigin': byOrigin('origin'),
  'Storage.untrackIndexedDBForOrigin': byOrigin('origin'),
  'Storage.clearDataForStorageKey': byStorageKey('storageKey'),
  'Storage.trackCacheStorageForStorageKey': byStorageKey('storageKey'),
  'Storage.untrackCacheStorageForStorageKey': byStorageKey('storageKey'),
  'Storage.trackIndexedDBForStorageKey': byStorageKey('storageKey'),
  'Storage.untrackIndexedDBForStorageKey': byStorageKey('storageKey'),
  'Storage.setStorageBucketTracking': byStorageKey('storageKey'),
  'Storage.deleteStorageBucket': (p, tab) => {
    const b = p.bucket;
    return sameOrigin('bucket.storageKey', b && typeof b === 'object' ? storageKeyOrigin((b as Params).storageKey) : null, tab);
  },
  'Storage.getInterestGroupDetails': byOrigin('ownerOrigin'),
  'Storage.getSharedStorageMetadata': byOrigin('ownerOrigin'),
  'Storage.getSharedStorageEntries': byOrigin('ownerOrigin'),
  'Storage.setSharedStorageEntry': byOrigin('ownerOrigin'),
  'Storage.deleteSharedStorageEntry': byOrigin('ownerOrigin'),
  'Storage.clearSharedStorageEntries': byOrigin('ownerOrigin'),
  'Storage.resetSharedStorageBudget': byOrigin('ownerOrigin'),
  'IndexedDB.clearObjectStore': byStorageId,
  'IndexedDB.deleteDatabase': byStorageId,
  'IndexedDB.deleteObjectStoreEntries': byStorageId,
  'IndexedDB.getMetadata': byStorageId,
  'IndexedDB.requestData': byStorageId,
  'IndexedDB.requestDatabase': byStorageId,
  'IndexedDB.requestDatabaseNames': byStorageId,
  'CacheStorage.requestCacheNames': byStorageId,
  'CacheStorage.deleteCache': byCacheId,
  'CacheStorage.deleteEntry': byCacheId,
  'CacheStorage.requestCachedResponse': byCacheId,
  'CacheStorage.requestEntries': byCacheId,
  'DOMStorage.clear': byDomStorageId,
  'DOMStorage.getDOMStorageItems': byDomStorageId,
  'DOMStorage.removeDOMStorageItem': byDomStorageId,
  'DOMStorage.setDOMStorageItem': byDomStorageId,
  'ServiceWorker.unregister': byOrigin('scopeURL'),
  'ServiceWorker.skipWaiting': byOrigin('scopeURL'),
  'ServiceWorker.startWorker': byOrigin('scopeURL'),
  'ServiceWorker.updateRegistration': byOrigin('scopeURL'),
  'ServiceWorker.deliverPushMessage': byOrigin('origin'),
  'ServiceWorker.dispatchSyncEvent': byOrigin('origin'),
  'ServiceWorker.dispatchPeriodicSyncEvent': byOrigin('origin'),
  'FileSystem.getDirectory': (p, tab) => {
    const loc = p.bucketFileSystemLocator;
    return sameOrigin('bucketFileSystemLocator.storageKey', loc && typeof loc === 'object' ? storageKeyOrigin((loc as Params).storageKey) : null, tab);
  },
  // Fetches with the cookies of whatever url it names, and is not subject to CORS.
  'Network.loadNetworkResource': byOrigin('url'),
  'Browser.grantPermissions': byOrigin('origin'),
  // embeddedOrigin is the permission's own origin when the page is embedded under origin.
  'Browser.setPermission': (p, tab) => sameOrigin('origin', originOf(p.origin), tab)
    ?? (p.embeddedOrigin === undefined ? null : sameOrigin('embeddedOrigin', originOf(p.embeddedOrigin), tab)),
};

/**
 * Second check for methods that name a site: the carrier tab's current URL must be an
 * http(s) page and every origin, storage key or cookie host in params must be its own.
 * Returns the params to send (Network.getCookies without urls gets the tab's URL).
 */
export function checkCdpScope(method: string, params: Params, tabUrl: string | undefined): Params {
  const check = SCOPED[method];
  if (!check) return params;
  let tab: URL | null = null;
  try { tab = tabUrl ? new URL(tabUrl) : null; } catch { /* not a URL */ }
  const web = !!tab && (tab.protocol === 'http:' || tab.protocol === 'https:');
  const out = web && method === 'Network.getCookies' && params.urls === undefined
    ? { ...params, urls: [tab!.href.split('#')[0]] }
    : params;
  const reason = web ? check(out, tab!) : 'the tab is not on an http(s) page, so it has no site of its own to act on';
  if (reason) {
    throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed: ${reason}. It acts on that site's data across the whole profile, not just this tab.`);
  }
  return out;
}

// Tracing.start runs on the carrier tab, but Chrome before it limited traces from extensions
// to the tab's own renderer also recorded the browser and GPU processes, so a trace could hold
// other tabs' URLs. Only the categories below are accepted (what browser_trace records, and the
// rest of what DevTools' Performance panel records about the page), and no option that records
// more: other processes' or the system's tracing, memory dumps, or a raw Perfetto config.

/** Categories an agent's trace may include. */
export const TRACE_CATEGORIES = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack', 'disabled-by-default-v8.cpu_profiler', 'v8.execute', 'v8',
  'blink.user_timing', 'blink.console', 'loading', 'latencyInfo',
];
const TRACE_CATEGORY_SET = new Set(TRACE_CATEGORIES);
const TRACE_KEYS = new Set(['categories', 'transferMode', 'streamFormat', 'streamCompression', 'bufferUsageReportingInterval', 'traceConfig', 'tracingBackend']);
const TRACE_CONFIG_KEYS = new Set(['recordMode', 'traceBufferSizeInKb', 'enableSampling', 'enableArgumentFilter', 'includedCategories', 'excludedCategories']);
const RECORD_MODES = new Set(['recordUntilFull', 'recordContinuously', 'recordAsMuchAsPossible']);

/** Checks a list of included categories (an array, or the old comma-separated string). A
 *  leading "-" excludes, which only narrows the trace. */
function traceCategories(v: unknown, what: string): string | null {
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : null;
  if (!list || list.some((c) => typeof c !== 'string')) return `${what} must be a list of category names`;
  const names = (list as string[]).flatMap((c) => c.split(',')).map((c) => c.trim()).filter(Boolean);
  const included = names.filter((c) => !c.startsWith('-'));
  if (!included.length) return `${what} must name at least one category`;
  const other = included.find((c) => !TRACE_CATEGORY_SET.has(c));
  return other === undefined ? null : `the category ${JSON.stringify(other.slice(0, 80))} is not accepted`;
}

function checkTraceStart(p: Params): string | null {
  for (const k of Object.keys(p)) if (!TRACE_KEYS.has(k)) return `${k} is not accepted`;
  if (p.tracingBackend !== undefined && p.tracingBackend !== 'chrome' && p.tracingBackend !== 'auto') return 'only the chrome tracing backend is accepted (the system backend traces the whole computer)';
  const c = p.traceConfig;
  if (c !== undefined && (c === null || typeof c !== 'object' || Array.isArray(c))) return 'traceConfig must be an object';
  const config = (c ?? {}) as Params;
  for (const k of Object.keys(config)) if (!TRACE_CONFIG_KEYS.has(k)) return `traceConfig.${k} is not accepted`;
  if (config.recordMode !== undefined && !RECORD_MODES.has(config.recordMode as string)) return 'traceConfig.recordMode must be recordUntilFull, recordContinuously or recordAsMuchAsPossible';
  for (const k of ['enableSampling', 'enableArgumentFilter']) {
    if (config[k] !== undefined && typeof config[k] !== 'boolean') return `traceConfig.${k} must be a boolean`;
  }
  if (config.traceBufferSizeInKb !== undefined && typeof config.traceBufferSizeInKb !== 'number') return 'traceConfig.traceBufferSizeInKb must be a number';
  if (config.excludedCategories !== undefined && (!Array.isArray(config.excludedCategories) || config.excludedCategories.some((x) => typeof x !== 'string'))) {
    return 'traceConfig.excludedCategories must be a list of category names';
  }
  // Without categories Chrome records its default set, which covers the browser process.
  if (config.includedCategories === undefined && p.categories === undefined) return 'traceConfig.includedCategories is required';
  for (const [v, what] of [[config.includedCategories, 'traceConfig.includedCategories'], [p.categories, 'categories']] as const) {
    if (v === undefined) continue;
    const r = traceCategories(v, what);
    if (r) return r;
  }
  return null;
}

export interface PolicyResult {
  input: boolean;
  /** Needs checkCdpScope with the tab's current URL right before it is sent. */
  scoped: boolean;
}

export function checkCdpMethod(method: unknown, params: unknown): PolicyResult {
  if (typeof method !== 'string' || !METHOD_RE.test(method)) {
    throw new OvertakeError(ErrorCode.BAD_REQUEST, `Invalid CDP method name: ${String(method).slice(0, 80)}`);
  }
  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    throw new OvertakeError(ErrorCode.BAD_REQUEST, 'CDP params must be an object.');
  }
  if (params && 'sessionId' in (params as object)) {
    throw new OvertakeError(ErrorCode.BAD_REQUEST, 'Pass sessionId as a separate argument, not inside params.');
  }
  const reason = DENY[method];
  if (reason) throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed: ${reason}.`);
  const domain = method.split('.')[0];
  if (Object.hasOwn(DENY_DOMAINS, domain)) {
    throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed: ${DENY_DOMAINS[domain]}.`);
  }
  const refused = method === 'Page.navigate' ? refusedPageUrl((params as Params | undefined)?.url) : null;
  if (refused) throw new OvertakeError(ErrorCode.BAD_REQUEST, refused);
  if (method === 'Tracing.start') {
    const r = checkTraceStart((params ?? {}) as Params);
    if (r) throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `Tracing.start is not allowed: ${r}. A trace may only record the page's own categories (${TRACE_CATEGORIES.join(', ')}), so that it holds nothing from other tabs or processes.`);
  }
  const scoped = Object.hasOwn(SCOPED, method);
  if (!scoped && !UNSCOPED.has(method) && SCOPED_DOMAINS.has(domain)) {
    throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed: it is not known to stay within the tab's own site.`);
  }
  // Last: a method this version has never reviewed (Chrome adds some every release) is refused,
  // so a profile-wide method added later cannot be reached until it is listed or denied here.
  if (!KNOWN_CDP_METHODS.has(method)) {
    throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not known to this Overtake version; update Overtake.`);
  }
  return { input: INPUT_METHODS.has(method), scoped };
}

export const DENIED_METHODS = Object.keys(DENY);
export const DENIED_DOMAINS = Object.keys(DENY_DOMAINS);
/** Methods the site-scope checks know about: each must also be in KNOWN_CDP_METHODS. */
export const SITE_CHECKED_METHODS = [...Object.keys(SCOPED), ...UNSCOPED];
