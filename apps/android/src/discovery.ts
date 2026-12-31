/** JS bridge to the native DiscoveryModule, which finds the PC on the LAN. */
import { NativeModules } from 'react-native';

const { DiscoveryModule } = NativeModules;

/** The PC's current addresses, or an empty list if nothing answered in time. */
export async function discoverHosts(deviceId: string, port: number, timeoutMs = 1500): Promise<string[]> {
  if (!DiscoveryModule?.discover) return [];
  try {
    return (await DiscoveryModule.discover(deviceId, port, timeoutMs)) ?? [];
  } catch {
    return [];
  }
}
