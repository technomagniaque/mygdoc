import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { extractZipFromCrx, unpackCrxToDir } from '../src/main/crx-parser';
import { FileMapper, inferExportFormat } from '../src/main/file-mapper';
import {
  buildCleanChromeUserAgent,
  buildGoogleChromeFullVersionList,
  buildGoogleChromeSecChUa,
  isGoogleAuthUrl,
  isTrustedGoogleOrigin,
} from '../src/main/ua-helpers';

test('extractZipFromCrx extrait correctement le ZIP d’une archive CRX3', () => {
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({ name: 'Test', version: '1.0' })));
  const zipBuf = zip.toBuffer();

  const headerProto = Buffer.from([0x0a, 0x02, 0x01, 0x02]);
  const crxHeader = Buffer.alloc(12);
  crxHeader.write('Cr24', 0, 'ascii');
  crxHeader.writeUInt32LE(3, 4);
  crxHeader.writeUInt32LE(headerProto.length, 8);

  const crxBuffer = Buffer.concat([crxHeader, headerProto, zipBuf]);
  const extracted = extractZipFromCrx(crxBuffer);

  assert.equal(extracted.equals(zipBuf), true);
});

test('extractZipFromCrx rejette une signature invalide', () => {
  assert.throws(() => extractZipFromCrx(Buffer.from('NOPE1234567890123456')), /Signature CRX invalide/);
});

test('unpackCrxToDir décompresse manifest.json dans le dossier cible', () => {
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({ name: 'Offline', version: '1.83.1' })));
  const zipBuf = zip.toBuffer();

  const crxHeader = Buffer.alloc(12);
  crxHeader.write('Cr24', 0, 'ascii');
  crxHeader.writeUInt32LE(3, 4);
  crxHeader.writeUInt32LE(0, 8);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gdocs-crx-test-'));
  const targetDir = path.join(tmpRoot, 'ext');

  try {
    unpackCrxToDir(Buffer.concat([crxHeader, zipBuf]), targetDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf-8'));
    assert.equal(manifest.version, '1.83.1');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('FileMapper persiste et retrouve les associations local <-> Google', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdocs-map-test-'));
  const mapPath = path.join(tmpDir, 'mappings.json');

  try {
    const mapper = new FileMapper(mapPath);
    mapper.upsert({
      localPath: '/tmp/mon-doc.docx',
      googleFileId: '1AbCdEf',
      lastSyncHash: 'abc123',
      lastRemoteModifiedTime: '2026-11-15T12:00:00Z',
      autoExportFormat: 'docx',
      title: 'mon-doc',
    });

    const reloaded = new FileMapper(mapPath);
    const byId = reloaded.findByGoogleFileId('1AbCdEf');
    const byPath = reloaded.findByLocalPath('/tmp/mon-doc.docx');

    assert.ok(byId);
    assert.equal(byId.title, 'mon-doc');
    assert.equal(byPath?.googleFileId, '1AbCdEf');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inferExportFormat détecte les formats supportés', () => {
  assert.equal(inferExportFormat('/home/eti/notes.docx'), 'docx');
  assert.equal(inferExportFormat('/home/eti/notes.odt'), 'odt');
  assert.equal(inferExportFormat('/home/eti/notes.md'), 'md');
  assert.equal(inferExportFormat('/home/eti/notes.txt'), 'txt');
  assert.equal(inferExportFormat('/home/eti/notes.rtf'), 'rtf');
});

test('buildGoogleChromeSecChUa et FullVersionList incluent Google Chrome de façon cohérente', () => {
  assert.equal(
    buildGoogleChromeSecChUa('134.0.6998.205'),
    '"Not:A-Brand";v="24", "Chromium";v="134", "Google Chrome";v="134"'
  );
  assert.equal(
    buildGoogleChromeFullVersionList('134.0.6998.205'),
    '"Not:A-Brand";v="24.0.0.0", "Chromium";v="134.0.6998.205", "Google Chrome";v="134.0.6998.205"'
  );
  assert.equal(
    buildCleanChromeUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.6998.205 mygdoc/1.0.0 Electron/35.1.5 Safari/537.36'
    ),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.6998.205 Safari/537.36'
  );
});

test('isGoogleAuthUrl détecte uniquement les hôtes d’authentification Google', () => {
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/v3/signin/rejected?service=wise'), true);
  assert.equal(isGoogleAuthUrl('https://sub.accounts.google.com/ServiceLogin'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(isGoogleAuthUrl('https://docs.google.com/document/d/123/edit'), false);
  assert.equal(isGoogleAuthUrl('not-a-url'), false);
});

test('SettingsStore : pont et chrome_evaluate désactivés par défaut, ancien format migré', async () => {
  const { SettingsStore, SETTINGS_VERSION } = await import('../src/main/settings-store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mygdoc-settings-test-'));
  const file = path.join(tmpDir, 'settings.json');
  try {
    const fresh = new SettingsStore(file).get();
    assert.equal(fresh.remoteBridgeEnabled, false);
    assert.equal(fresh.remoteBridgeAllowEvaluate, false);

    // Format 1 : remoteBridgeEnabled=true était l'ancien défaut enregistré à chaque sauvegarde.
    fs.writeFileSync(
      file,
      JSON.stringify({ remoteBridgeEnabled: true, sidebarCollapsed: true, customServices: [] })
    );
    const migrated = new SettingsStore(file).get();
    assert.equal(migrated.remoteBridgeEnabled, false);
    assert.equal(migrated.sidebarCollapsed, true);
    assert.equal(migrated.settingsVersion, SETTINGS_VERSION);

    // Format 2 : le choix explicite de l'utilisateur est respecté et persisté.
    const store = new SettingsStore(file);
    store.setRemoteBridgeEnabled(true);
    store.setRemoteBridgeAllowEvaluate(true);
    const reloaded = new SettingsStore(file).get();
    assert.equal(reloaded.remoteBridgeEnabled, true);
    assert.equal(reloaded.remoteBridgeAllowEvaluate, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SettingsStore : fichier corrompu conservé, services non http(s) refusés', async () => {
  const { SettingsStore } = await import('../src/main/settings-store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mygdoc-settings-test-'));
  const file = path.join(tmpDir, 'settings.json');
  try {
    fs.writeFileSync(file, '{ pas du json');
    const store = new SettingsStore(file);
    assert.equal(store.get().remoteBridgeEnabled, false);
    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('settings.json.corrompu-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), '{ pas du json');

    assert.throws(
      () => store.addCustomService({ name: 'x', url: 'javascript:alert(1)', iconText: '' }),
      /http\/https/
    );
    assert.throws(
      () => store.addCustomService({ name: 'x', url: 'file:///etc/passwd', iconText: '' }),
      /http\/https/
    );

    fs.writeFileSync(
      file,
      JSON.stringify({
        settingsVersion: 2,
        customServices: [
          { id: 'a', name: 'ok', url: 'https://example.org', iconText: 'A' },
          { id: 'b', name: 'ko', url: 'file:///etc/passwd', iconText: 'B' },
        ],
      })
    );
    const services = new SettingsStore(file).get().customServices;
    assert.deepEqual(services.map((s) => s.id), ['a']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isTrustedGoogleOrigin : HTTPS Google seulement, pas de faux sous-domaine', () => {
  assert.equal(isTrustedGoogleOrigin('https://docs.google.com/document/d/1'), true);
  assert.equal(isTrustedGoogleOrigin('https://lh3.googleusercontent.com/x'), true);
  assert.equal(isTrustedGoogleOrigin('http://docs.google.com/'), false);
  assert.equal(isTrustedGoogleOrigin('https://docs.google.com.evil.example/'), false);
  assert.equal(isTrustedGoogleOrigin('https://evilgoogle.com/'), false);
  assert.equal(isTrustedGoogleOrigin(undefined), false);
});

test('atomicReplaceFile garde les droits du fichier et conflictBackupPath garde l’extension', async () => {
  const { atomicReplaceFile, conflictBackupPath } = await import('../src/main/drive-sync');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mygdoc-sync-test-'));
  try {
    const file = path.join(tmpDir, 'rapport.docx');
    fs.writeFileSync(file, 'ancien');
    fs.chmodSync(file, 0o640);
    atomicReplaceFile(file, Buffer.from('nouveau'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'nouveau');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(tmpDir), ['rapport.docx']);

    const backup = conflictBackupPath(file, new Date('2026-12-01T03:04:05.678Z'));
    assert.equal(backup, path.join(tmpDir, 'rapport.mygdoc-conflit-2026-12-01T03-04-05-678Z.docx'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FileMapper conserve un mappings.json corrompu au lieu de l’écraser', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdocs-map-test-'));
  const mapPath = path.join(tmpDir, 'mappings.json');
  try {
    fs.writeFileSync(mapPath, '[{ cassé');
    const mapper = new FileMapper(mapPath);
    assert.equal(mapper.getAll().length, 0);
    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('mappings.json.corrompu-'));
    assert.equal(backups.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unpackCrxToDir ne remplace pas un dossier quand la version est identique', () => {
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({ name: 'Offline', version: '2.0' })));
  const crxHeader = Buffer.alloc(12);
  crxHeader.write('Cr24', 0, 'ascii');
  crxHeader.writeUInt32LE(3, 4);
  crxHeader.writeUInt32LE(0, 8);
  const crx = Buffer.concat([crxHeader, zip.toBuffer()]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gdocs-crx-test-'));
  const targetDir = path.join(tmpRoot, 'ext.next');
  try {
    const skipped = unpackCrxToDir(crx, targetDir, { skipIfVersion: '2.0' });
    assert.deepEqual(skipped, { version: '2.0', replaced: false });
    assert.equal(fs.existsSync(targetDir), false);
    // Aucun dossier temporaire oublié.
    assert.deepEqual(fs.readdirSync(tmpRoot), []);

    const installed = unpackCrxToDir(crx, targetDir, { skipIfVersion: '1.9' });
    assert.deepEqual(installed, { version: '2.0', replaced: true });
    assert.equal(fs.existsSync(path.join(targetDir, 'manifest.json')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('atomicReplaceFile remplace la cible d’un lien symbolique sans casser le lien', async () => {
  const { atomicReplaceFile } = await import('../src/main/drive-sync');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mygdoc-sync-link-'));
  try {
    const real = path.join(tmpDir, 'reel.odt');
    const link = path.join(tmpDir, 'lien.odt');
    fs.writeFileSync(real, 'ancien');
    fs.symlinkSync(real, link);
    atomicReplaceFile(link, Buffer.from('nouveau'));
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(real, 'utf8'), 'nouveau');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isSafeExternalUrl : seulement http, https et mailto', async () => {
  const { isSafeExternalUrl } = await import('../src/main/ua-helpers');
  assert.equal(isSafeExternalUrl('https://example.org/a'), true);
  assert.equal(isSafeExternalUrl('http://example.org/a'), true);
  assert.equal(isSafeExternalUrl('mailto:a@example.org'), true);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalUrl('smb://serveur/partage'), false);
  assert.equal(isSafeExternalUrl('vscode://file/etc/passwd'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('pas une url'), false);
  assert.equal(isSafeExternalUrl(undefined), false);
});
