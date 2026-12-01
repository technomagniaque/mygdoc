import { BaseWindow, IpcMainEvent, IpcMainInvokeEvent, dialog, ipcMain, net } from 'electron';
import {
  AppStateSnapshot,
  CustomService,
  DarkModeConfig,
  GoogleLoginUaMode,
  IPC_CHANNELS,
  OAuthCredentialsInput,
  ServiceKind,
} from '../shared/types';
import { getGoogleLoginUaMode, setGoogleLoginUaMode } from './session-config';
import { TabManager } from './tab-manager';
import { SettingsStore } from './settings-store';
import { GoogleAuthManager } from './google-auth';
import { DriveSyncService } from './drive-sync';
import { FileMapper } from './file-mapper';
import { checkForExtensionUpdateSilently } from './extension-manager';
import { MyGDocRemoteBridge, isAllowedRemoteUrl } from './remote-bridge';

export interface AppContext {
  win: BaseWindow;
  /** webContents.id de la vue hôte (barre latérale React) : seule autorisée sur les canaux d'administration. */
  hostWebContentsId: number;
  tabManager: TabManager;
  settingsStore: SettingsStore;
  authManager: GoogleAuthManager;
  driveSync: DriveSyncService;
  fileMapper: FileMapper;
  remoteBridge: MyGDocRemoteBridge;
  extensionStatus: { loaded: boolean; version?: string };
  broadcastState: () => void;
  openLocalFile: (filePath: string) => Promise<void>;
}

export function buildStateSnapshot(ctx: AppContext): AppStateSnapshot {
  const settings = ctx.settingsStore.get();
  const activeTab = ctx.tabManager.getActiveTab();
  const activeMapping = activeTab?.googleFileId
    ? ctx.fileMapper.findByGoogleFileId(activeTab.googleFileId)
    : undefined;
  const syncState = ctx.driveSync.getSyncState();

  return {
    tabs: ctx.tabManager.getTabs(),
    activeTabId: ctx.tabManager.getActiveTabId(),
    sidebarCollapsed: ctx.tabManager.getSidebarCollapsed(),
    customServices: settings.customServices,
    hasOAuthCredentials: ctx.authManager.hasCredentials(),
    loginUaMode: settings.loginUaMode,
    authRejected: ctx.tabManager.isAuthRejected(),
    remoteBridge: ctx.remoteBridge.getStatus(),
    syncStatus: {
      online: net.isOnline(),
      oauthConnected: ctx.authManager.isConnected(),
      extensionLoaded: ctx.extensionStatus.loaded,
      extensionVersion: ctx.extensionStatus.version,
      syncing: syncState.syncing,
      lastSyncAt: syncState.lastSyncAt,
      lastError: syncState.lastError,
      activeMapping,
    },
  };
}

type Handler = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;

/**
 * Défense en profondeur : chaque canal déclare qui peut l'appeler.
 * - 'host' : uniquement la vue hôte (paramètres, OAuth, pont, services…) ;
 * - 'tab'  : la vue hôte ou un onglet géré (raccourcis clavier du preload gdocs).
 * Un renderer compromis (onglet web) ne peut donc pas enregistrer d'identifiants OAuth,
 * activer le pont ni autoriser chrome_evaluate.
 */
function senderAllowed(ctx: AppContext, event: IpcMainEvent | IpcMainInvokeEvent, scope: 'host' | 'tab'): boolean {
  if (event.sender.id === ctx.hostWebContentsId) return true;
  return scope === 'tab' && ctx.tabManager.isManagedWebContents(event.sender);
}

function guard(ctx: AppContext, channel: string, scope: 'host' | 'tab', handler: Handler): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!senderAllowed(ctx, event, scope)) {
      throw new Error(`Canal IPC ${channel} refusé pour ce renderer (${event.senderFrame?.url || 'inconnu'}).`);
    }
    return handler(event, ...args);
  });
}

export function registerIpcHandlers(ctx: AppContext): void {
  guard(ctx, IPC_CHANNELS.STATE_GET, 'host', () => buildStateSnapshot(ctx));

  guard(
    ctx,
    IPC_CHANNELS.TAB_CREATE,
    'tab',
    (_e, opts: { url: string; title: string; kind: ServiceKind }) => {
      if (!opts || !isAllowedRemoteUrl(String(opts.url))) {
        throw new Error(`URL d'onglet refusée (http/https uniquement) : ${String(opts?.url)}`);
      }
      ctx.tabManager.createTab({
        url: opts.url,
        title: String(opts.title || opts.url),
        kind: opts.kind,
        activate: true,
      });
    }
  );

  guard(ctx, IPC_CHANNELS.TAB_ACTIVATE, 'host', (_e, tabId: string) => {
    ctx.tabManager.activateTab(tabId);
  });

  guard(ctx, IPC_CHANNELS.TAB_CLOSE, 'tab', (_e, tabId?: string) => {
    ctx.tabManager.closeTab(tabId);
  });

  guard(ctx, IPC_CHANNELS.TAB_NEXT, 'tab', () => {
    ctx.tabManager.activateNextTab();
  });

  guard(ctx, IPC_CHANNELS.TAB_RELOAD, 'host', (_e, tabId?: string) => {
    ctx.tabManager.reloadTab(tabId);
  });

  guard(ctx, IPC_CHANNELS.TAB_GO_BACK, 'host', () => {
    ctx.tabManager.goBackActive();
  });

  guard(ctx, IPC_CHANNELS.TAB_GO_FORWARD, 'host', () => {
    ctx.tabManager.goForwardActive();
  });

  guard(ctx, IPC_CHANNELS.SIDEBAR_TOGGLE, 'host', () => {
    const next = !ctx.tabManager.getSidebarCollapsed();
    ctx.tabManager.setSidebarCollapsed(next);
    ctx.settingsStore.setSidebarCollapsed(next);
  });

  guard(
    ctx,
    IPC_CHANNELS.DARKMODE_UPDATE,
    'host',
    (_e, tabId: string, config: Partial<DarkModeConfig>) => {
      ctx.tabManager.updateDarkMode(tabId, config);
    }
  );

  guard(ctx, IPC_CHANNELS.DARKMODE_TOGGLE_ACTIVE, 'tab', () => {
    ctx.tabManager.toggleDarkModeActive();
  });

  guard(
    ctx,
    IPC_CHANNELS.SERVICE_ADD_CUSTOM,
    'host',
    (_e, service: Omit<CustomService, 'id'>) => {
      ctx.settingsStore.addCustomService(service);
      ctx.broadcastState();
    }
  );

  guard(ctx, IPC_CHANNELS.SERVICE_REMOVE_CUSTOM, 'host', (_e, serviceId: string) => {
    ctx.settingsStore.removeCustomService(serviceId);
    ctx.broadcastState();
  });

  guard(ctx, IPC_CHANNELS.SYNC_FORCE_EXPORT, 'tab', async () => {
    const active = ctx.tabManager.getActiveTab();
    if (!active?.googleFileId) return false;
    return ctx.driveSync.exportToLocal(active.googleFileId, true);
  });

  guard(ctx, IPC_CHANNELS.SYNC_IMPORT_DIALOG, 'host', async () => {
    const result = await dialog.showOpenDialog(ctx.win, {
      title: 'Importer un document local vers Google Docs',
      properties: ['openFile'],
      filters: [
        {
          name: 'Documents compatibles',
          extensions: ['docx', 'doc', 'odt', 'rtf', 'txt', 'md'],
        },
      ],
    });

    if (!result.canceled && result.filePaths[0]) {
      await ctx.openLocalFile(result.filePaths[0]);
    }
  });

  guard(
    ctx,
    IPC_CHANNELS.OAUTH_SAVE_CREDENTIALS,
    'host',
    (_e, creds: OAuthCredentialsInput) => {
      ctx.authManager.saveClientCredentials(creds);
      ctx.broadcastState();
    }
  );

  guard(ctx, IPC_CHANNELS.OAUTH_CONNECT, 'host', async () => {
    try {
      await ctx.authManager.startInteractiveLogin();
      ctx.broadcastState();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  guard(ctx, IPC_CHANNELS.OAUTH_DISCONNECT, 'host', () => {
    ctx.authManager.disconnect();
    ctx.broadcastState();
  });

  guard(ctx, IPC_CHANNELS.EXTENSION_CHECK_UPDATE, 'host', async () => {
    const res = await checkForExtensionUpdateSilently();
    // Une version préparée pour le prochain démarrage n'est pas encore celle qui tourne.
    if (res.version && !res.pendingRestart) {
      ctx.extensionStatus.version = res.version;
      ctx.broadcastState();
    }
    return res;
  });

  guard(ctx, IPC_CHANNELS.APP_SET_MODAL_OPEN, 'host', (_e, open: boolean) => {
    ctx.tabManager.setModalOpen(open);
  });

  guard(ctx, IPC_CHANNELS.REMOTE_BRIDGE_SET_ENABLED, 'host', async (_e, enabled: boolean) => {
    // Seul un vrai booléen true active le pont (une valeur « vraie » quelconque ne suffit pas).
    const value = enabled === true;
    ctx.settingsStore.setRemoteBridgeEnabled(value);
    await ctx.remoteBridge.setEnabled(value);
    ctx.broadcastState();
  });

  guard(ctx, IPC_CHANNELS.REMOTE_BRIDGE_SET_PAUSED, 'host', (_e, paused: boolean) => {
    const value = paused === true;
    ctx.settingsStore.setRemoteBridgePaused(value);
    ctx.remoteBridge.setPaused(value);
    ctx.broadcastState();
  });

  guard(ctx, IPC_CHANNELS.REMOTE_BRIDGE_SET_ALLOW_EVALUATE, 'host', (_e, allow: boolean) => {
    const value = allow === true;
    ctx.settingsStore.setRemoteBridgeAllowEvaluate(value);
    ctx.remoteBridge.setAllowEvaluate(value);
    ctx.broadcastState();
  });

  ipcMain.on(IPC_CHANNELS.AUTH_GET_LOGIN_UA_MODE, (event) => {
    if (!senderAllowed(ctx, event, 'tab')) {
      event.returnValue = 'chrome-coherent';
      return;
    }
    event.returnValue = getGoogleLoginUaMode();
  });

  guard(
    ctx,
    IPC_CHANNELS.AUTH_SET_LOGIN_UA_MODE,
    'host',
    (_e, mode: GoogleLoginUaMode, retryDriveLogin = false) => {
      if (mode !== 'chrome-coherent' && mode !== 'firefox-login') {
        throw new Error(`Mode de connexion inconnu : ${String(mode)}`);
      }
      ctx.settingsStore.setLoginUaMode(mode);
      setGoogleLoginUaMode(mode);
      ctx.tabManager.refreshAllUserAgents();
      if (retryDriveLogin) {
        ctx.tabManager.retryGoogleDriveLogin();
      } else {
        ctx.broadcastState();
      }
    }
  );
}
