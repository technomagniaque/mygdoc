import * as fs from 'fs';
import { getSettingsFilePath } from './app-paths';
import { CustomService, GoogleLoginUaMode } from '../shared/types';

/**
 * Version du format de settings.json.
 * - 1 (implicite, champ absent) : pont distant activé par défaut.
 * - 2 : pont distant désactivé par défaut + réglage remoteBridgeAllowEvaluate.
 */
export const SETTINGS_VERSION = 2;

export interface AppSettings {
  settingsVersion: number;
  sidebarCollapsed: boolean;
  remoteBridgeEnabled: boolean;
  remoteBridgePaused: boolean;
  /** chrome_evaluate (JavaScript arbitraire dans la session Google) : refusé par défaut. */
  remoteBridgeAllowEvaluate: boolean;
  loginUaMode: GoogleLoginUaMode;
  customServices: CustomService[];
}

function defaultCustomServices(): CustomService[] {
  return [
    {
      id: 'gemini',
      name: 'Gemini',
      url: 'https://gemini.google.com',
      iconText: '✦',
    },
  ];
}

function defaultSettings(): AppSettings {
  return {
    settingsVersion: SETTINGS_VERSION,
    sidebarCollapsed: false,
    // Sécurité : le pont local donne le contrôle de la session Google connectée.
    remoteBridgeEnabled: false,
    remoteBridgePaused: false,
    remoteBridgeAllowEvaluate: false,
    loginUaMode: 'chrome-coherent',
    customServices: defaultCustomServices(),
  };
}

export function isHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeCustomServices(raw: unknown): CustomService[] {
  if (!Array.isArray(raw)) return defaultCustomServices();
  const out: CustomService[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const svc = item as Partial<CustomService>;
    if (typeof svc.id !== 'string' || typeof svc.name !== 'string' || !isHttpUrl(svc.url)) {
      console.warn('[mygdoc] Service personnalisé ignoré (entrée invalide dans settings.json) :', item);
      continue;
    }
    out.push({
      id: svc.id,
      name: svc.name,
      url: svc.url,
      iconText: typeof svc.iconText === 'string' ? svc.iconText : '🌐',
    });
  }
  return out;
}

/** Convertit le contenu brut de settings.json (toute version) en réglages valides. */
export function normalizeSettings(parsed: Partial<AppSettings>): AppSettings {
  const legacy = typeof parsed.settingsVersion !== 'number' || parsed.settingsVersion < 2;
  return {
    settingsVersion: SETTINGS_VERSION,
    sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
    // Format 1 : la valeur `true` enregistrée était le plus souvent l'ancien défaut,
    // pas un choix. On repart désactivé ; l'utilisateur le réactive dans les Paramètres.
    remoteBridgeEnabled: legacy ? false : parsed.remoteBridgeEnabled === true,
    remoteBridgePaused: Boolean(parsed.remoteBridgePaused),
    remoteBridgeAllowEvaluate: legacy ? false : parsed.remoteBridgeAllowEvaluate === true,
    loginUaMode: parsed.loginUaMode === 'firefox-login' ? 'firefox-login' : 'chrome-coherent',
    customServices: sanitizeCustomServices(parsed.customServices),
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private data: AppSettings;

  constructor(customPath?: string) {
    this.filePath = customPath || getSettingsFilePath();
    this.data = this.load();
  }

  private load(): AppSettings {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return defaultSettings();
      throw err;
    }
    try {
      return normalizeSettings(JSON.parse(raw) as Partial<AppSettings>);
    } catch (err) {
      // Fichier illisible : on le garde de côté au lieu de l'écraser à la prochaine sauvegarde
      // (il contient peut-être des services personnalisés à récupérer à la main).
      const backup = `${this.filePath}.corrompu-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(this.filePath, backup);
      console.error(
        `[mygdoc] settings.json invalide (${err instanceof Error ? err.message : String(err)}) ; copie conservée dans ${backup}, réglages par défaut utilisés.`
      );
      return defaultSettings();
    }
  }

  private save(): void {
    // Écriture atomique : un arrêt brutal ne laisse jamais un settings.json tronqué.
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  get(): AppSettings {
    return this.data;
  }

  setSidebarCollapsed(collapsed: boolean): void {
    this.data.sidebarCollapsed = collapsed;
    this.save();
  }

  setRemoteBridgeEnabled(enabled: boolean): void {
    this.data.remoteBridgeEnabled = enabled;
    this.save();
  }

  setRemoteBridgePaused(paused: boolean): void {
    this.data.remoteBridgePaused = paused;
    this.save();
  }

  setRemoteBridgeAllowEvaluate(allow: boolean): void {
    this.data.remoteBridgeAllowEvaluate = allow;
    this.save();
  }

  setLoginUaMode(mode: GoogleLoginUaMode): void {
    this.data.loginUaMode = mode;
    this.save();
  }

  addCustomService(service: Omit<CustomService, 'id'>): CustomService {
    if (!isHttpUrl(service.url)) {
      throw new Error(`URL de service refusée (http/https uniquement) : ${String(service.url)}`);
    }
    const created: CustomService = {
      name: String(service.name),
      url: service.url,
      iconText: typeof service.iconText === 'string' ? service.iconText : '🌐',
      id: `custom-${Date.now()}`,
    };
    this.data.customServices.push(created);
    this.save();
    return created;
  }

  removeCustomService(serviceId: string): void {
    this.data.customServices = this.data.customServices.filter((s) => s.id !== serviceId);
    this.save();
  }
}
