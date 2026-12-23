// What an agent can override on a page through CDP and the extension takes back while the human has
// control. The agent's engine applies it again, in this order, when control comes back.

/** Each command, and the one that undoes it. */
export const OVERRIDES: Record<string, [method: string, params: Record<string, unknown>]> = {
  'Emulation.setDeviceMetricsOverride': ['Emulation.clearDeviceMetricsOverride', {}],
  'Emulation.setUserAgentOverride': ['Emulation.setUserAgentOverride', { userAgent: '' }],
  'Emulation.setTouchEmulationEnabled': ['Emulation.setTouchEmulationEnabled', { enabled: false }],
  'Emulation.setEmulatedMedia': ['Emulation.setEmulatedMedia', { media: '', features: [] }],
  'Emulation.setGeolocationOverride': ['Emulation.clearGeolocationOverride', {}],
  'Emulation.setTimezoneOverride': ['Emulation.setTimezoneOverride', { timezoneId: '' }],
  'Emulation.setLocaleOverride': ['Emulation.setLocaleOverride', {}],
  'Emulation.setScriptExecutionDisabled': ['Emulation.setScriptExecutionDisabled', { value: false }],
  'Emulation.setCPUThrottlingRate': ['Emulation.setCPUThrottlingRate', { rate: 1 }],
  'Network.emulateNetworkConditions': ['Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
  'Network.setExtraHTTPHeaders': ['Network.setExtraHTTPHeaders', { headers: {} }],
  'Network.setBlockedURLs': ['Network.setBlockedURLs', { urls: [] }],
};

/** Other names Chrome has for the same settings. */
const ALIASES: Record<string, string> = {
  'Network.setUserAgentOverride': 'Emulation.setUserAgentOverride',
  'Page.setDeviceMetricsOverride': 'Emulation.setDeviceMetricsOverride',
  'Page.clearDeviceMetricsOverride': 'Emulation.clearDeviceMetricsOverride',
  'Page.setTouchEmulationEnabled': 'Emulation.setTouchEmulationEnabled',
  'Page.setGeolocationOverride': 'Emulation.setGeolocationOverride',
  'Page.clearGeolocationOverride': 'Emulation.clearGeolocationOverride',
};

const CLEARS: Record<string, string> = Object.fromEntries(Object.entries(OVERRIDES).filter(([set, [undo]]) => set !== undo).map(([set, [undo]]) => [undo, set]));

/** The override a command sets (its name in OVERRIDES), or takes back with a command of its own. */
export function overrideOf(method: string): { name: string; clears: boolean } | undefined {
  const known = ALIASES[method] ?? method;
  if (Object.hasOwn(OVERRIDES, known)) return { name: known, clears: false };
  return Object.hasOwn(CLEARS, known) ? { name: CLEARS[known], clears: true } : undefined;
}
