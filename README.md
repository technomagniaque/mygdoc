# MyGDoc (`mygdoc`)

Client de bureau Linux natif (Debian 13 Trixie & CachyOS / Arch Linux sous KDE Plasma 6) combinant une interface multi-services façon **Ferdium** avec le véritable éditeur **Google Docs**, l'extension officielle **Google Docs Offline** et une synchronisation bidirectionnelle avec **Dolphin**.

## Fonctionnalités

1. **Conteneur Multi-Services (Electron + `WebContentsView`)** :
   - Session persistante isolée `persist:google-workspace`.
   - Barre latérale rétractable avec Google Drive épinglé, création rapide (Doc, Sheet, Slides), onglets ouverts et services web personnalisés.
2. **Extension Google Docs Offline native (`ghbmnnjooekpmoecnnnilnnbdlolhkhi`)** :
   - Téléchargement automatique de l'archive CRX3 officielle au premier lancement, décompression et chargement via `session.loadExtension`.
   - `User-Agent` Chrome Linux standard et permissions automatiques (`clipboard-read`, `clipboard-write`, `persistent-storage`, `notifications`, `background-sync`).
   - Vérification hebdomadaire silencieuse des mises à jour.
3. **Thème Sombre Haute Lisibilité (Anti-fatigue oculaire)** :
   - Moteur `darkreader` + feuille de style dédiée pour le rendu Canvas Google Docs (`.kix-canvas-tile-content`).
   - Réglages manuels en temps réel par onglet : **Contraste feuille**, **Noirceur fond feuille**, **Contraste menus / UI**, **Luminosité**, **Sépia**, toggle **Feuille sombre (Canvas)** et préréglages (*Doux*, *Net +*, *Ambre*).
4. **Intégration Dolphin / KDE Plasma 6** :
   - Fichier `.desktop` avec associations MIME (`.doc`, `.docx`, `.odt`, `.md`).
   - Import automatique à l'ouverture depuis Dolphin vers le dossier Drive `Imports_Dolphin` avec conversion en Google Doc.
   - Export automatique toutes les 30 secondes (ou immédiatement sur `Ctrl+S`) vers le fichier local d'origine.

5. **Pont local de contrôle à distance (Antigravity, `agy-brave-bridge`)** — **désactivé par défaut** :
   - Écoute uniquement sur `127.0.0.1:17381` (ou le premier port libre jusqu'à `17389`).
   - À chaque démarrage du pont, un jeton aléatoire est écrit avec le port dans `~/.config/mygdoc/remote-bridge.json` (droits `0600`, retiré à l'arrêt).
   - `POST /rpc` exige : en-tête `X-MyGDoc-Token: <jeton>`, `Content-Type: application/json`, `Host: 127.0.0.1:<port>` et **aucun** en-tête `Origin` / `Sec-Fetch-Site` (une page web ne peut donc pas piloter MyGDoc).
   - `chrome_evaluate` (JavaScript arbitraire dans la session Google connectée) est refusé tant que « Autoriser chrome_evaluate » n'est pas activé dans les Paramètres.
   - Les anciens `settings.json` (sans `settingsVersion`) repartent avec le pont désactivé.

   Exemple de client :

   ```bash
   f=~/.config/mygdoc/remote-bridge.json
   curl -s "http://127.0.0.1:$(jq -r .port "$f")/rpc" \
     -H 'Content-Type: application/json' -H "X-MyGDoc-Token: $(jq -r .token "$f")" \
     -d '{"method":"chrome_list_tabs"}'
   ```

## Connexion Google : ce que fait MyGDoc pour passer la détection (à connaître)

Google refuse les connexions depuis un navigateur intégré (Electron). Pour se connecter quand même, MyGDoc se fait passer pour Google Chrome :

- `User-Agent` sans `Electron/…` et en-têtes `Sec-CH-UA` annonçant la marque « Google Chrome » (`src/main/session-config.ts`, `src/main/ua-helpers.ts`) ;
- `--disable-blink-features=AutomationControlled`, `navigator.webdriver = false` et `navigator.userAgentData` reconstruit (`src/main/main.ts`, `src/preload/gdocs-preload.ts`) ;
- mode de secours « firefox-login » : User-Agent Firefox sur `accounts.google.com` alors que le moteur reste Chromium ;
- pas de DarkReader ni d'enveloppe `fetch` sur les pages de connexion (BotGuard).

Risques : contraire aux conditions d'utilisation de Google, détection possible (vérifications supplémentaires, connexion refusée, voire restriction du compte), et connexion cassée à chaque changement de BotGuard. Le mode « firefox-login » est le plus détectable (empreinte Chromium + User-Agent Firefox). À utiliser avec un compte dont la perte de session n'est pas critique.

## Raccourcis clavier

- `Ctrl+T` : Nouveau Google Doc
- `Ctrl+W` : Fermer l'onglet actif
- `Ctrl+Tab` : Onglet suivant
- `Ctrl+S` : Forcer l'export local immédiat
- `Ctrl+Shift+D` : Activer / désactiver le thème sombre

## Développement & Build

```bash
npm install
npm run build
npm test
npm start
```

### Empaquetage Debian 13 (`.deb`)

```bash
npm run dist:deb
# Artefact : release/mygdoc_<version>_amd64.deb (version de package.json)
```

### Empaquetage CachyOS / Arch Linux (`PKGBUILD`)

```bash
./scripts/build-arch-pkg.sh
cd release/arch && makepkg -si
```
