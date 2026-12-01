import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { RemoteBridgeStatus, ServiceKind, TabItem } from '../shared/types';
import {
  buildClickScript,
  buildFillFormScript,
  buildHighlightScript,
  buildHoverScript,
  buildNetworkPerfScript,
  buildReadPageScript,
  buildScrollScript,
  buildTypeScript,
  buildWaitForScript,
} from './remote-dom-scripts';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 17381;
const PORT_SCAN_RANGE = 9;
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_WHEN_PAUSED = new Set(['chrome_status', 'chrome_list_tabs']);
/** En-tête HTTP dédié qui porte le jeton de session du pont. */
export const BRIDGE_TOKEN_HEADER = 'x-mygdoc-token';
/** Délai par défaut d'un executeJavaScript lancé par le pont. */
export const DEFAULT_SCRIPT_TIMEOUT_MS = 12_000;
const WAIT_FOR_MAX_MS = 30_000;

/** Contenu du fichier de session (0600) lu par le client local. */
export interface BridgeSessionFile {
  target: 'mygdoc';
  port: number;
  token: string;
  header: string;
  pid: number;
  startedAt: string;
}

function clampNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Comparaison en temps constant (les deux côtés sont ramenés à un condensat de même longueur). */
export function tokensMatch(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || !provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Écrit le fichier de session de façon atomique, en 0600 dès sa création
 * (pas de fenêtre où le jeton serait lisible par un autre compte).
 */
export function writeSessionFile(filePath: string, data: BridgeSessionFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export interface BridgeTabSummary {
  id: string;
  title: string;
  url: string;
  kind: ServiceKind;
  active: boolean;
  googleFileId?: string;
  localPath?: string;
}

export interface BridgeTabAdapter {
  getAppVersion: () => string;
  getTabs: () => TabItem[];
  getActiveTabId: () => string;
  openOrNavigateTab: (opts: {
    url: string;
    tabId?: string;
    newTab?: boolean;
    active?: boolean;
    waitForLoad?: boolean;
    timeoutMs?: number;
  }) => Promise<BridgeTabSummary>;
  manageTab: (
    tabId: string | undefined,
    action: 'activate' | 'close' | 'reload' | 'go_back' | 'go_forward'
  ) => Promise<BridgeTabSummary>;
  executeScript: <T = unknown>(
    tabId: string | undefined,
    script: string,
    timeoutMs?: number
  ) => Promise<T>;
  captureScreenshot: (
    tabId: string | undefined,
    format: 'png' | 'jpeg'
  ) => Promise<{ tabId: string; url: string; title: string; base64: string }>;
  clickAt?: (
    tabId: string | undefined,
    x: number,
    y: number,
    doubleClick?: boolean
  ) => Promise<void>;
  insertTextNative?: (
    tabId: string | undefined,
    text: string,
    pressEnter?: boolean
  ) => Promise<void>;
  pressKeyNative?: (
    tabId: string | undefined,
    key: string,
    modifiers?: string[]
  ) => Promise<void>;
  getConsoleLogs: (tabId: string | undefined, limit?: number) => unknown[];
}

export function isAllowedRemoteUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface RemoteBridgeOptions {
  adapter: BridgeTabAdapter;
  basePort?: number;
  /** Désactivé par défaut : il faut passer `true` explicitement. */
  enabled?: boolean;
  paused?: boolean;
  /** chrome_evaluate (JavaScript arbitraire) : refusé sauf `true` explicite. */
  allowEvaluate?: boolean;
  /**
   * Fichier de session 0600 (port + jeton) lu par le client local.
   * `null` : ne rien écrire (tests). Par défaut : aucun fichier non plus,
   * main.ts passe le chemin XDG.
   */
  sessionFilePath?: string | null;
  onStatusChange?: () => void;
}

export class MyGDocRemoteBridge {
  private readonly adapter: BridgeTabAdapter;
  private readonly basePort: number;
  private readonly onStatusChange?: () => void;
  private server: http.Server | null = null;
  private listeningPort: number | null = null;
  private enabled: boolean;
  private paused: boolean;
  private allowEvaluate: boolean;
  private readonly sessionFilePath: string | null;
  private token = '';
  private controlledTabId: string | null = null;
  private lastAction?: string;
  private lastActionAt?: string;
  private lastError?: string;
  /** Démarrages et arrêts exécutés l'un après l'autre (voir serialize). */
  private lifecycle: Promise<void> = Promise.resolve();

  constructor(opts: RemoteBridgeOptions) {
    this.adapter = opts.adapter;
    this.basePort = opts.basePort || Number(process.env.MYGDOC_BRIDGE_PORT || DEFAULT_PORT);
    this.enabled = opts.enabled === true;
    this.paused = Boolean(opts.paused);
    this.allowEvaluate = opts.allowEvaluate === true;
    this.sessionFilePath = opts.sessionFilePath ?? null;
    this.onStatusChange = opts.onStatusChange;
  }

  getStatus(): RemoteBridgeStatus {
    return {
      enabled: this.enabled,
      paused: this.paused,
      allowEvaluate: this.allowEvaluate,
      listening: Boolean(this.server && this.listeningPort !== null),
      port: this.listeningPort,
      lastAction: this.lastAction,
      lastActionAt: this.lastActionAt,
      error: this.lastError,
    };
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (enabled) {
      await this.start();
    } else {
      await this.stop();
    }
    this.onStatusChange?.();
  }

  setAllowEvaluate(allow: boolean): void {
    this.allowEvaluate = allow;
    this.recordAction(allow ? 'chrome_evaluate autorisé' : 'chrome_evaluate interdit');
  }

  /** Jeton de la session en cours (vide si le pont n'écoute pas). Pour les tests. */
  getSessionToken(): string {
    return this.token;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.recordAction(paused ? 'Contrôle mis en pause' : 'Contrôle réactivé');
    this.onStatusChange?.();
  }

  private recordAction(summary: string): void {
    this.lastAction = summary;
    this.lastActionAt = new Date().toISOString();
    this.onStatusChange?.();
  }

  /**
   * Exécute les démarrages/arrêts l'un après l'autre. Sans cela, deux activations
   * rapprochées ouvraient deux serveurs (le premier n'était jamais fermé), et une
   * désactivation pendant le démarrage laissait le pont écouter alors qu'il était désactivé.
   */
  private serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.lifecycle.then(fn, fn);
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  start(): Promise<void> {
    return this.serialize(() => this.doStart());
  }

  stop(): Promise<void> {
    return this.serialize(() => this.doStop());
  }

  private async doStart(): Promise<void> {
    if (!this.enabled || this.server) return;

    this.lastError = undefined;
    const lastPort = this.basePort + PORT_SCAN_RANGE - 1;
    if (!Number.isInteger(this.basePort) || this.basePort < 1 || lastPort > 65535) {
      this.lastError = `Port de base du pont invalide (${String(this.basePort)}) : vérifiez MYGDOC_BRIDGE_PORT (1-${65535 - PORT_SCAN_RANGE + 1}).`;
      this.onStatusChange?.();
      return;
    }
    for (let offset = 0; offset < PORT_SCAN_RANGE; offset += 1) {
      const candidatePort = this.basePort + offset;
      try {
        // Nouveau jeton à chaque démarrage : un ancien fichier de session devient inutilisable.
        this.token = crypto.randomBytes(32).toString('base64url');
        await this.listenOnPort(candidatePort);
        this.listeningPort = candidatePort;
        if (this.sessionFilePath) {
          try {
            writeSessionFile(this.sessionFilePath, {
              target: 'mygdoc',
              port: candidatePort,
              token: this.token,
              header: BRIDGE_TOKEN_HEADER,
              pid: process.pid,
              startedAt: new Date().toISOString(),
            });
          } catch (err) {
            // Sans fichier de session, aucun client légitime ne peut s'authentifier :
            // on n'écoute pas pour rien et on signale l'erreur.
            this.lastError = `Fichier de session du pont impossible à écrire (${this.sessionFilePath}) : ${
              err instanceof Error ? err.message : String(err)
            }`;
            await this.doStop();
            return;
          }
        }
        this.onStatusChange?.();
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE') {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.onStatusChange?.();
          return;
        }
      }
    }

    this.token = '';
    this.lastError = `Aucun port libre trouvé (${this.basePort}-${this.basePort + PORT_SCAN_RANGE - 1})`;
    this.onStatusChange?.();
  }

  private async doStop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listeningPort = null;
    this.token = '';
    this.removeSessionFile();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      // Sans cela, close() attend la fin des connexions keep-alive des clients.
      srv.closeAllConnections();
    });
    this.onStatusChange?.();
  }

  private removeSessionFile(): void {
    if (!this.sessionFilePath) return;
    try {
      fs.unlinkSync(this.sessionFilePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.lastError = `Fichier de session du pont non retiré (${this.sessionFilePath}) : ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }
  }

  private listenOnPort(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      const onError = (err: Error) => {
        srv.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        this.server = srv;
        resolve();
      };

      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, HOST);
    });
  }

  private resolveTargetTabId(tabId?: unknown): string | undefined {
    const requested = typeof tabId === 'string' && tabId ? tabId : undefined;
    const tabs = this.adapter.getTabs();
    if (requested && tabs.some((t) => t.id === requested)) {
      this.controlledTabId = requested;
      return requested;
    }
    const activeId = this.adapter.getActiveTabId();
    if (activeId) {
      this.controlledTabId = activeId;
      return activeId;
    }
    return tabs[0]?.id;
  }

  private listTabSummaries(): BridgeTabSummary[] {
    const activeId = this.adapter.getActiveTabId();
    return this.adapter.getTabs().map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      kind: t.kind,
      active: t.id === activeId,
      googleFileId: t.googleFileId,
      localPath: t.localPath,
    }));
  }

  async handleRpc(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    if (this.paused && !ALLOWED_WHEN_PAUSED.has(method)) {
      return {
        ok: false,
        error:
          'Contrôle à distance en pause dans MyGDoc. Réactivez-le depuis la barre latérale ou les Paramètres.',
      };
    }

    try {
      const targetTabId = this.resolveTargetTabId(params.tabId);

      switch (method) {
        case 'chrome_status': {
          const tabs = this.listTabSummaries();
          return {
            ok: true,
            result: {
              target: 'mygdoc',
              version: this.adapter.getAppVersion(),
              connected: true,
              paused: this.paused,
              port: this.listeningPort,
              controlledTabId: this.controlledTabId || this.adapter.getActiveTabId(),
              windowCount: 1,
              tabCount: tabs.length,
              activeTab: tabs.find((t) => t.active) || null,
            },
          };
        }

        case 'chrome_list_tabs':
          return { ok: true, result: { tabs: this.listTabSummaries() } };

        case 'chrome_open_url': {
          const rawUrl = String(params.url || '').trim();
          if (!rawUrl || !isAllowedRemoteUrl(rawUrl)) {
            return {
              ok: false,
              error: 'URL invalide ou protocole non autorisé (http/https uniquement).',
            };
          }
          const opened = await this.adapter.openOrNavigateTab({
            url: rawUrl,
            tabId: typeof params.tabId === 'string' ? params.tabId : undefined,
            newTab: params.newTab !== false,
            active: params.active !== false,
            waitForLoad: params.waitForLoad !== false,
            timeoutMs: clampNumber(params.timeoutMs, 15_000, 500, 60_000),
          });
          this.controlledTabId = opened.id;
          let snapshot: unknown = null;
          let snapshotError: string | undefined;
          if (params.includeSnapshot !== false) {
            try {
              snapshot = await this.adapter.executeScript(
                opened.id,
                buildReadPageScript({ maxElements: 150 })
              );
            } catch (err) {
              // La page peut être encore en cours d'initialisation : l'URL est bien ouverte,
              // mais on dit au client pourquoi l'instantané manque au lieu de renvoyer null en silence.
              snapshotError = err instanceof Error ? err.message : String(err);
            }
          }
          this.recordAction(`chrome_open_url: ${rawUrl}`);
          return {
            ok: true,
            result: { ...opened, tabId: opened.id, snapshot, ...(snapshotError ? { snapshotError } : {}) },
          };
        }

        case 'chrome_read_page': {
          const snapshot = await this.adapter.executeScript(
            targetTabId,
            buildReadPageScript({
              maxElements: params.maxElements as number | undefined,
              maxTextLength: params.maxTextLength as number | undefined,
            })
          );
          this.recordAction(`chrome_read_page (${targetTabId || 'active'})`);
          return { ok: true, result: { tabId: targetTabId, ...(snapshot as object) } };
        }

        case 'chrome_click': {
          if (
            params.useCdp &&
            typeof params.x === 'number' &&
            typeof params.y === 'number' &&
            this.adapter.clickAt
          ) {
            await this.adapter.clickAt(
              targetTabId,
              params.x,
              params.y,
              Boolean(params.doubleClick)
            );
            this.recordAction(`chrome_click (${params.x},${params.y})`);
            return {
              ok: true,
              result: {
                tabId: targetTabId,
                clicked: true,
                coordinates: { x: params.x, y: params.y },
              },
            };
          }

          const clickRes = await this.adapter.executeScript<{
            clicked: boolean;
            name?: string;
            coordinates?: { x: number; y: number };
          }>(targetTabId, buildClickScript(params));

          if (params.useCdp && clickRes.coordinates && this.adapter.clickAt) {
            await this.adapter.clickAt(
              targetTabId,
              clickRes.coordinates.x,
              clickRes.coordinates.y,
              Boolean(params.doubleClick)
            );
          }
          this.recordAction(`chrome_click: ${clickRes.name || params.ref || params.selector || 'ok'}`);
          return { ok: true, result: { tabId: targetTabId, ...clickRes } };
        }

        case 'chrome_hover': {
          const hoverRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildHoverScript(params)
          );
          this.recordAction('chrome_hover');
          return { ok: true, result: { tabId: targetTabId, ...hoverRes } };
        }

        case 'chrome_highlight': {
          const hlRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildHighlightScript(params)
          );
          return { ok: true, result: { tabId: targetTabId, ...hlRes } };
        }

        case 'chrome_type': {
          const text = String(params.text ?? '');
          if (params.useCdp && !params.ref && !params.selector && this.adapter.insertTextNative) {
            await this.adapter.insertTextNative(targetTabId, text, Boolean(params.pressEnter));
            this.recordAction('chrome_type (CDP)');
            return { ok: true, result: { tabId: targetTabId, typed: true, mode: 'cdp' } };
          }
          const typeRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildTypeScript(params)
          );
          this.recordAction('chrome_type');
          return { ok: true, result: { tabId: targetTabId, ...typeRes } };
        }

        case 'chrome_fill_form': {
          const fields = Array.isArray(params.fields)
            ? (params.fields as Array<Record<string, unknown>>)
            : [];
          const fillRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildFillFormScript(fields)
          );
          this.recordAction(`chrome_fill_form (${fields.length})`);
          return { ok: true, result: { tabId: targetTabId, ...fillRes } };
        }

        case 'chrome_press_key': {
          const key = String(params.key || '');
          if (!key) return { ok: false, error: 'Le paramètre "key" est requis.' };
          const modifiers = Array.isArray(params.modifiers)
            ? params.modifiers.map(String)
            : undefined;
          if (this.adapter.pressKeyNative) {
            await this.adapter.pressKeyNative(targetTabId, key, modifiers);
          } else {
            await this.adapter.executeScript(
              targetTabId,
              `(() => {
                const el = document.activeElement || document.body;
                el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }));
                el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true }));
              })()`
            );
          }
          this.recordAction(`chrome_press_key: ${key}`);
          return { ok: true, result: { tabId: targetTabId, key } };
        }

        case 'chrome_scroll': {
          const scrollRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildScrollScript(params)
          );
          return { ok: true, result: { tabId: targetTabId, ...scrollRes } };
        }

        case 'chrome_wait_for': {
          // Le script attend au plus timeoutMs (borné à 30 s) : le délai de l'exécution
          // doit être plus long, sinon executeJavaScript échoue avant le script (bogue : 12 s fixes).
          const waitMs = clampNumber(params.timeoutMs, 10_000, 100, WAIT_FOR_MAX_MS);
          const waitRes = await this.adapter.executeScript<Record<string, unknown>>(
            targetTabId,
            buildWaitForScript({ ...params, timeoutMs: waitMs }),
            waitMs + 2_000
          );
          return { ok: true, result: { tabId: targetTabId, ...waitRes } };
        }

        case 'chrome_screenshot': {
          const format = params.format === 'jpeg' ? 'jpeg' : 'png';
          const shot = await this.adapter.captureScreenshot(targetTabId, format);
          this.recordAction(`chrome_screenshot (${format})`);
          return {
            ok: true,
            result: {
              ...shot,
              format,
            },
          };
        }

        case 'chrome_evaluate': {
          if (!this.allowEvaluate) {
            return {
              ok: false,
              error:
                "chrome_evaluate est désactivé dans MyGDoc (JavaScript arbitraire dans la session Google). Activez « Autoriser chrome_evaluate » dans les Paramètres si vous en avez vraiment besoin.",
            };
          }
          const expression = String(params.expression || params.script || '');
          if (!expression) return { ok: false, error: 'Le paramètre "expression" est requis.' };
          const value = await this.adapter.executeScript(targetTabId, expression);
          this.recordAction('chrome_evaluate');
          return { ok: true, result: { tabId: targetTabId, value } };
        }

        case 'chrome_get_console_logs': {
          const logs = this.adapter.getConsoleLogs(
            targetTabId,
            typeof params.limit === 'number' ? params.limit : 100
          );
          return { ok: true, result: { tabId: targetTabId, logs } };
        }

        case 'chrome_get_network_logs': {
          const perfRequests = await this.adapter.executeScript<unknown[]>(
            targetTabId,
            buildNetworkPerfScript(typeof params.limit === 'number' ? params.limit : 50)
          );
          return {
            ok: true,
            result: {
              tabId: targetTabId,
              performanceResources: perfRequests,
              cdpNetworkEvents: [],
            },
          };
        }

        case 'chrome_manage_tabs': {
          const rawAction = String(params.action || 'activate');
          const allowedActions = new Set([
            'activate',
            'close',
            'reload',
            'go_back',
            'go_forward',
          ]);
          if (!allowedActions.has(rawAction)) {
            return { ok: false, error: `Action d'onglet non supportée: ${rawAction}` };
          }
          const updated = await this.adapter.manageTab(
            targetTabId,
            rawAction as 'activate' | 'close' | 'reload' | 'go_back' | 'go_forward'
          );
          this.recordAction(`chrome_manage_tabs: ${rawAction}`);
          return { ok: true, result: updated };
        }

        default:
          return { ok: false, error: `Méthode RPC inconnue: ${method}` };
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Contrôles communs à toutes les routes. Renvoie un code HTTP et un message
   * si la requête doit être refusée, sinon null.
   *
   * - Host doit valoir exactement 127.0.0.1:<port> (bloque le DNS rebinding).
   * - Aucun en-tête Origin ni Sec-Fetch-Site (envoyés par tout navigateur, jamais par
   *   un client local Node/curl) : une page web ne peut pas joindre le pont.
   */
  private rejectUntrustedRequest(req: http.IncomingMessage): { status: number; error: string } | null {
    const expectedHost = `${HOST}:${this.listeningPort}`;
    if (req.headers.host !== expectedHost) {
      return { status: 403, error: `Hôte refusé (attendu : ${expectedHost}).` };
    }
    if (req.headers.origin !== undefined) {
      return { status: 403, error: 'Requête de navigateur refusée (en-tête Origin présent).' };
    }
    if (req.headers['sec-fetch-site'] !== undefined) {
      return { status: 403, error: 'Requête de navigateur refusée (en-tête Sec-Fetch-Site présent).' };
    }
    return null;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const sendJson = (status: number, payload: unknown) => {
      res.statusCode = status;
      res.end(JSON.stringify(payload));
    };

    const rejected = this.rejectUntrustedRequest(req);
    if (rejected) {
      // Ne pas lire le corps d'une requête refusée.
      res.setHeader('Connection', 'close');
      sendJson(rejected.status, { ok: false, error: rejected.error });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      // Route non authentifiée : seulement de quoi reconnaître l'application,
      // aucune information sur les onglets ouverts.
      sendJson(200, {
        ok: true,
        target: 'mygdoc',
        app: 'mygdoc',
        version: this.adapter.getAppVersion(),
        port: this.listeningPort,
        enabled: this.enabled,
        paused: this.paused,
        authHeader: BRIDGE_TOKEN_HEADER,
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/rpc') {
      const contentType = String(req.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (contentType !== 'application/json') {
        res.setHeader('Connection', 'close');
        sendJson(415, { ok: false, error: 'Content-Type: application/json requis.' });
        return;
      }

      const providedToken = req.headers[BRIDGE_TOKEN_HEADER];
      if (!tokensMatch(typeof providedToken === 'string' ? providedToken : undefined, this.token)) {
        res.setHeader('Connection', 'close');
        sendJson(401, {
          ok: false,
          error: `Jeton de session absent ou invalide (en-tête ${BRIDGE_TOKEN_HEADER}, voir le fichier de session de MyGDoc).`,
        });
        return;
      }

      let parsed: { method?: unknown; params?: unknown };
      try {
        const rawBody = await readJsonBody(req);
        parsed = JSON.parse(rawBody || '{}') as { method?: unknown; params?: unknown };
      } catch (err) {
        if (err instanceof PayloadTooLargeError) res.setHeader('Connection', 'close');
        sendJson(err instanceof PayloadTooLargeError ? 413 : 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (typeof parsed?.method !== 'string' || !parsed.method) {
        sendJson(400, { ok: false, error: 'Missing method' });
        return;
      }
      const params =
        parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
          ? (parsed.params as Record<string, unknown>)
          : {};
      const rpcRes = await this.handleRpc(parsed.method, params);
      sendJson(200, rpcRes);
      return;
    }

    sendJson(404, { ok: false, error: 'Not found' });
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Payload RPC trop volumineux (maximum ${MAX_BODY_BYTES} octets).`);
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new PayloadTooLargeError());
      return;
    }
    // Accumuler des Buffer puis décoder une seule fois : décoder morceau par morceau
    // coupe les caractères UTF-8 multioctets situés à la frontière de deux paquets.
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject(new PayloadTooLargeError());
        // Ne plus lire la suite ; la réponse 413 ferme la connexion.
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}
