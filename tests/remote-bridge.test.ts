import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BRIDGE_TOKEN_HEADER,
  BridgeTabAdapter,
  MyGDocRemoteBridge,
  isAllowedRemoteUrl,
  tokensMatch,
} from '../src/main/remote-bridge';
import { DEFAULT_DARK_MODE_CONFIG, TabItem } from '../src/shared/types';

function createMockAdapter(): BridgeTabAdapter {
  const tabs: TabItem[] = [
    {
      id: 'tab-1',
      title: 'Mon Document',
      url: 'https://docs.google.com/document/d/doc123/edit',
      kind: 'docs',
      pinned: false,
      googleFileId: 'doc123',
      darkMode: { ...DEFAULT_DARK_MODE_CONFIG },
    },
  ];
  let activeId = 'tab-1';

  return {
    getAppVersion: () => '1.0.0',
    getTabs: () => tabs.map((t) => ({ ...t })),
    getActiveTabId: () => activeId,
    async openOrNavigateTab(opts) {
      const id = opts.tabId || `tab-${tabs.length + 1}`;
      let existing = tabs.find((t) => t.id === id);
      if (!existing) {
        existing = {
          id,
          title: 'Nouvelle page',
          url: opts.url,
          kind: 'custom',
          darkMode: { ...DEFAULT_DARK_MODE_CONFIG },
        };
        tabs.push(existing);
      } else {
        existing.url = opts.url;
      }
      if (opts.active !== false) activeId = existing.id;
      return {
        id: existing.id,
        title: existing.title,
        url: existing.url,
        kind: existing.kind,
        active: existing.id === activeId,
      };
    },
    async manageTab(tabId, action) {
      const target = tabs.find((t) => t.id === (tabId || activeId)) || tabs[0];
      if (action === 'activate') activeId = target.id;
      return {
        id: target.id,
        title: target.title,
        url: target.url,
        kind: target.kind,
        active: target.id === activeId,
      };
    },
    async executeScript<T>(_tabId: string | undefined, script: string): Promise<T> {
      if (script.includes('data-agy-ref')) {
        return {
          title: 'Mon Document',
          url: 'https://docs.google.com/document/d/doc123/edit',
          elementCount: 1,
          elements: [{ ref: 'ref_1', tag: 'button', name: 'Partager' }],
        } as T;
      }
      if (script.includes('performance.getEntriesByType')) {
        return [{ name: 'https://docs.google.com/static.js', initiatorType: 'script', durationMs: 12, transferSize: 512 }] as T;
      }
      return { ok: true, evaluated: true } as T;
    },
    async captureScreenshot(tabId) {
      const target = tabs.find((t) => t.id === (tabId || activeId)) || tabs[0];
      return {
        tabId: target.id,
        url: target.url,
        title: target.title,
        base64: Buffer.from('fake-png-bytes').toString('base64'),
      };
    },
    getConsoleLogs() {
      return [{ level: 'info', message: 'ready', timestamp: '2026-11-15T18:00:00.000Z' }];
    },
  };
}

interface RawResponse {
  status: number;
  body: Record<string, unknown>;
}

function httpRaw(
  port: number,
  method: 'GET' | 'POST',
  pathUrl: string,
  opts: { body?: string; headers?: Record<string, string> } = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { ...(opts.headers || {}) };
    if (opts.body !== undefined) headers['Content-Length'] = Buffer.byteLength(opts.body);
    const req = http.request(
      { hostname: '127.0.0.1', port, path: pathUrl, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
        );
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** Client légitime : JSON + jeton de session. */
async function rpc(
  bridge: MyGDocRemoteBridge,
  payload: unknown
): Promise<Record<string, unknown>> {
  const res = await httpRaw(bridge.getStatus().port!, 'POST', '/rpc', {
    body: JSON.stringify(payload),
    headers: {
      'Content-Type': 'application/json',
      [BRIDGE_TOKEN_HEADER]: bridge.getSessionToken(),
    },
  });
  return res.body;
}

async function startBridge(
  extra: Partial<ConstructorParameters<typeof MyGDocRemoteBridge>[0]> = {}
): Promise<MyGDocRemoteBridge> {
  const bridge = new MyGDocRemoteBridge({
    adapter: createMockAdapter(),
    basePort: 19381,
    enabled: true,
    paused: false,
    ...extra,
  });
  await bridge.start();
  assert.equal(bridge.getStatus().listening, true, bridge.getStatus().error);
  return bridge;
}

test('isAllowedRemoteUrl autorise uniquement http et https', () => {
  assert.equal(isAllowedRemoteUrl('https://docs.google.com/document/d/123/edit'), true);
  assert.equal(isAllowedRemoteUrl('http://127.0.0.1:8080'), true);
  assert.equal(isAllowedRemoteUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedRemoteUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedRemoteUrl('not-a-url'), false);
});

test('tokensMatch compare en temps constant et refuse vide ou différent', () => {
  assert.equal(tokensMatch('abc', 'abc'), true);
  assert.equal(tokensMatch('abd', 'abc'), false);
  assert.equal(tokensMatch('abcd', 'abc'), false);
  assert.equal(tokensMatch('', 'abc'), false);
  assert.equal(tokensMatch(undefined, 'abc'), false);
  assert.equal(tokensMatch('abc', ''), false);
});

test('MyGDocRemoteBridge est désactivé par défaut', async () => {
  const bridge = new MyGDocRemoteBridge({ adapter: createMockAdapter(), basePort: 19381 });
  await bridge.start();
  try {
    assert.equal(bridge.getStatus().enabled, false);
    assert.equal(bridge.getStatus().listening, false);
    assert.equal(bridge.getStatus().allowEvaluate, false);
  } finally {
    await bridge.stop();
  }
});

test('MyGDocRemoteBridge expose /health, /rpc et respecte le mode pause', async () => {
  const bridge = await startBridge();
  const port = bridge.getStatus().port!;

  try {
    const health = await httpRaw(port, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.target, 'mygdoc');
    assert.equal(health.body.authHeader, BRIDGE_TOKEN_HEADER);
    // /health n'est pas authentifié : aucune information sur les onglets.
    assert.equal(health.body.tabCount, undefined);
    assert.equal(health.body.activeTabId, undefined);

    const tabsRes = await rpc(bridge, { method: 'chrome_list_tabs' });
    assert.equal(tabsRes.ok, true);
    assert.equal((tabsRes.result as { tabs: unknown[] }).tabs.length, 1);

    const readRes = await rpc(bridge, { method: 'chrome_read_page' });
    assert.equal(readRes.ok, true);
    assert.equal((readRes.result as { elementCount: number }).elementCount, 1);

    const shotRes = await rpc(bridge, { method: 'chrome_screenshot', params: { format: 'png' } });
    assert.equal(shotRes.ok, true);
    assert.equal(typeof (shotRes.result as { base64: string }).base64, 'string');

    const blockedUrlRes = await rpc(bridge, {
      method: 'chrome_open_url',
      params: { url: 'file:///etc/passwd' },
    });
    assert.equal(blockedUrlRes.ok, false);

    // Corps UTF-8 multioctet : décodé d'un seul bloc, sans caractère coupé.
    const unicode = await rpc(bridge, { method: 'chrome_type', params: { text: 'é'.repeat(40000) } });
    assert.equal(unicode.ok, true);

    // En pause : chrome_status autorisé, chrome_read_page refusé
    bridge.setPaused(true);
    const statusWhilePaused = await rpc(bridge, { method: 'chrome_status' });
    assert.equal(statusWhilePaused.ok, true);
    const readWhilePaused = await rpc(bridge, { method: 'chrome_read_page' });
    assert.equal(readWhilePaused.ok, false);
  } finally {
    await bridge.stop();
  }
});

test('MyGDocRemoteBridge refuse les requêtes sans jeton, avec un mauvais jeton ou un autre Content-Type', async () => {
  const bridge = await startBridge();
  const port = bridge.getStatus().port!;
  const body = JSON.stringify({ method: 'chrome_list_tabs' });
  try {
    const noToken = await httpRaw(port, 'POST', '/rpc', {
      body,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.body.ok, false);

    const badToken = await httpRaw(port, 'POST', '/rpc', {
      body,
      headers: { 'Content-Type': 'application/json', [BRIDGE_TOKEN_HEADER]: 'x'.repeat(43) },
    });
    assert.equal(badToken.status, 401);

    // Le jeton dans Authorization (format du démon Brave) n'est pas accepté : en-tête dédié.
    const bearer = await httpRaw(port, 'POST', '/rpc', {
      body,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.getSessionToken()}`,
      },
    });
    assert.equal(bearer.status, 401);

    // Requête « simple » qu'une page web peut envoyer sans pré-vol CORS.
    for (const ctype of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await httpRaw(port, 'POST', '/rpc', {
        body,
        headers: { 'Content-Type': ctype, [BRIDGE_TOKEN_HEADER]: bridge.getSessionToken() },
      });
      assert.equal(res.status, 415, ctype);
    }
    const noCtype = await httpRaw(port, 'POST', '/rpc', {
      body,
      headers: { [BRIDGE_TOKEN_HEADER]: bridge.getSessionToken() },
    });
    assert.equal(noCtype.status, 415);
  } finally {
    await bridge.stop();
  }
});

test('MyGDocRemoteBridge refuse Origin, Sec-Fetch-Site et un Host étranger (navigateur, DNS rebinding)', async () => {
  const bridge = await startBridge();
  const port = bridge.getStatus().port!;
  const body = JSON.stringify({ method: 'chrome_list_tabs' });
  const good = { 'Content-Type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridge.getSessionToken() };
  try {
    for (const origin of ['https://evil.example', 'null', `http://127.0.0.1:${port}`]) {
      const res = await httpRaw(port, 'POST', '/rpc', { body, headers: { ...good, Origin: origin } });
      assert.equal(res.status, 403, origin);
    }
    const secFetch = await httpRaw(port, 'POST', '/rpc', {
      body,
      headers: { ...good, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(secFetch.status, 403);

    for (const host of ['evil.example', `evil.example:${port}`, `localhost:${port}`, '127.0.0.1']) {
      const res = await httpRaw(port, 'POST', '/rpc', { body, headers: { ...good, Host: host } });
      assert.equal(res.status, 403, host);
      const health = await httpRaw(port, 'GET', '/health', { headers: { Host: host } });
      assert.equal(health.status, 403, `health ${host}`);
    }
    const healthOrigin = await httpRaw(port, 'GET', '/health', {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(healthOrigin.status, 403);

    // Contrôle : la même requête sans en-tête de navigateur passe.
    const ok = await httpRaw(port, 'POST', '/rpc', { body, headers: good });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
  } finally {
    await bridge.stop();
  }
});

test('chrome_evaluate est refusé par défaut et accepté seulement après réglage explicite', async () => {
  const bridge = await startBridge();
  try {
    const refused = await rpc(bridge, { method: 'chrome_evaluate', params: { expression: '1+1' } });
    assert.equal(refused.ok, false);
    assert.match(String(refused.error), /désactivé/);

    bridge.setAllowEvaluate(true);
    const allowed = await rpc(bridge, { method: 'chrome_evaluate', params: { expression: '1+1' } });
    assert.equal(allowed.ok, true);

    bridge.setAllowEvaluate(false);
    const refusedAgain = await rpc(bridge, { method: 'chrome_evaluate', params: { expression: '1+1' } });
    assert.equal(refusedAgain.ok, false);
  } finally {
    await bridge.stop();
  }
});

test('Le fichier de session est créé en 0600, change de jeton à chaque démarrage et disparaît à l’arrêt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mygdoc-bridge-test-'));
  const sessionFile = path.join(tmpDir, 'remote-bridge.json');
  try {
    const bridge = await startBridge({ sessionFilePath: sessionFile });
    const first = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);
    assert.equal(first.target, 'mygdoc');
    assert.equal(first.port, bridge.getStatus().port);
    assert.equal(first.header, BRIDGE_TOKEN_HEADER);
    assert.equal(first.token, bridge.getSessionToken());
    assert.ok(first.token.length >= 40);

    // Le client lit le fichier et s'authentifie avec.
    const viaFile = await httpRaw(first.port, 'POST', '/rpc', {
      body: JSON.stringify({ method: 'chrome_status' }),
      headers: { 'Content-Type': 'application/json', [first.header]: first.token },
    });
    assert.equal(viaFile.body.ok, true);

    await bridge.stop();
    assert.equal(fs.existsSync(sessionFile), false);

    await bridge.start();
    const second = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.notEqual(second.token, first.token);

    // L'ancien jeton ne vaut plus rien.
    const stale = await httpRaw(second.port, 'POST', '/rpc', {
      body: JSON.stringify({ method: 'chrome_status' }),
      headers: { 'Content-Type': 'application/json', [BRIDGE_TOKEN_HEADER]: first.token },
    });
    assert.equal(stale.status, 401);
    await bridge.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome_wait_for reçoit un délai d’exécution plus long que son propre délai', async () => {
  const seen: Array<number | undefined> = [];
  const adapter = createMockAdapter();
  const original = adapter.executeScript.bind(adapter);
  adapter.executeScript = (async (tabId: string | undefined, script: string, timeoutMs?: number) => {
    seen.push(timeoutMs);
    return original(tabId, script);
  }) as BridgeTabAdapter['executeScript'];
  const bridge = new MyGDocRemoteBridge({ adapter, basePort: 19381, enabled: true });
  try {
    await bridge.handleRpc('chrome_wait_for', { selector: 'body', timeoutMs: 25000 });
    assert.equal(seen[0], 27000);
    await bridge.handleRpc('chrome_wait_for', { selector: 'body', timeoutMs: 999999 });
    assert.equal(seen[1], 32000);
  } finally {
    await bridge.stop();
  }
});

test('Activations et désactivations rapprochées : un seul serveur, état final respecté', async () => {
  const bridge = new MyGDocRemoteBridge({ adapter: createMockAdapter(), basePort: 19381 });
  try {
    await Promise.all([bridge.setEnabled(true), bridge.setEnabled(true)]);
    const port = bridge.getStatus().port!;
    assert.equal(bridge.getStatus().listening, true);
    // Un second serveur aurait pris le port suivant : il doit rester libre.
    await assert.rejects(
      httpRaw(port + 1, 'GET', '/health', { headers: { Host: `127.0.0.1:${port + 1}` } })
    );

    // Désactivation demandée pendant le démarrage : le pont ne doit pas rester à l'écoute.
    await bridge.setEnabled(false);
    const starting = bridge.setEnabled(true);
    const stopping = bridge.setEnabled(false);
    await Promise.all([starting, stopping]);
    assert.equal(bridge.getStatus().listening, false);
    await assert.rejects(httpRaw(port, 'GET', '/health'));
  } finally {
    await bridge.stop();
  }
});

test('Port de base invalide : erreur explicite, aucune écoute', async () => {
  const bridge = new MyGDocRemoteBridge({ adapter: createMockAdapter(), basePort: 65530, enabled: true });
  await bridge.start();
  try {
    assert.equal(bridge.getStatus().listening, false);
    assert.match(String(bridge.getStatus().error), /Port de base du pont invalide/);
  } finally {
    await bridge.stop();
  }
});

test('Corps trop volumineux : 413, même avec le bon jeton', async () => {
  const bridge = await startBridge();
  try {
    const big = JSON.stringify({ method: 'chrome_status', params: { pad: 'x'.repeat(1024 * 1024 + 10) } });
    const res = await httpRaw(bridge.getStatus().port!, 'POST', '/rpc', {
      body: big,
      headers: { 'Content-Type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridge.getSessionToken() },
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.ok, false);
  } finally {
    await bridge.stop();
  }
});
