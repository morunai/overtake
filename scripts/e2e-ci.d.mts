// Types for e2e-ci.mjs (imported by tests/unit/e2e-shard.test.ts).
export declare function readTap(tap: string): { failed: string[]; passed: string[]; tests: number | null };
export declare function failedTests(tap: string): string[];
export declare function escapeCommand(s: string): string;
export declare function runFiles(files: string[], title: string): Promise<number>;
