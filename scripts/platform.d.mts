// Types for platform.mjs (imported by doctor.ts and the e2e harness).
export declare const SUPPORTED_PLATFORMS: readonly string[];
export declare function chromePath(os?: string): string | null;
export declare function chromeVersion(os?: string): string;
export declare function nativeHostsDir(os?: string, home?: string, env?: Record<string, string | undefined>): string;
export declare function stableNodePath(execPath?: string, real?: (path: string) => string): string;
