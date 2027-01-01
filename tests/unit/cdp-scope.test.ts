import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCdpMethod, checkCdpScope, DENIED_METHODS, DENIED_DOMAINS, SITE_CHECKED_METHODS } from '../../extension/src/background/cdp-policy.ts';
import { KNOWN_CDP_METHODS } from '../../extension/src/background/cdp-known-methods.ts';

const TAB = 'http://localhost:8790/checkout?x=1';
const OTHER = 'http://127.0.0.1:8790';
const denied = (e: Error & { code: string }) => e.code === 'CDP_METHOD_DENIED';

/** Runs both checks the extension runs, the second against the tab's URL. */
function run(method: string, params: Record<string, unknown>, tabUrl = TAB) {
  const p = checkCdpMethod(method, params);
  if (p.scoped) checkCdpScope(method, params, tabUrl);
  return p;
}

test('cdp scope: storage calls must name the tab\'s own origin (report A-1)', () => {
  assert.throws(() => run('Storage.clearDataForOrigin', { origin: OTHER, storageTypes: 'local_storage' }), denied);
  assert.throws(() => run('Storage.clearDataForOrigin', { origin: 'http://localhost:8791', storageTypes: 'all' }), denied, 'another port is another origin');
  assert.throws(() => run('Storage.clearDataForOrigin', { storageTypes: 'all' }), denied, 'a missing origin fails closed');
  assert.throws(() => run('Storage.clearDataForOrigin', { origin: 'not a url', storageTypes: 'all' }), denied);
  assert.doesNotThrow(() => run('Storage.clearDataForOrigin', { origin: 'http://localhost:8790', storageTypes: 'local_storage' }));
  assert.doesNotThrow(() => run('Storage.clearDataForOrigin', { origin: 'http://localhost:8790/', storageTypes: 'all' }));
  assert.throws(() => run('Storage.clearDataForStorageKey', { storageKey: `${OTHER}/`, storageTypes: 'all' }), denied);
  assert.doesNotThrow(() => run('Storage.clearDataForStorageKey', { storageKey: 'http://localhost:8790/', storageTypes: 'all' }));
  assert.doesNotThrow(() => run('Storage.clearDataForStorageKey', { storageKey: 'http://localhost:8790/^0https://top.example', storageTypes: 'all' }));
  assert.throws(() => run('Storage.deleteStorageBucket', { bucket: { storageKey: `${OTHER}/`, name: 'b' } }), denied);
  assert.throws(() => run('Storage.setSharedStorageEntry', { ownerOrigin: OTHER, key: 'k', value: 'v' }), denied);
  assert.throws(() => run('Storage.getUsageAndQuota', { origin: OTHER }), denied);
});

test('cdp scope: cookie writes, deletes and reads stay on the tab\'s host (report A-1)', () => {
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', url: `${OTHER}/` }), denied);
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: '127.0.0.1' }), denied);
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1' }), denied, 'neither url nor domain fails closed');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', url: 'http://localhost:8790/', domain: 'example.com' }), denied, 'both are checked');
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', url: 'http://localhost:9999/' }), 'cookies ignore the port');
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'localhost' }));
  assert.throws(() => run('Network.deleteCookies', { name: 'sid', url: 'http://localhost:8790/' }, `${OTHER}/`), denied, 'the report\'s cross-host delete');
  assert.throws(() => run('Network.deleteCookies', { name: 'sid' }), denied);
  assert.doesNotThrow(() => run('Network.deleteCookies', { name: 'sid', url: `${OTHER}/` }, `${OTHER}/`));
  assert.throws(() => run('Network.setCookies', { cookies: [{ name: 'a', value: '1', url: 'http://localhost/' }, { name: 'b', value: '2', url: `${OTHER}/` }] }), denied, 'every cookie is checked');
  assert.throws(() => run('Network.setCookies', { cookies: [] }), denied);
  assert.throws(() => run('Network.getCookies', { urls: ['http://localhost:8790/', 'https://bank.example/'] }), denied);
  assert.throws(() => run('Network.getCookies', { urls: 'http://localhost:8790/' }), denied);
  assert.doesNotThrow(() => run('Network.getCookies', {}), 'the page\'s own cookies');
  assert.doesNotThrow(() => run('Network.getCookies', { urls: ['http://localhost:8790/a', 'https://localhost/'] }));
});

test('cdp scope: cookie domains must be the tab\'s exact host, never a parent or public suffix', () => {
  const tab = 'https://shop.example.com/cart';
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'shop.example.com' }, tab));
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', domain: '.shop.example.com' }, tab));
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: '.example.com' }, tab), denied, 'parent');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'github.io' }, 'https://someone.github.io/'), denied, 'public suffix');
  assert.throws(() => run('Network.deleteCookies', { name: 'a', domain: 'github.io' }, 'https://someone.github.io/'), denied, 'public suffix');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: '.com' }, tab), denied);
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'ample.com' }, tab), denied, 'label boundary');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'other.example.com' }, tab), denied, 'sibling');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', url: 'https://example.com/' }, tab), denied, 'a url names one host');
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: '0.1' }, 'http://127.0.0.1/'), denied, 'IP hosts have no parent');
});

test('cdp scope: IndexedDB, CacheStorage and DOMStorage ids must be the tab\'s origin', () => {
  assert.throws(() => run('IndexedDB.deleteDatabase', { securityOrigin: OTHER, databaseName: 'db' }), denied);
  assert.throws(() => run('IndexedDB.deleteDatabase', { databaseName: 'db' }), denied);
  assert.throws(() => run('IndexedDB.deleteDatabase', { securityOrigin: 'http://localhost:8790', storageKey: `${OTHER}/`, databaseName: 'db' }), denied);
  assert.throws(() => run('IndexedDB.clearObjectStore', { storageBucket: { storageKey: `${OTHER}/` }, databaseName: 'db', objectStoreName: 's' }), denied);
  assert.doesNotThrow(() => run('IndexedDB.requestDatabaseNames', { storageKey: 'http://localhost:8790/' }));
  assert.throws(() => run('CacheStorage.deleteCache', { cacheId: `${OTHER}/|v1` }), denied);
  assert.throws(() => run('CacheStorage.deleteCache', { cacheId: 'v1' }), denied, 'an unparsable id fails closed');
  assert.doesNotThrow(() => run('CacheStorage.deleteCache', { cacheId: 'http://localhost:8790/|v1' }));
  assert.throws(() => run('CacheStorage.requestCacheNames', { securityOrigin: OTHER }), denied);
  assert.throws(() => run('DOMStorage.clear', { storageId: { securityOrigin: OTHER, isLocalStorage: true } }), denied);
  assert.throws(() => run('DOMStorage.setDOMStorageItem', { key: 'k', value: 'v' }), denied);
  // Chrome treats an empty securityOrigin or storageKey as omitted.
  assert.doesNotThrow(() => run('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: 'http://localhost:8790', storageKey: '', isLocalStorage: true } }));
  assert.doesNotThrow(() => run('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: '', storageKey: 'http://localhost:8790/', isLocalStorage: true } }));
  assert.throws(() => run('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: '', storageKey: '', isLocalStorage: true } }), denied);
  assert.throws(() => run('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: OTHER, storageKey: '', isLocalStorage: true } }), denied);
  assert.doesNotThrow(() => run('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: 'http://localhost:8790', isLocalStorage: true } }));
});

test('cdp scope: service workers and permissions are scoped; profile-wide calls are denied', () => {
  assert.throws(() => run('ServiceWorker.unregister', { scopeURL: `${OTHER}/` }), denied);
  assert.doesNotThrow(() => run('ServiceWorker.unregister', { scopeURL: 'http://localhost:8790/app/' }));
  assert.throws(() => run('Browser.grantPermissions', { permissions: ['geolocation'] }), denied, 'no origin means every origin');
  assert.throws(() => run('Browser.setPermission', { permission: { name: 'camera' }, setting: 'granted', origin: OTHER }), denied);
  for (const m of ['Network.setCookieControls', 'Storage.clearTrustTokens', 'Storage.runBounceTrackingMitigations', 'Browser.resetPermissions', 'ServiceWorker.stopAllWorkers']) {
    assert.throws(() => checkCdpMethod(m, {}), denied, m);
  }
});

test('cdp scope: unknown methods in storage domains fail closed; unscoped ones pass', () => {
  for (const m of ['Storage.someFutureClear', 'IndexedDB.futureWipe', 'CacheStorage.futureWipe', 'ServiceWorker.stopWorker', 'ServiceWorker.inspectWorker']) {
    assert.throws(() => checkCdpMethod(m, {}), denied, m);
  }
  for (const m of ['Storage.getStorageKeyForFrame', 'IndexedDB.enable', 'DOMStorage.enable', 'ServiceWorker.enable']) {
    assert.deepEqual(checkCdpMethod(m, {}), { input: false, scoped: false }, m);
  }
  assert.deepEqual(checkCdpMethod('Network.setCookie', {}), { input: false, scoped: true });
});

test('cdp scope: getCookies without urls reads only the tab\'s URL, not its subframes\' sites', () => {
  const sent = checkCdpScope('Network.getCookies', {}, 'http://localhost:8790/checkout?x=1#frag');
  assert.deepEqual(sent, { urls: ['http://localhost:8790/checkout?x=1'] });
  assert.throws(() => checkCdpScope('Network.getCookies', { urls: [] }, TAB), denied, 'an empty list is not the tab\'s default');
  const same = { urls: ['http://localhost:8790/'] };
  assert.equal(checkCdpScope('Network.getCookies', same, TAB), same, 'explicit own urls are sent as given');
  const other = { expression: '1' };
  assert.equal(checkCdpScope('Runtime.evaluate', other, undefined), other);
});

test('cdp scope: setPermission checks embeddedOrigin too', () => {
  const p = { permission: { name: 'camera' }, setting: 'granted', origin: 'http://localhost:8790' };
  assert.doesNotThrow(() => run('Browser.setPermission', p));
  assert.doesNotThrow(() => run('Browser.setPermission', { ...p, embeddedOrigin: 'http://localhost:8790' }));
  assert.throws(() => run('Browser.setPermission', { ...p, embeddedOrigin: OTHER }), denied);
  assert.throws(() => run('Browser.setPermission', { ...p, embeddedOrigin: 'not a url' }), denied);
});

test('cdp scope: cookie domains are canonicalized like Chrome (IDN, case)', () => {
  const tab = 'https://bücher.example/';
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'bücher.example' }, tab));
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', domain: '.XN--BCHER-KVA.example' }, tab));
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', url: 'https://BÜCHER.example/x' }, tab));
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'bucher.example' }, tab), denied);
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', domain: 'a b' }, tab), denied, 'not a host');
});

test('cdp scope: FileSystem.getDirectory names the tab\'s own storage key', () => {
  const loc = (storageKey: unknown) => ({ bucketFileSystemLocator: { storageKey, pathComponents: [] } });
  assert.throws(() => run('FileSystem.getDirectory', loc(`${OTHER}/`)), denied);
  assert.throws(() => run('FileSystem.getDirectory', {}), denied);
  assert.doesNotThrow(() => run('FileSystem.getDirectory', loc('http://localhost:8790/')));
  assert.throws(() => checkCdpMethod('FileSystem.futureWipe', {}), denied, 'the domain fails closed');
});

test('cdp scope: an empty cookie url or domain counts as omitted, as in Chrome', () => {
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', url: TAB, domain: '' }));
  assert.doesNotThrow(() => run('Network.setCookie', { name: 'a', value: '1', url: '', domain: 'localhost' }));
  assert.doesNotThrow(() => run('Network.deleteCookies', { name: 'a', url: TAB, domain: '' }));
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', url: '', domain: '' }), denied);
  assert.throws(() => run('Network.setCookie', { name: 'a', value: '1', url: `${OTHER}/`, domain: '' }), denied);
});

test('cdp scope: a tab without an http(s) page has no site to act on', () => {
  for (const url of [undefined, '', 'about:blank', 'chrome://newtab/', 'file:///tmp/a.html', 'data:text/html,x']) {
    assert.throws(() => checkCdpScope('Network.setCookie', { name: 'a', value: '1', url: 'http://localhost/' }, url), denied, String(url));
  }
  assert.doesNotThrow(() => checkCdpScope('Runtime.evaluate', { expression: '1' }, undefined), 'unscoped methods need no URL');
});

test('cdp scope: profile-wide background services, web apps and extensions are denied as whole domains', () => {
  for (const m of [
    'BackgroundService.clearEvents', 'BackgroundService.setRecording', 'BackgroundService.startObserving',
    'BackgroundService.stopObserving', 'BackgroundService.futureMethod',
    'PWA.uninstall', 'PWA.install', 'PWA.launch', 'PWA.getOsAppState',
    'Extensions.clearStorageItems', 'Extensions.getStorageItems', 'Extensions.uninstall',
    'Tethering.bind', 'Browser.cancelDownload',
  ]) {
    assert.throws(() => checkCdpMethod(m, { service: 'pushMessaging' }), denied, m);
  }
});

test('cdp scope: Network.loadNetworkResource may only load the tab\'s own origin', () => {
  assert.deepEqual(checkCdpMethod('Network.loadNetworkResource', {}), { input: false, scoped: true });
  const opts = { disableCache: false, includeCredentials: true };
  for (const url of [`${OTHER}/api/me`, 'http://localhost:8791/', 'https://localhost:8790/', 'file:///etc/passwd', 'data:text/plain,x', '', undefined, 42]) {
    assert.throws(() => run('Network.loadNetworkResource', { url, options: opts }), denied, String(url));
  }
  assert.throws(() => checkCdpScope('Network.loadNetworkResource', { url: 'http://localhost:8790/a', options: opts }, 'chrome://newtab/'), denied, 'a non-web tab has no site');
  assert.doesNotThrow(() => run('Network.loadNetworkResource', { url: 'http://localhost:8790/app.js.map', options: opts }));
  assert.doesNotThrow(() => run('Network.loadNetworkResource', { frameId: 'F', url: 'http://localhost:8790/?q=1#h', options: opts }));
});

test('cdp known methods: a method this version has not reviewed is denied', () => {
  assert.throws(() => run('Network.futureProfileWipe', {}), denied);
  assert.throws(() => run('Browser.futureThing', {}), denied);
  assert.throws(() => run('Runtime.futureThing', {}), (e: Error & { code: string }) => denied(e) && /not known to this Overtake version/.test(e.message));
  for (const m of ['Runtime.evaluate', 'Debugger.enable', 'Network.getResponseBody', 'Emulation.setDeviceMetricsOverride', 'Profiler.start', 'HeapProfiler.enable', 'Page.captureScreenshot']) {
    assert.doesNotThrow(() => run(m, {}), m);
  }
});

test('cdp known methods: every denied method stays denied', () => {
  assert.ok(DENIED_METHODS.length > 20);
  for (const m of DENIED_METHODS) assert.throws(() => run(m, {}), denied, m);
  for (const d of DENIED_DOMAINS) assert.throws(() => run(`${d}.anything`, {}), denied, d);
  // Each one reaches beyond the tab: taking one out of the deny list must fail here.
  for (const m of ['Browser.executeBrowserCommand', 'Browser.getBrowserCommandLine', 'Target.createBrowserContext', 'Target.disposeBrowserContext',
    'Target.getBrowserContexts', 'Target.sendMessageToTarget', 'Target.setRemoteLocations', 'Network.enableDeviceBoundSessions',
    'Network.deleteDeviceBoundSession', 'Memory.getBrowserSamplingProfile', 'Cast.startDesktopMirroring',
    'Browser.addPrivacySandboxEnrollmentOverride', 'Browser.addPrivacySandboxCoordinatorKeyConfig', 'Network.setIPProtectionProxyBypassEnabled',
    'Network.setRequestInterception', 'Security.setIgnoreCertificateErrors', 'Security.setOverrideCertificateErrors',
    'Security.handleCertificateError']) {
    assert.ok(DENIED_METHODS.includes(m), m);
  }
});

test('cdp policy: certificate overrides are denied; the user decides on Chrome\'s warning page', () => {
  for (const [m, p] of [['Security.setIgnoreCertificateErrors', { ignore: true }], ['Security.setOverrideCertificateErrors', { override: true }],
    ['Security.handleCertificateError', { eventId: 1, action: 'continue' }]] as const) {
    assert.throws(() => run(m, p), (e: Error & { code: string }) => denied(e) && /certificate/.test(e.message), m);
  }
  assert.doesNotThrow(() => run('Security.enable', {}));
});

test('cdp known methods: methods of older supported Chrome versions stay known', () => {
  // Dropped from the protocol after Chrome 125 (the minimum version), still there in it.
  for (const m of ['Network.setAcceptedEncodings', 'Audits.checkContrast', 'Page.getAdScriptId', 'Database.executeSQL']) {
    assert.doesNotThrow(() => run(m, {}), m);
  }
  assert.doesNotThrow(() => run('Storage.getInterestGroupDetails', { ownerOrigin: 'http://localhost:8790', name: 'g' }));
  assert.throws(() => run('Storage.getInterestGroupDetails', { ownerOrigin: OTHER, name: 'g' }), denied);
  // The site-scope lists would be dead entries if the method were refused as unknown.
  for (const m of SITE_CHECKED_METHODS) assert.ok(KNOWN_CDP_METHODS.has(m), `${m} has a site check but is not in cdp-known-methods.ts`);
});

/** CDP events the engine listens for: not commands, so not in the known set. */
const EVENTS = new Set([
  'Debugger.paused', 'Debugger.scriptParsed', 'Debugger.resumed', 'Fetch.requestPaused', 'Input.dragIntercepted', 'Log.entryAdded',
  'Network.loadingFailed', 'Network.loadingFinished', 'Network.requestServedFromCache', 'Network.requestWillBeSent',
  'Network.responseReceived', 'Page.downloadWillBegin', 'Page.fileChooserOpened', 'Page.frameNavigated',
  'Page.frameRequestedNavigation', 'Page.frameStartedNavigating', 'Page.frameStartedLoading', 'Page.javascriptDialogClosed', 'Page.javascriptDialogOpening',
  'Page.loadEventFired', 'Page.navigatedWithinDocument', 'Page.screencastFrame', 'Page.windowOpen', 'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown', 'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared', 'Target.attachedToTarget', 'Target.detachedFromTarget', 'Target.targetCreated',
  'Target.targetInfoChanged', 'Tracing.dataCollected',
  'Tracing.tracingComplete',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('cdp known methods: every command literal in the engine is in the known list (string literals only)', () => {
  const root = join(import.meta.dirname, '..', '..');
  const domains = new Set([...KNOWN_CDP_METHODS].map((m) => m.split('.')[0]));
  // The filter comes from the list itself, so pin the domains the engine depends on.
  for (const d of ['Runtime', 'Debugger', 'Profiler', 'HeapProfiler', 'Page', 'Network', 'Input', 'DOM', 'Emulation', 'Performance', 'Target', 'Fetch']) {
    assert.ok(domains.has(d), `${d} is missing from the known list`);
  }
  const files = [...sourceFiles(join(root, 'extension', 'src')), ...sourceFiles(join(root, 'mcp')), ...sourceFiles(join(root, 'shared'))]
    .filter((f) => !/cdp-known-methods\.ts$|cdp-policy\.ts$/.test(f));
  const seen = new Set<string>();
  /** Sent by the engine through the same check (the recorder drives its own headless Chrome). */
  const engine = new Set<string>();
  for (const f of files) {
    for (const m of readFileSync(f, 'utf8').matchAll(/['"`]([A-Z][A-Za-z]+\.[a-z][A-Za-z]+)['"`]/g)) {
      if (!domains.has(m[1].split('.')[0])) continue;
      seen.add(m[1]);
      if (f.startsWith(join(root, 'mcp')) && !f.endsWith('recorder.ts')) engine.add(m[1]);
    }
  }
  assert.ok(seen.size > 60, `found ${seen.size} CDP method literals`);
  for (const m of seen) {
    if (EVENTS.has(m)) assert.ok(!KNOWN_CDP_METHODS.has(m), `${m} is an event, not a command`);
    else assert.ok(KNOWN_CDP_METHODS.has(m), `${m} is sent by the engine but missing from cdp-known-methods.ts (or add it to EVENTS if it is an event)`);
  }
  for (const m of engine) if (!EVENTS.has(m)) assert.ok(!DENIED_METHODS.includes(m), `${m} is sent by the engine but denied`);
});

test('cdp policy: Page.navigate cannot open a local file', () => {
  for (const url of ['file:///etc/passwd', 'FILE:///tmp/a', 'view-source:file:///tmp/a', 'filesystem:file:///temporary/a']) {
    assert.throws(() => checkCdpMethod('Page.navigate', { url }), (e: Error & { code: string }) => e.code === 'BAD_REQUEST' && /not allowed/.test(e.message), url);
  }
  assert.doesNotThrow(() => checkCdpMethod('Page.navigate', { url: 'about:blank' }));
  assert.doesNotThrow(() => checkCdpMethod('Page.navigate', { url: TAB }));
});

test('cdp policy: Tracing.start records only the page\'s own categories', () => {
  // What browser_trace sends by default, and the capability probe.
  const ok = [
    { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8.execute', 'blink.user_timing', 'loading', 'latencyInfo'] } },
    { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: ['devtools.timeline'] } },
    { traceConfig: { recordMode: 'recordContinuously', includedCategories: ['-*', 'devtools.timeline,v8'], excludedCategories: ['v8'], enableSampling: true } },
    { categories: 'devtools.timeline,-*', tracingBackend: 'chrome', streamFormat: 'json' },
  ];
  for (const p of ok) assert.doesNotThrow(() => checkCdpMethod('Tracing.start', p), JSON.stringify(p));
  const wide = [
    {},
    { traceConfig: {} },
    { traceConfig: { includedCategories: ['*'] } },
    { traceConfig: { includedCategories: ['-*'] } },
    { traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-memory-infra'] } },
    { traceConfig: { includedCategories: ['devtools.timeline,navigation'] } },
    { traceConfig: { includedCategories: ['devtools.timeline'], memoryDumpConfig: { triggers: [] } } },
    { traceConfig: { includedCategories: ['devtools.timeline'], enableSystrace: true } },
    { traceConfig: { includedCategories: ['devtools.timeline'], recordMode: 'echoToConsole' } },
    { traceConfig: { includedCategories: ['devtools.timeline'], includedProcessIds: [1] } },
    { traceConfig: { includedCategories: ['devtools.timeline'] }, tracingBackend: 'system' },
    { traceConfig: { includedCategories: ['devtools.timeline'] }, perfettoConfig: 'AAAA' },
    { traceConfig: { includedCategories: ['devtools.timeline'] }, options: 'record-continuously' },
    { categories: 'devtools.timeline,ipc' },
    { traceConfig: 'devtools.timeline' },
  ];
  for (const p of wide) assert.throws(() => checkCdpMethod('Tracing.start', p), denied, JSON.stringify(p));
  assert.throws(() => checkCdpMethod('Tracing.requestMemoryDump', {}), denied);
  assert.doesNotThrow(() => checkCdpMethod('Tracing.end', {}));
});
