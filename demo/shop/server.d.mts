import type { Server } from 'node:http';
export function startShop(port?: number, host?: string): Promise<Server>;
export const BUGS: { id: string; title: string; how: string; expected: string; actual: string; cause: string }[];
