import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// User-global CLI settings, kept alongside ~/.appliance/credentials.json.
// The loader tolerates unknown keys, such as those of earlier
// versions, by preserving them on read-modify-write.
export interface Settings {
  /** Default captured by newly created WSL VM specs. Existing VMs keep their
   *  persisted per-VM value. Missing/invalid values resolve to strict. */
  wslMode?: 'strict' | 'cooperative';
}

const SETTINGS_DIR = path.join(os.homedir(), '.appliance');
const SETTINGS_FILE = path.join(SETTINGS_DIR, 'settings.json');

export const WSL_COOPERATIVE_WARNING =
  'WARNING: WSL cooperative mode is bypassable: Runtime apps can ignore HTTP(S)_PROXY and use direct TCP, UDP (except DNS), or raw IP. DNS must go through the proxy (CONNECT by hostname); direct UDP 53 is dropped. Proxy-aware Runtime traffic is authenticated per app: each app gets only its granted hosts and TCP ports, and requests without a valid app credential are denied with 407.';

export function loadSettings(): Settings {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    const data = fs.readFileSync(SETTINGS_FILE, 'utf-8');
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === 'object') return parsed as Settings;
    return {};
  } catch {
    // Corrupt file shouldn't brick the CLI. Treat as empty; the
    // next save rewrites it cleanly.
    return {};
  }
}

export function saveSettings(settings: Settings): void {
  if (!fs.existsSync(SETTINGS_DIR)) {
    fs.mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

export function configuredWslMode(vm = 'appliance-runtime', home = os.homedir()): 'strict' | 'cooperative' {
  try {
    const spec = JSON.parse(fs.readFileSync(path.join(home, '.appliance', 'vm', vm, 'vm.json'), 'utf8')) as {
      wslMode?: unknown;
    };
    if (spec.wslMode === 'cooperative') return 'cooperative';
    if (spec.wslMode === 'strict') return 'strict';
  } catch {
    // A VM-less first grant uses the global default below.
  }
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.appliance', 'settings.json'), 'utf8')) as {
      wslMode?: unknown;
    };
    return settings.wslMode === 'cooperative' ? 'cooperative' : 'strict';
  } catch {
    return 'strict';
  }
}
