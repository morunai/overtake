// Messages between the service worker and the side panel.

import type { SpaceSummary } from '../../../shared/protocol.ts';
import type { PanelReport } from '../../../mcp/report.ts';

export type { PanelReport };

export interface NetRow {
  id: string;
  method: string;
  url: string; // sensitive query values masked
  type?: string;
  status?: number;
  statusText?: string;
  mime?: string;
  fromCache?: boolean;
  failed?: string;
  redirectedTo?: string;
  size?: number;
  startedAt: number; // ms epoch
  ms?: number;
  frame?: string; // child session id: request from an out-of-process iframe
}

export interface ConsoleRow {
  seq: number;
  at: number;
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  source?: string; // url:line
  kind: 'console' | 'exception' | 'browser';
}

export interface RecordingInfo {
  mode: 'live' | 'clean' | null;
  startedAt?: number;
  last?: { id?: string; dir?: string; seconds?: number; stoppedBy?: string; file?: string };
}

export interface PanelState {
  type: 'panel:state';
  tabId: number | null;
  windowId: number;
  space: (SpaceSummary & { recording?: 'live' | 'clean' | null }) | null;
  report: PanelReport | null;
  recording: RecordingInfo;
  net: NetRow[];
  console: ConsoleRow[];
  agentConnected: boolean;
}

export interface NetDetail {
  id: string;
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  requestHeaders?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  postData?: string;
  responseBody?: string;
  bodyNote?: string;
}

/** Panel to service worker. */
export type PanelRequest =
  | { type: 'watch'; windowId: number }
  | { type: 'detail'; tabId: number; id: string; body?: boolean }
  | { type: 'clear'; tabId: number; what: 'net' | 'console' }
  | { type: 'save-report'; tabId: number }
  | { type: 'stop-recording'; tabId: number };
