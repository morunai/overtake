import type { Server } from 'node:http';

export function startTestServer(port?: number, options?: { sitePort?: number }): Promise<Server>;
