// Types for platform.mjs (imported by doctor.ts and the e2e harness).
export declare const SUPPORTED_PLATFORMS: readonly string[];
export interface BrowserInfo {
  displayName: string;
  paths: Record<string, string[]>;
  nativeHosts: { darwin: string; linux: string };
  configHomeEnv?: string;
  /** Reads native hosts from a fixed per-user folder whatever --user-data-dir says. */
  ignoresUserDataDirHosts?: boolean;
}
export declare const BROWSERS: Record<'chrome' | 'brave' | 'edge' | 'chromium', BrowserInfo>;
export declare function browserInfo(browser?: string): BrowserInfo;
export declare function browserPath(browser?: string, os?: string, env?: Record<string, string | undefined>, exists?: (path: string) => boolean): string | null;
export declare function chromePath(os?: string): string | null;
export declare function chromeVersion(os?: string): string;
export declare function browserVersion(browser?: string, os?: string): string;
export interface BrowserRegistration { key: string; name: string; manifestPath: string; uninstall?: string }
export declare function browserRegistrations(os?: string, home?: string, env?: Record<string, string | undefined>, exists?: (path: string) => boolean): BrowserRegistration[];
export declare function registrationWarning(registrations: BrowserRegistration[]): string;
export declare function nativeHostsDir(os?: string, home?: string, env?: Record<string, string | undefined>, browser?: string): string;
export declare function sharesHostsWith(browser: string, os?: string, home?: string, env?: Record<string, string | undefined>): string[];
export declare function parseOptions(argv: string[], spec?: { values?: string[]; flags?: string[]; positionals?: number }): { options: Record<string, string>; flags: Set<string>; positionals: string[] };
export declare function claimIsolatedProfile(dir: string, browser: string): string;
export declare function isolatedProfileRefusal(browser: string, os?: string): string;
export interface UserDataDirLaunch { hostDir: string; env: Record<string, string>; args: string[] }
export declare function userDataDirLaunch(browser: string, userDataDir: string, os?: string): UserDataDirLaunch;
export declare const NODE_NEEDED: string;
export declare function nodeSupported(version?: string): boolean;
export declare function stableNodePath(execPath?: string, real?: (path: string) => string): string;
