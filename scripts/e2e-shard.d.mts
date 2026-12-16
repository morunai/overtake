// Types for e2e-shard.mjs (imported by e2e-ci.mjs and tests/unit/e2e-shard.test.ts).
export declare const E2E_DIR: string;
export declare const WEIGHTS: Record<string, number>;
export declare function e2eFiles(dir?: string): string[];
export declare function assignShards(files: string[], total: number, weights?: Record<string, number>): string[][];
export declare function shardFiles(shard: number, total: number, files?: string[]): string[];
export declare function parseShard(shardText: unknown, totalText: unknown): { shard: number; total: number };
