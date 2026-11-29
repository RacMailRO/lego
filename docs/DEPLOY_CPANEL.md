# Ghid de deploy — LEGO Technic Studio pe cPanel (FTP + GitHub Actions)

Aplicația e un SPA Vite/React static. Pe server sunt trei componente:

| Componentă | Ce conține | Mărime | Cum ajunge pe server |
|---|---|---|---|
| **Aplicația** (`dist/`) | `index.html`, `assets/*.js/css`, `.htaccess`, `api/ldraw-batch.php`, iconițe | câțiva MB | **automat**, GitHub Actions → FTPS la fiecare `git push` |
| **Biblioteca LDraw** (`public/ldraw/`) | `LDConfig.ldr`, `parts/`, `p/` (~37 000 fișiere) | ~585 MB | **manual, o singură dată** (zip → cPanel File Manager → Extract) |
| **Modele OMR** (`public/ldraw/models/`) | fișierele `.mpd` | ~225 MB | manual la început, apoi incremental prin FTP când adaugi modele |

De ce sunt separate: `public/ldraw/` e în `.gitignore` (prea mare pentru git), deci GitHub Actions nu are cum să-l urce. Workflow-ul urcă doar `dist/` și **nu atinge** niciodată folderul `ldraw/` de pe server.

```
public_html/  (sau document root-ul subdomeniului)
├── index.html                ← din dist/ (CI)
├── .htaccess                 ← din public/.htaccess (CI)
├── assets/                   ← din dist/ (CI)
├── api/ldraw-batch.php       ← din public/api/ (CI) — înlocuiește middleware-ul Vite
├── .ftp-deploy-sync-state.json ← creat de CI, nu-l șterge
└── ldraw/                    ← urcat manual
    ├── LDConfig.ldr
    ├── parts/  parts/s/
    ├── p/  p/48/  p/8/
    └── models/  models/omr/
```

---

## 1. Ce face fiecare fișier de deploy (deja adăugate în proiect)

| Fișier | Rol |
|---|---|
| `.github/workflows/deploy-cpanel.yml` | La push pe `master`/`main`: `npm ci` → `npm run build` → verificări → sincronizare FTPS a `dist/` (doar fișierele modificate). Se poate rula și manual, cu opțiunea *dry-run*. |
| `public/.htaccess` | Rescrie `POST /__api/ldraw-batch` → `api/ldraw-batch.php`; 404 real pentru `/ldraw/*` lipsă (loader-ul depinde de asta); fallback SPA la `index.html`; compresie gzip; cache (assets imutabile, `.dat` 7 zile, `index.html` revalidat). |
| `public/api/ldraw-batch.php` | Port PHP 1:1 al `collectLDrawBatch()` din `vite.config.ts`: primește lista de piese și întoarce recursiv toate sub-fișierele `.dat` într-un singur răspuns JSON. Testat: rezultat identic cu serverul de dev. Fără el aplicația merge, dar face sute de request-uri separate. |
| `scripts/modelIndex.ts` + `src/models/omrCatalog.generated.json` | Catalogul modelelor e **generat local și comis în git**. În CI folderul `public/ldraw/models` nu există, iar scriptul lasă catalogul comis neschimbat. |

> `/__api/save-thumbnail` rămâne doar pentru dev (scrie pe disc); în producție răspunde 404.

---

## 2. Pregătire locală (o singură dată)

### 2.1 Comite tot ce e necomis
Multe fișiere esențiale sunt încă *untracked* (inclusiv `scripts/modelIndex.ts`, `src/models/omrCatalog.generated.json`, `scripts/data/lego-sets.tsv`, `src/simulation/rigidBodySolver.ts` …). Fără ele build-ul din CI pică.

```powershell
cd C:\temp\ai\lego
git status
npm run index:models          # regenerează catalogul din public/ldraw/models
npm run build                 # verifică local că build-ul trece
git add -A
git commit -m "chore: deploy cPanel (FTP + GitHub Actions), catalog OMR"
```

Opțional, ca diff-urile să nu mai arate fișiere întregi modificate din cauza CRLF/LF:
```powershell
git config core.autocrlf true
```

### 2.2 Creează repo-ul GitHub și fă push
Repo-ul nu are încă `remote`.

```powershell
# pe github.com: New repository → "lego-technic-studio" → Private → fără README
git remote add origin https://github.com/<user>/lego-technic-studio.git
git branch -M main            # opțional; workflow-ul acceptă și master
git push -u origin main
```

Primul push declanșează deja workflow-ul, care va eșua la pasul FTP până configurezi secretele (pasul 5). E normal.

---

## 3. Pregătire cPanel

### 3.1 Domeniu / subdomeniu
Aplicația folosește căi absolute (`/ldraw/...`, `/__api/...`), deci trebuie servită **la rădăcina unui domeniu sau subdomeniu**, nu într-un subfolder de tip `exemplu.ro/lego/`.

cPanel → **Domains** (sau *Subdomains*) → Create → `lego.exemplu.ro`
Document root, ex.: `/home/<cont>/lego.exemplu.ro` (sau `public_html/lego`). Reține calea.

### 3.2 SSL
cPanel → **SSL/TLS Status** → *Run AutoSSL* pentru subdomeniu. Apoi, opțional, *Domains* → **Force HTTPS Redirect** = On.

### 3.3 Versiunea PHP
cPanel → **MultiPHP Manager** → subdomeniul → **PHP 8.1+** (merge și pe 7.4). Endpoint-ul are nevoie doar de extensiile standard `json` și `zlib`.
Dacă ai **MultiPHP INI Editor**: `memory_limit` ≥ 256M, `max_execution_time` ≥ 60.

### 3.4 Cont FTP dedicat pentru deploy
cPanel → **FTP Accounts** → Add FTP Account:
- Log in: `deploy` → devine `deploy@exemplu.ro`
- Directory: **exact document root-ul de la 3.1** (ex. `lego.exemplu.ro`)
- Quota: Unlimited

Contul e închis în folderul site-ului, deci în CI `server-dir` rămâne `./`. Datele de conectare (*Configure FTP Client*): server de obicei `ftp.exemplu.ro` sau hostname-ul serverului, port 21, **FTPS explicit** (FTP over TLS).

---

## 4. Urcarea bibliotecii LDraw (o singură dată)

~37 000 de fișiere mici prin FTP ar dura ore. Mult mai rapid: o arhivă, urcată și dezarhivată pe server.

### 4.1 Creează arhiva (Windows 10/11 are `tar` nativ)
```powershell
cd C:\temp\ai\lego\public
tar -a -c -f C:\temp\ldraw.zip --exclude=*.exe --exclude=mklist*.zip ldraw
```
Sau cu 7-Zip: click dreapta pe `public\ldraw` → *7-Zip → Add to "ldraw.zip"*.

Dacă arhiva e prea mare pentru limita de upload a File Manager-ului, fă două arhive:
```powershell
tar -a -c -f C:\temp\ldraw-core.zip   --exclude=*.exe --exclude=mklist*.zip --exclude=ldraw/models ldraw
tar -a -c -f C:\temp\ldraw-models.zip ldraw/models
```

### 4.2 Urcă și dezarhivează
1. cPanel → **File Manager** → document root-ul subdomeniului.
2. **Upload** → `ldraw.zip`. Dacă File Manager refuză fișierul mare, urcă-l cu FileZilla/WinSCP: e un singur fișier, deci merge repede.
3. Click dreapta pe `ldraw.zip` → **Extract** → în folderul curent. Rezultă `ldraw/` lângă `index.html`.
4. Șterge `ldraw.zip`.
5. Verifică permisiunile: foldere **755**, fișiere **644** (implicit la extract).

> **Atenție la majuscule:** serverul Linux face diferența între `3001.dat` și `3001.DAT`. Biblioteca actuală are toate numele în `parts/` și `p/` cu litere mici (verificat), plus `LDConfig.ldr` exact cu această scriere. Nu redenumi nimic.

---

## 5. Configurare GitHub

Repo → **Settings**:

1. **Environments** → New environment → `production`. Opțional: *Required reviewers* (aprobare manuală pentru fiecare deploy) și *Deployment branches* = `main`/`master`.
2. **Secrets and variables → Actions → Secrets** (la nivel de repo sau de environment `production`):

| Secret | Exemplu |
|---|---|
| `FTP_SERVER` | `ftp.exemplu.ro` |
| `FTP_USERNAME` | `deploy@exemplu.ro` |
| `FTP_PASSWORD` | parola contului FTP |

3. **Variables** (opțional):

| Variable | Când o setezi |
|---|---|
| `FTP_SERVER_DIR` | Doar dacă folosești contul cPanel principal în loc de contul dedicat. Ex.: `lego.exemplu.ro/` sau `public_html/` (relativ la home, **cu `/` la final**). |
| `FTP_PROTOCOL` | `ftp` dacă serverul nu acceptă TLS (nerecomandat), `ftps-legacy` pentru FTPS implicit pe portul 990 (atunci modifică și `port` în workflow). |

---

## 6. Primul deploy

1. GitHub → **Actions** → *Deploy cPanel (FTP)* → **Run workflow** → bifează **dry_run** → Run. În log vezi lista fișierelor care s-ar urca; nimic nu se modifică.
2. Rulează din nou **fără** dry-run. Primul deploy urcă tot `dist/` (câțiva MB) și creează `.ftp-deploy-sync-state.json` pe server.
3. De acum, la fiecare `git push` se urcă **doar fișierele schimbate** și se șterg de pe server doar fișierele pe care chiar CI-ul le-a urcat anterior și care nu mai există (ex. bundle-uri vechi cu hash). `ldraw/` nu e atins.

---

## 7. Verificare după deploy

Înlocuiește domeniul:

```bash
# 1. Aplicația
curl -I https://lego.exemplu.ro/                                   # 200, text/html
# 2. Rută SPA inexistentă → tot index.html
curl -s https://lego.exemplu.ro/orice/ruta | head -c 80            # <!doctype html>...
# 3. Biblioteca LDraw
curl -I https://lego.exemplu.ro/ldraw/LDConfig.ldr                 # 200, text/plain
curl -I https://lego.exemplu.ro/ldraw/parts/3001.dat               # 200
curl -I https://lego.exemplu.ro/ldraw/parts/nu-exista.dat          # 404 (NU 200 cu HTML!)
# 4. Endpoint batch
curl -s -X POST https://lego.exemplu.ro/__api/ldraw-batch \
     -H "Content-Type: application/json" \
     -d '{"ids":["3001.dat","nonexistent.dat"]}' | head -c 300
#   → {"files":{"3001.dat":"0 Brick  2 x  4\n...","s/3001s01.dat":...},"missing":["nonexistent.dat"]}
# 5. Un model OMR
curl -I https://lego.exemplu.ro/ldraw/models/omr/42004-1.mpd       # 200
```

În browser: tabul **Modele** → deschide un model din `OMR · Construcții & Utilaje`. În DevTools → Network trebuie să vezi un singur `POST /__api/ldraw-batch` (200), nu sute de `GET /ldraw/...`.

---

## 8. Fluxul de lucru zilnic

### Modificări de cod
```powershell
git add -A; git commit -m "..."; git push
```
Deploy-ul pornește automat (2–4 minute). Progresul se vede în tabul **Actions**.

### Adăugarea de modele noi (`.mpd`)
1. Pune fișierele în `public/ldraw/models/omr/` (manual sau cu `npm run download:models -- <temă>`).
2. Regenerează catalogul: rulează `npm run index:models` sau doar ține pornit `npm run dev` (watcher-ul o face singur).
3. **Întâi urcă fișierele `.mpd` pe server** în `ldraw/models/omr/`, cu FileZilla/WinSCP (vezi 9.2).
4. Apoi comite și dă push la `src/models/omrCatalog.generated.json`. CI-ul publică noul catalog.

Ordinea contează: dacă faci push la catalog înaintea fișierelor, utilizatorii văd modele care dau 404 până le urci.

### Actualizarea bibliotecii LDraw (piese noi)
Repetă pasul 4 doar pentru `parts/` și `p/` (zip → upload → Extract cu suprascriere).

---

## 9. Deploy complet prin FTP, fără GitHub (alternativă / urgență)

### 9.1 Build local
```powershell
npm run build
```
**Atenție:** local, `dist/` conține și `dist/ldraw` (~800 MB, copiat din `public/`). Nu-l urca de fiecare dată.

### 9.2 WinSCP (recomandat, are sincronizare)
1. New Site → Protocol **FTP**, Encryption **TLS/SSL Explicit encryption**, host/user/parolă din 3.4.
2. Panoul stâng: `C:\temp\ai\lego\dist`. Panoul drept: rădăcina contului FTP.
3. **Commands → Synchronize** → Direction: *Remote*, Mode: *Synchronize files*, criteriu *Modification time*.
   - *Transfer settings* → **File mask**: `| ldraw/; .ftp-deploy-sync-state.json` (exclude biblioteca și starea CI).
   - **Nu** bifa *Delete files* dacă folosești și GitHub Actions.
4. Pentru modele noi: sincronizează `C:\temp\ai\lego\public\ldraw\models` ↔ `ldraw/models` cu aceeași metodă.

### 9.3 FileZilla
Site Manager → *Use explicit FTP over TLS if available* → conectare → drag & drop din `dist\` (fără `ldraw`). Pentru suprascriere doar a fișierelor mai noi: *Transfer → Default file exists action → Overwrite if source newer*.

### 9.4 Linie de comandă (lftp, din WSL/Linux/macOS)
```bash
lftp -u 'deploy@exemplu.ro' -e "set ftp:ssl-force true; set ssl:verify-certificate yes; \
  mirror -R --only-newer --parallel=8 --exclude-glob ldraw/ --exclude .ftp-deploy-sync-state.json dist/ ./; quit" \
  ftp.exemplu.ro
```

---

## 10. Variante alternative (dacă hostingul permite)

- **SSH/rsync** (mult mai rapid decât FTP): dacă ai *SSH Access* în cPanel, înlocuiește pasul FTP din workflow cu `SamKirkland/web-deploy@v1` (rsync over SSH) și pune cheia privată în secretul `SSH_KEY`. Cu rsync poți urca și biblioteca LDraw incremental.
- **cPanel Git™ Version Control + `.cpanel.yml`**: cPanel face `git pull`, dar **nu** rulează `npm run build` (de obicei nu există Node). Ar trebui să comiți `dist/` pe o ramură separată (ex. `deploy`). Varianta GitHub Actions + FTP din acest ghid e mai curată.

---

## 11. Rollback

- **Rapid:** GitHub → Actions → alege o rulare reușită mai veche → **Re-run all jobs**. Reconstruiește și urcă exact commit-ul acela.
- **Curat:** `git revert <commit>` → `git push`.

---

## 12. Probleme frecvente

| Simptom | Cauză | Soluție |
|---|---|---|
| Pagină albă, consola arată 404 pe `/assets/...` | Aplicația e într-un subfolder (`exemplu.ro/lego/`) | Folosește subdomeniu (3.1) sau setează `base` în `vite.config.ts` (necesită și schimbarea căilor absolute `/ldraw`, `/__api`). |
| Piesele nu se încarcă, `SyntaxError` în loader / „Unexpected token <” | `/ldraw/...` întoarce `index.html` în loc de 404 | `.htaccess` lipsește sau `mod_rewrite` e oprit. Verifică `dist/.htaccess` pe server (File Manager → *Settings → Show Hidden Files*). |
| `POST /__api/ldraw-batch` → 404 | Regula de rewrite nu se aplică / `api/` lipsește | Verifică `api/ldraw-batch.php` pe server. Aplicația cade automat pe request-uri individuale, deci merge, doar mai lent. |
| `POST /__api/ldraw-batch` → 500 | `ldraw/` nu e lângă `api/`, sau `memory_limit` prea mic | Vezi `error_log` în document root, verifică structura de la începutul ghidului, crește `memory_limit`. |
| `POST ...` → 403 | ModSecurity blochează JSON-ul | cPanel → **ModSecurity** → dezactivează pentru subdomeniu sau cere hostingului o excepție pentru `/__api/ldraw-batch`. |
| Workflow: `ECONNREFUSED` / timeout la FTP | Firewall-ul hostingului blochează IP-urile GitHub sau FTPS | Încearcă `FTP_PROTOCOL=ftp` (temporar), verifică portul, cere hostingului să permită conexiunile. Unele hostinguri blochează IP-urile datacenter. |
| Workflow: `530 Login incorrect` | Username fără `@domeniu` | Folosește numele complet: `deploy@exemplu.ro`. |
| Workflow: `npm ci` eșuează | `package-lock.json` desincronizat | Local: `npm install`, comite `package-lock.json`. |
| Build CI: `Cannot find module './omrCatalog.generated.json'` | Catalogul nu e comis | `npm run index:models`, `git add src/models/omrCatalog.generated.json`. |
| Unele modele dau 404 | Fișierul `.mpd` n-a fost urcat sau diferă majusculele | Compară numele exact din catalog cu cel de pe server. |
| După deploy se vede versiunea veche | Cache-ul browserului pe `index.html` | Ctrl+F5. `.htaccess` setează deja `no-cache` pe `index.html`. |
| Deploy-ul a șters/re-urcat tot | `.ftp-deploy-sync-state.json` a fost șters de pe server | Normal la prima rulare după ștergere; nu-l șterge. |

---

## 13. Securitate

- Folosește **contul FTP dedicat**, limitat la folderul site-ului, nu contul cPanel principal.
- Parolele stau doar în **GitHub Secrets**, niciodată în cod.
- `.htaccess` blochează accesul la fișiere ascunse, `.env`, `.ts`, `package.json` etc. și dezactivează listarea folderelor.
- `ldraw-batch.php` citește **doar** din `ldraw/` (verificare `realpath`, `..` respins), acceptă max. 5 000 de id-uri și 2 MB de body și doar `POST`.
- Testele (`npm test`) nu rulează în CI: depind de `public/ldraw`, care nu e în repo. Rulează-le local înainte de push.
