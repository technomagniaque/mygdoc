import { safeStorage, shell } from 'electron';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import { google } from 'googleapis';
import { CodeChallengeMethod, OAuth2Client, Credentials } from 'google-auth-library';
import { getOAuthCredentialsFilePath, getOAuthTokenFilePath } from './app-paths';
import { OAuthCredentialsInput } from '../shared/types';

const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
];

export class GoogleAuthManager {
  private oauth2Client: OAuth2Client | null = null;
  private connected = false;

  hasCredentials(): boolean {
    return this.loadClientCredentials() !== null;
  }

  isConnected(): boolean {
    return this.connected && this.oauth2Client !== null;
  }

  saveClientCredentials(input: OAuthCredentialsInput): void {
    const filePath = getOAuthCredentialsFilePath();
    const payload = {
      clientId: input.clientId.trim(),
      clientSecret: input.clientSecret.trim(),
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    // `mode` ne s'applique qu'à la création : resserrer aussi un fichier déjà existant.
    fs.chmodSync(filePath, 0o600);
    this.oauth2Client = null;
    this.connected = false;
  }

  private loadClientCredentials(): OAuthCredentialsInput | null {
    const envId = process.env.GDOCS_CLIENT_ID;
    const envSecret = process.env.GDOCS_CLIENT_SECRET;
    if (envId && envSecret) {
      return { clientId: envId, clientSecret: envSecret };
    }

    const filePath = getOAuthCredentialsFilePath();
    if (!fs.existsSync(filePath)) return null;

    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
      if (typeof raw.clientId === 'string' && typeof raw.clientSecret === 'string') {
        return { clientId: raw.clientId, clientSecret: raw.clientSecret };
      }
      const installed = (raw.installed || raw.web) as
        | { client_id?: string; client_secret?: string }
        | undefined;
      if (installed?.client_id && installed?.client_secret) {
        return { clientId: installed.client_id, clientSecret: installed.client_secret };
      }
      return null;
    } catch (err) {
      console.error(
        `[mygdoc] ${filePath} illisible : ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private saveTokens(tokens: Credentials): void {
    const filePath = getOAuthTokenFilePath();
    const serialized = JSON.stringify(tokens);
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(serialized);
      fs.writeFileSync(filePath, encrypted, { mode: 0o600 });
      if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
        console.warn(
          '[mygdoc] Aucun trousseau (KWallet / libsecret) : le jeton OAuth2 est chiffré avec une clé fixe de Chromium, donc protégé seulement par les droits 0600.'
        );
      }
    } else {
      console.warn(
        `[mygdoc] safeStorage indisponible : jeton OAuth2 enregistré en clair dans ${filePath} (droits 0600).`
      );
      fs.writeFileSync(filePath, Buffer.from(`PLAIN:${serialized}`, 'utf-8'), { mode: 0o600 });
    }
    fs.chmodSync(filePath, 0o600);
  }

  private loadTokens(): Credentials | null {
    const filePath = getOAuthTokenFilePath();
    if (!fs.existsSync(filePath)) return null;

    try {
      const raw = fs.readFileSync(filePath);
      const asText = raw.toString('utf-8');
      if (asText.startsWith('PLAIN:')) {
        return JSON.parse(asText.slice('PLAIN:'.length)) as Credentials;
      }
      if (safeStorage.isEncryptionAvailable()) {
        const decrypted = safeStorage.decryptString(raw);
        return JSON.parse(decrypted) as Credentials;
      }
      console.error(
        `[mygdoc] ${filePath} est chiffré mais safeStorage est indisponible (trousseau verrouillé ?) : reconnexion Google Drive nécessaire.`
      );
      return null;
    } catch (err) {
      console.error(
        `[mygdoc] Jeton OAuth2 illisible (${filePath}) : ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  async restoreSession(): Promise<boolean> {
    const creds = this.loadClientCredentials();
    if (!creds) return false;

    const tokens = this.loadTokens();
    if (!tokens) return false;

    const client = new google.auth.OAuth2(creds.clientId, creds.clientSecret, 'http://127.0.0.1');
    client.setCredentials(tokens);
    client.on('tokens', (newTokens) => {
      const merged = { ...client.credentials, ...newTokens };
      this.saveTokens(merged);
    });

    this.oauth2Client = client;
    this.connected = Boolean(tokens.refresh_token || tokens.access_token);
    return this.connected;
  }

  async startInteractiveLogin(): Promise<void> {
    const creds = this.loadClientCredentials();
    if (!creds) {
      throw new Error(
        'Identifiants OAuth2 manquants. Configurez Client ID et Client Secret dans les paramètres.'
      );
    }

    // Anti-CSRF sur le port de rappel local : sans `state`, n'importe quelle page ouverte
    // pendant la connexion pouvait appeler /oauth2callback avec le code d'un AUTRE compte,
    // et les imports Dolphin seraient partis vers le Drive de l'attaquant.
    // PKCE (S256) lie en plus le code à ce processus.
    const expectedState = crypto.randomBytes(32).toString('base64url');
    const pkceClient = new google.auth.OAuth2(creds.clientId, creds.clientSecret);
    const { codeVerifier, codeChallenge } = await pkceClient.generateCodeVerifierAsync();
    if (!codeChallenge) {
      throw new Error('Impossible de générer le défi PKCE OAuth2.');
    }

    await new Promise<void>((resolve, reject) => {
      const server = http.createServer();
      let settled = false;
      let redirectUri = '';

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        server.close();
        server.closeAllConnections();
        if (err) reject(err);
        else resolve();
      };

      const timeout = setTimeout(() => {
        finish(new Error('Délai d’authentification OAuth2 dépassé (3 minutes)'));
      }, 180_000);

      server.on('error', (err) => finish(err));

      server.on('request', async (req, res) => {
        if (req.method !== 'GET' || !req.url || !req.url.startsWith('/oauth2callback')) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const reqUrl = new URL(req.url, redirectUri);
        const state = Buffer.from(reqUrl.searchParams.get('state') || '', 'utf8');
        const expected = Buffer.from(expectedState, 'utf8');
        // Comparer les longueurs en octets : à longueur de chaîne égale, un state contenant des
        // caractères multioctets faisait lever timingSafeEqual (rejet non géré dans le gestionnaire).
        const stateOk = state.length === expected.length && crypto.timingSafeEqual(state, expected);
        if (!stateOk) {
          // Requête étrangère : on la refuse sans interrompre la vraie connexion en cours.
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Requête OAuth2 refusée (paramètre state invalide).</h2>');
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const errorParam = reqUrl.searchParams.get('error');

        if (errorParam || !code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Authentification annulée ou refusée.</h2><p>Vous pouvez fermer cet onglet.</p>');
          finish(new Error(`OAuth2 refusé : ${errorParam || 'code absent'}`));
          return;
        }

        try {
          const client = new google.auth.OAuth2(creds.clientId, creds.clientSecret, redirectUri);
          const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
          client.setCredentials(tokens);
          client.on('tokens', (newTokens) => {
            this.saveTokens({ ...client.credentials, ...newTokens });
          });

          this.saveTokens(tokens);
          this.oauth2Client = client;
          this.connected = true;

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<h2>Connexion Google Drive réussie !</h2><p>Vous pouvez fermer cet onglet et revenir à Google Docs Desktop.</p>'
          );
          finish();
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Erreur lors de l’échange du jeton OAuth2.</h2>');
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
        const client = new google.auth.OAuth2(creds.clientId, creds.clientSecret, redirectUri);

        const authUrl = client.generateAuthUrl({
          access_type: 'offline',
          prompt: 'consent',
          scope: DRIVE_SCOPES,
          state: expectedState,
          code_challenge_method: CodeChallengeMethod.S256,
          code_challenge: codeChallenge,
        });

        shell.openExternal(authUrl).catch((err) => {
          finish(
            new Error(
              `Impossible d’ouvrir le navigateur pour OAuth2 : ${err instanceof Error ? err.message : String(err)}`
            )
          );
        });
      });
    });
  }

  disconnect(): void {
    const tokenPath = getOAuthTokenFilePath();
    if (fs.existsSync(tokenPath)) {
      fs.unlinkSync(tokenPath);
    }
    this.oauth2Client = null;
    this.connected = false;
  }

  getClient(): OAuth2Client | null {
    return this.oauth2Client;
  }
}
