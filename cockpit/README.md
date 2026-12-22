# Foxx Cockpit

Private editorial tool for foxx.pet. Separate npm package (no dependencies added to the existing Astro workspace). Node.js 22.18+; tested with Node 24. Uses Fastify, vanilla TypeScript and the existing Astro content collections and Makefile. No database or extra hosted service.

## Installation, first run (private preview only)

Commands assume the repository is checked out at /srv/foxx.pet. Keep the existing Astro dependencies installed (root npm install); the Cockpit uses them read-only for isolated builds. Build as the deployment/admin user, not as the service.

```bash
cd /srv/foxx.pet/cockpit
npm ci
npm run build
sudo useradd --system --no-create-home --shell /usr/sbin/nologin foxx-cockpit
sudo install -d -m 0700 /etc/foxx-cockpit
sudo install -m 0600 deploy/cockpit.env.example /etc/foxx-cockpit/cockpit.env
sudo install -m 0644 deploy/apache-access.example.conf /etc/foxx-cockpit/apache-access.conf
sudo install -d /srv/foxx.pet/app/public/cockpit-media
```

Generate your password hash (16+ characters, no password in shell history):

```bash
read -rsp 'Cockpit password: ' pw; echo
printf '%s' "$pw" | npm run --silent password
unset pw
sudoedit /etc/foxx-cockpit/cockpit.env
```

Copy the output's COCKPIT_PASSWORD_HASH value to that file. Do not put credentials in the repository. The systemd manager loads the mode-0600 EnvironmentFile.

Check node path (`command -v node`), available port 4322, and repository permissions. Ensure the dedicated account can traverse/read the checkout and installed dependencies, but cannot modify scripts, package files or application code. Keep existing application secrets (especially any full-access Immich .env key) readable only by their owner; the service unit hides the root and app .env files as well. Initially give it **read access** to app and scripts, and write ACL only for the two content directories needed by publishing; the service unit also constrains its write paths. If ACL support is available:

```bash
sudo setfacl -Rm u:foxx-cockpit:rwX /srv/foxx.pet/app/src/content/blog /srv/foxx.pet/app/public/cockpit-media
sudo find /srv/foxx.pet/app/src/content/blog /srv/foxx.pet/app/public/cockpit-media -type d -exec setfacl -m d:u:foxx-cockpit:rwX {} +
sudo install -m 0644 deploy/foxx-cockpit.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now foxx-cockpit
sudo journalctl -u foxx-cockpit -n 50 --no-pager
```

The service binds only to 127.0.0.1. StateDirectory is created by systemd outside Git. Set the actual wireguard/LAN source CIDRs in /etc/foxx-cockpit/apache-access.conf; it intentionally denies access by default. Check which source IP Apache sees for both networks before allowing them; do not allow arbitrary X-Forwarded-For values. Do not include production certificate secrets in Git.

Resolve cockpit.foxx.pet to the VPS's private WireGuard address via internal DNS at both sites; verify clients can reach that address over the VPN. The vhost is bound to the private address, rather than a wildcard, independently of the source IP allowlist. Check `apache2ctl -S` for conflicts with existing address-specific vhosts (those take precedence over wildcard vhosts). Keep the existing Apache Listen configuration for the public website. Check the certificate SAN includes cockpit.foxx.pet, and expand/renew it if required (the configuration assumes the existing foxx.pet certificate; DNS-01 supports private-only services). Use the existing Apache include convention:

```bash
VPN_IP='<actual-private-WireGuard-IP>' # replace with the numeric private address, never *
printf 'Define FOXX_COCKPIT_IP %s\n%s\n' "$VPN_IP" 'Include /srv/foxx.pet/cockpit/deploy/apache-cockpit.conf' | sudo tee /etc/apache2/sites-available/cockpit.foxx.pet.conf >/dev/null
sudo a2enmod proxy proxy_http headers ssl
sudo a2ensite cockpit.foxx.pet
sudo apache2ctl configtest && sudo systemctl reload apache2
```

Try access from both trusted networks, for example with `curl --resolve "cockpit.foxx.pet:443:$VPN_IP" https://cockpit.foxx.pet/` (use a valid certificate; do not disable TLS verification). Check the access log for the actual client IP. Also test from outside the VPN against the server's public IP with `curl --resolve`; the request must not reach Cockpit at all (it may fail TLS, be denied, or hit an unrelated public vhost). Then sign in using the configured Cockpit password. No CORS is enabled. Every API other than login and the unauthenticated session check needs a session. Writes require a custom same-origin request header and the configured Origin (or same-origin browser Fetch Metadata when Origin is omitted). Secure HttpOnly SameSite=Strict cookie, 12h in-memory sessions, scrypt password hash, login rate limit, restrictive CSP, no public draft/media caching. Restart invalidates all sessions. The private-address vhost and Apache allowlist are separate required layers; not an internet-ready public admin panel without further review (MFA, tighter abuse protections, independent security audit).

## Immich

Create a **new API key on your existing account**, only the permissions required to search image metadata and view image thumbnails/previews. For Immich v3.4.3 the exact required permissions are asset.read (metadata search) and asset.view (thumbnail/preview), verified against the version's controllers. The picker searches timeline images; archived/locked items are not listed. Do not grant full access or asset.download. Cockpit uses POST /api/search/metadata and GET /api/assets/:id/thumbnail?size=thumbnail|preview only. No generic proxy, originals, delete, upload-to-Immich or album mutation endpoint. The key stays server-side. This deliberately can search images accessible to your account, rather than forcing you to transfer/share albums first. Scope is not an album-specific boundary; a compromised Cockpit session could still access your account's permitted media.

Enable by setting COCKPIT_IMMICH_KEY and COCKPIT_IMMICH_URL in the private EnvironmentFile, then restart. No live Immich credentials are needed to run tests or the editorial editor. If image search returns a permission error, check the selected key scopes, not a full-access key.

Selecting/importing a photo imports a **private** resized (up to 1920px) WebP derivative from Immich preview, strips metadata, and does not change the original. File upload is a fallback. Only images referenced by the published Markdown or cover are copied to app/public/cockpit-media, with opaque names unrelated to Immich asset IDs. No automatic deletion of already-published media. Be aware that the chosen public image itself and any visible personal details become public.

## Editing and preview

- New recipe, story, DIY and blank templates.
- Existing published articles open as private editable drafts. Their URL (section, category and slug) remains fixed. Discarding a draft does not delete or unpublish an article.
- Markdown import accepts frontmatter or raw text; the preview updates as you type. Images are local derivatives only, and raw HTML is rejected for publishing.
- The editor derives chapters from top-level H2 headings and generates the existing YAML schema. Existing legacy inline heading ID syntax is normalized on publish. A leading unchaptered section gets an Overview chapter; an article with no H2 gets a Content chapter.
- Astro preview runs the real production build against a private copy of the app/scripts with only the selected draft applied. Installed dependencies are copied (reflink if available), never installed during a build. No other drafts enter the collection. Open the protected preview link when ready. Styles and generated HTML come from Astro; JavaScript is deliberately disabled in a sandboxed preview, so interactive chapter navigation and galleries are not identical to production. Only the newest built preview remains available in a running service; cached build files can be removed from the state builds directory while the service is stopped.
- All draft operations/builds are serialized within one process. Autosave performs revision conflict checks. The currently published file is checked for external edits before a release. Do not run manual deploys or edit other source files during Cockpit builds.

## Take an article offline / restore

- Open an existing article from Published and choose Take offline. This updates only its YAML visibility flag (`hidden: true`), not the body or any unpublished draft edits.
- The next isolated Astro build must omit the direct article route, as well as excluding it from the collections used by all public listings. If the route is still generated, publishing fails closed without deploying the new release.
- The source stays in the repository. Offline lists the hidden articles; Restore online rebuilds the last published version (private draft edits are not included). Publish edits deliberately republishes the edited draft instead.
- Taking offline needs the same configured publish destination, write permissions, backup and explicit confirmation as publishing. It is not a permanent deletion or a privacy-erasure tool: previously published media URLs, Git history, caches and backups may remain accessible.

## Testing the changes against dev.foxx.pet

Use a separate Git worktree/checkout, separate Cockpit state and a dev-only document root if testing deployment. Do not reuse the production Cockpit environment or point a dev publishing process at the production source checkout. The editor displays its configured COCKPIT_PUBLIC_ORIGIN and uses it in deployment confirmations. Example dev values: COCKPIT_REPO=/srv/foxx.pet-dev, COCKPIT_STATE=/var/lib/foxx-cockpit-dev, COCKPIT_PORT=4323, COCKPIT_ORIGIN=http://127.0.0.1:4323 (loopback only, use SSH forwarding), COCKPIT_PUBLIC_ORIGIN=https://dev.foxx.pet, COCKPIT_PUBLISH_DIR=/var/www/dev.foxx.pet/public. Configure permissions and TLS/private access as appropriate; never enable a new public Cockpit vhost. The live Astro dev server must also use the dev checkout if dev.foxx.pet is reverse-proxied to Astro. Test with disposable articles before using real content.

## Enable publishing after preview works

Production publishing is **opt-in**. Check that /var/www/foxx.pet/public is the real existing document root (not a symlink); take a backup, then give the dedicated account write access to its parent for swapping directories, and read/write to the existing public files for cleanup:

```bash
sudo setfacl -m u:foxx-cockpit:rwx /var/www/foxx.pet
sudo setfacl -Rm u:foxx-cockpit:rwX /var/www/foxx.pet/public
sudoedit /etc/foxx-cockpit/cockpit.env
sudoedit /etc/systemd/system/foxx-cockpit.service
```

Uncomment COCKPIT_PUBLISH_DIR and the matching ReadWritePaths line. Reload systemd and restart. Explicit Publish confirmation triggers the same Makefile prod-stage Astro build (no unnecessary Immich gallery sync). The generated article route must exist before publishing. The selected validated article and referenced new media are written back to the existing source tree. No Git push/commit is automatic. A staged public directory is copied onto the live filesystem, permission-normalized, and switched by two directory renames. The previous public release is retained next to the document root as .cockpit-previous-<uuid>; the previous previous release is pruned after success. The tiny interval between the two renames is not fully atomic and may return a brief 404. Deployment exceptions attempt to restore the previous source/release. A kill or machine loss mid-deploy still needs administrator recovery; do not use concurrent manual deployments. Revert the Markdown plus media as appropriate if rolling back the public directory.

The service needs no sudo, root, SSH, Git write credentials, or unrestricted command execution. Only fixed make prod-stage with fixed configured paths is invoked. Build environment excludes the Cockpit API key/password. It does not replace the original make prod-build workflow.

## Local development and tests

```bash
npm ci
npm test
```

Use a test checkout and state directory outside it; configure COCKPIT_ORIGIN=http://127.0.0.1:4322 for loopback-only development. Supply credentials via environment, not source. Run npm run dev. Integration tests use temporary directories, fake Immich and fake build; actual production deployment should first be tested with a private Astro preview on the host.

Not in V1: Gallery Manager, true WYSIWYG round-trip editor, metadata-based Immich album browsing, permanent deletion, multi-user roles, MFA, public access, automated Git commits, automated disaster recovery.
