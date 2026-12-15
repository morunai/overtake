// After an auto-update the broker runs the new release while this MCP server keeps the code it
// started with (clients do not restart servers on their own). The broker still accepts this
// server's protocol, so nothing breaks; the agent is told once, in a tool result, to restart.
import { compareVersions } from '../shared/version.ts';

/** Returns a function that gives the notice the first time it sees a newer broker version,
 *  and null otherwise. */
export function updateNotice(own: string): (brokerVersion: string | null) => string | null {
  let told: string | null = null;
  return (brokerVersion) => {
    if (!brokerVersion || brokerVersion === told || compareVersions(brokerVersion, own) <= 0) return null;
    told = brokerVersion;
    return `Overtake was updated to ${brokerVersion}; restart this agent session to use the new tools.`;
  };
}
