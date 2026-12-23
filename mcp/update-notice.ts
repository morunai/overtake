// After an auto-update the broker runs the new release while this MCP server keeps the code it
// started with. Behind the launcher (mcp/launcher.ts) the session moves on by itself; a server
// that the client started directly (a development install) tells the agent once, in a tool
// result, how to get the new one. The broker still accepts its protocol, so nothing breaks.
import { RECONNECT_HINT, compareVersions } from '../shared/version.ts';

/** Returns a function that gives the notice the first time it sees a newer broker version,
 *  and null otherwise. */
export function updateNotice(own: string): (brokerVersion: string | null) => string | null {
  let told: string | null = null;
  return (brokerVersion) => {
    if (!brokerVersion || brokerVersion === told || compareVersions(brokerVersion, own) <= 0) return null;
    told = brokerVersion;
    return `Overtake was updated to ${brokerVersion}; to use the new tools, ${RECONNECT_HINT}.`;
  };
}
