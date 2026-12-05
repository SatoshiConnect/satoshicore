// Static-export verification tests. Run against ./out after `next build`.
// These assert the constraints required for a GitHub Pages deployment:
// plain static files, correct asset paths, and no server-only artifacts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const OUT = process.argv[2] || join(process.cwd(), 'out');

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
  );
}

const files = walk(OUT);

test('static export exists', () => {
  assert.ok(statSync(OUT).isDirectory(), 'out/ directory missing');
  assert.ok(existsSync(join(OUT, 'index.html')), 'index.html missing');
  assert.ok(existsSync(join(OUT, 'build-manifest.json')), 'build-manifest.json missing');
});

test('no Node.js server artifacts in output', () => {
  const forbidden = ['.env', '.pem', '.key', 'server.js', '.node'];
  for (const f of files) {
    for (const suffix of forbidden) {
      assert.ok(!f.endsWith(suffix), `forbidden artifact in output: ${f}`);
    }
  }
});

test('all required public pages rendered as HTML', () => {
  for (const page of ['index.html', 'wallet/index.html', 'messenger-embed/index.html', 'docs/index.html', 'status/index.html', 'charts/index.html']) {
    assert.ok(existsSync(join(OUT, page)), `missing static page: ${page}`);
  }
});

test('Charts is linked in navigation and clearly uses local CSV data without a live feed', () => {
  const html = readFileSync(join(OUT, 'charts/index.html'), 'utf8');
  assert.match(readFileSync(join(OUT, 'index.html'), 'utf8'), /href="\/charts\/"[^>]*>Charts<\/a>/);
  assert.match(html, /Import CSV/);
  assert.match(html, /No market feed is connected/);
  assert.match(html, /Saved chart data is stored locally in this browser and is not uploaded/);
  assert.match(html, /TradingView Lightweight Charts/);
});

test('HTML references assets with consistent base path', () => {
  const indexPath = join(OUT, 'index.html');
  const html = readFileSync(indexPath, 'utf8');
  const scriptSrcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scriptSrcs.length > 0, 'no scripts found in index.html');

  // Detect the base path actually used by the build (e.g. /satoshicore for
  // github.io preview builds, empty for custom-domain builds) so the test
  // works for both without depending on build-time env.
  const firstLocal = scriptSrcs.find((s) => !/^https?:/.test(s));
  const basePath = firstLocal.match(/^([^"]*?)\/_next\//)?.[1] || '';

  for (const src of scriptSrcs) {
    if (/^https?:/.test(src)) continue; // external CDN allowed
    assert.ok(
      src.startsWith(`${basePath}/_next/`),
      `asset path ${src} is inconsistent with detected base path "${basePath}"`
    );
  }

  // Every referenced local script must actually exist in the output.
  for (const src of scriptSrcs) {
    if (/^https?:/.test(src)) continue;
    const rel = src.startsWith('/') ? src.slice(basePath.length + 1) : src;
    assert.ok(existsSync(join(OUT, rel)), `referenced asset missing from output: ${src}`);
  }
});

test('no obvious secrets or key material in output', () => {
  const secretPatterns = [
    /ghp_[A-Za-z0-9]{36}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/
  ];
  for (const f of files) {
    if (!/\.(html|js|css|json|txt|xml|svg)$/.test(f)) continue;
    const content = readFileSync(f, 'utf8');
    for (const re of secretPatterns) {
      assert.ok(!re.test(content), `potential secret matched in ${relative(process.cwd(), f)}`);
    }
  }
});

// ----------------------------- PWA assets --------------------------------
// The wallet is installable from the static export: a manifest, an offline
// shell service worker and icons must ship as plain files next to the pages.

test('build provenance identifies commit, safe flags and exact page/SW hashes', () => {
  const manifest = JSON.parse(readFileSync(join(OUT, 'build-manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.match(manifest.commit, /^[a-f0-9]{40}$/);
  assert.equal(typeof manifest.workingTreeDirty, 'boolean');
  assert.equal(typeof manifest.environment.chatRelayEnabled, 'boolean');
  assert.equal(typeof manifest.environment.firebaseConfigured, 'boolean');
  assert.equal(typeof manifest.environment.webPushConfigured, 'boolean');
  for (const name of ['index.html', 'sw.js']) {
    assert.match(manifest.files?.[name] || '', /^[a-f0-9]{64}$/, `missing hash for ${name}`);
    const actual = createHash('sha256').update(readFileSync(join(OUT, name))).digest('hex');
    assert.equal(manifest.files[name], actual, `${name} hash must match exported bytes`);
  }
  assert.doesNotMatch(JSON.stringify(manifest), /AIza|private|secret|token/i,
    'manifest must not serialize credentials or secret values');
});

test('PWA manifest is present, installable and subpath-safe', () => {
  // .json deliberately: the production static host serves unknown extensions
  // as text/plain, which is not a manifest MIME type.
  const manifestPath = join(OUT, 'manifest.json');
  assert.ok(existsSync(manifestPath), 'manifest.json missing from export');
  const homepage = readFileSync(join(OUT, 'index.html'), 'utf8');
  assert.ok(homepage.includes('manifest.json'), 'layout must link the manifest as manifest.json');
  assert.match(homepage, /Install app|Add to Home Screen/, 'install control and iOS instructions must ship');
  const walletBundle = files
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\\n');
  assert.match(walletBundle, /Protect this device’s storage/, 'storage persistence control must ship');
  assert.match(walletBundle, /Used by this site/, 'local storage usage must be visible');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name, 'name/short_name required for install');
  assert.equal(manifest.start_url, './', 'start_url must open the wallet on the homepage and stay relative');
  assert.equal(manifest.scope, './', 'scope must stay relative for subpath hosting');
  assert.equal(manifest.id, './', 'the installed app identity is the site root');
  assert.ok(!manifest.start_url.startsWith('/'), 'absolute start_url breaks the base path');

  assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 2,
    'launcher shortcuts should ship in the manifest');
  for (const shortcut of manifest.shortcuts) {
    assert.ok(shortcut.name && shortcut.url, 'each shortcut needs a name and URL');
    assert.ok(!shortcut.url.startsWith('/'), `shortcut must work under a basePath: ${shortcut.url}`);
  }
  assert.deepEqual(manifest.share_target, {
    action: 'share/',
    method: 'POST',
    enctype: 'application/x-www-form-urlencoded',
    params: { title: 'title', text: 'text', url: 'url' },
  }, 'share target POST is rendered by the service worker without reaching the host');
  assert.ok(existsSync(join(OUT, 'share/index.html')), 'share review page missing from export');
  assert.ok(existsSync(join(OUT, 'share-copy.js')), 'share copy script missing from export');
  assert.ok(existsSync(join(OUT, 'share-copy.js')), 'share copy script missing from export');
  assert.ok(existsSync(join(OUT, 'share-copy.js')), 'safe share renderer must ship as a same-origin asset');

  const sizes = new Set(manifest.icons.map((i) => i.sizes));
  assert.ok(sizes.has('192x192') && sizes.has('512x512'), '192 and 512 icons required');
  for (const icon of manifest.icons) {
    assert.ok(existsSync(join(OUT, icon.src)), `icon missing from export: ${icon.src}`);
  }
});

test('offline shell service worker ships and never caches other origins', () => {
  const swPath = join(OUT, 'sw.js');
  assert.ok(existsSync(swPath), 'sw.js missing from export');
  const sw = readFileSync(swPath, 'utf8');

  assert.ok(existsSync(join(OUT, 'offline.html')), 'offline.html missing from export');
  assert.match(sw, /url\.origin !== self\.location\.origin/, 'cross-origin requests must be ignored');
  assert.match(sw, /request\.method !== 'GET'/, 'non-GET requests must never be intercepted');
  assert.doesNotMatch(sw, /gateway\.satoshicore\.org|satoshicore\.org\/v1/, 'worker must not name a money endpoint');
});

test('service worker never intercepts same-origin API or dynamic core routes', () => {
  const sw = readFileSync(join(OUT, 'sw.js'), 'utf8');
  assert.match(sw, /isDynamicApiPath/);
  assert.match(sw, /\/\(\?:api\|v1\)/, 'API and indexer prefixes must be excluded');
  assert.match(sw, /if \(isDynamicApiPath\(url\.pathname\)\) return;/,
    'API paths must bypass respondWith and all Cache API paths');
  assert.match(sw, /nsat-pwa-v7/, 'cache version must change when offline behavior changes');
});

test('offline shell precache list resolves inside the export', () => {
  const sw = readFileSync(join(OUT, 'sw.js'), 'utf8');
  const list = sw.match(/const SHELL = \[([\s\S]*?)\];/)?.[1];
  assert.ok(list, 'service worker has no SHELL list');

  const paths = [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  assert.ok(paths.length >= 5, `SHELL list looks incomplete (${paths.length} entries)`);

  for (const p of paths) {
    // The install handler resolves each entry against the registration scope,
    // so every entry must be relative and must exist in the export — otherwise
    // the offline shell promises a page it cannot show.
    assert.ok(!/^(https?:)?\/\//.test(p) && !p.startsWith('/'), `SHELL entry "${p}" is not relative to the scope`);
    const rel = p === '' ? 'index.html' : p.endsWith('/') ? `${p}index.html` : p;
    assert.ok(existsSync(join(OUT, rel)), `SHELL precaches ${p} but ${rel} is not in the export`);
  }
  assert.ok(paths.includes('wallet/'), 'the wallet itself must be part of the offline shell');
  assert.ok(paths.includes('share/'), 'the share review page must be available offline after a share is received');
  assert.ok(paths.includes('offline.html'), 'offline.html must be part of the offline shell');
});

test('security, terms and privacy pages ship and are linked from the footer', () => {
  for (const page of ['security', 'terms', 'privacy']) {
    assert.ok(existsSync(join(OUT, page, 'index.html')), `missing /${page}/ page`);
    const html = readFileSync(join(OUT, page, 'index.html'), 'utf8');
    assert.ok(html.includes(`href="/${page}/"`) || html.includes(`href="/${page}"`), `no nav link to /${page}/`);
  }

  // The legal pages are drafts and must say so — an unmarked "Terms" page is a
  // legal claim the project cannot make yet.
  for (const page of ['terms', 'privacy']) {
    assert.match(
      readFileSync(join(OUT, page, 'index.html'), 'utf8'),
      /draft/i,
      `/${page}/ must be marked as a draft`
    );
  }

  const footer = readFileSync(join(OUT, 'index.html'), 'utf8');
  for (const href of ['/security/', '/terms/', '/privacy/']) {
    assert.ok(footer.includes(`href="${href}"`), `footer missing ${href}`);
  }
});

test('Google sign-in disclosures, setup UI, and targeted CSP ship in the static export', () => {
  const privacy = readFileSync(join(OUT, 'privacy/index.html'), 'utf8');
  assert.match(privacy, /website account sign-in is required to open the wallet/i);
  assert.doesNotMatch(privacy, /Google sign-in is optional|wallet also opens without a website account|sign-in optionally identifies/i);
  assert.match(privacy, /Signing out ends that session/);
  assert.match(privacy, /does not request Gmail mailbox access/);
  // Sign-in itself sends no wallet data; a public address is stored only when
  // the user links one, and the disclosure has to say both things.
  assert.match(privacy, /does not send the wallet name, seed, password, balance or history/);
  assert.match(privacy, /a wallet address is stored only if you choose to link one/);
  assert.match(privacy, /Remember this device/);
  assert.match(privacy, /never unlocks the wallet/);
  assert.match(privacy, /Do not enable it on a shared device/);
  assert.match(privacy, /Linked wallet address \(optional\)/);
  assert.match(privacy, /Wallet address link \(only when you link one\)/);
  assert.match(privacy, /Device unlock \(only if you turn it on\)/);
  assert.match(privacy, /no face or fingerprint image\/template is available to or sent by this site/i);
  const security = readFileSync(join(OUT, 'security/index.html'), 'utf8');
  const terms = readFileSync(join(OUT, 'terms/index.html'), 'utf8');
  assert.match(terms, /website account sign-in is required/i);
  assert.doesNotMatch(terms, /Google sign-in is optional|wallet also opens without an account/i);
  assert.match(security, /website account sign-in is not wallet custody/i);
  assert.doesNotMatch(security, /Google sign-in is optional|wallet also opens without a website account/i);
  assert.match(security, /Optional device unlock/);
  assert.match(security, /Face ID, fingerprint, Windows Hello/);

  const clientBundles = files
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');
  assert.match(clientBundles, /Website account/);
  assert.match(clientBundles, /This does not unlock, back up, or sync your NSAT wallet/);
  assert.match(clientBundles, /Account sign-in is not configured in this build/);
  assert.match(clientBundles, /wallet cannot be opened until it is enabled/);
  assert.match(clientBundles, /Remember this device/);
  assert.match(clientBundles, /stay signed in to this website on this browser/);
  assert.match(clientBundles, /Set up Face ID \/ device unlock/);
  assert.match(clientBundles, /Unlock with this device/);
  assert.match(clientBundles, /Watch only/);
  assert.match(clientBundles, /sending still needs the wallet password and key on the device that signs/);

  const home = readFileSync(join(OUT, 'index.html'), 'utf8');
  const csp = home.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1]
    ?.replaceAll('&#x27;', "'");
  assert.ok(csp, 'static shell must include its site CSP');
  const scriptSrc = csp.match(/(?:^|;\s*)script-src\s+([^;]+)/)?.[1] || '';
  assert.ok(scriptSrc.split(/\s+/).includes('https://apis.google.com'));
  const frameSrc = csp.match(/(?:^|;\s*)frame-src\s+([^;]+)/)?.[1] || '';
  const frameOrigins = frameSrc.split(/\s+/);
  assert.ok(frameOrigins.includes('https://accounts.google.com'));
  assert.ok(frameOrigins.includes('https://*.firebaseapp.com'));
  assert.ok(!frameOrigins.includes('https:'), 'auth iframe policy must not permit every HTTPS frame');
});

test('the homepage IS the wallet, not a landing page', () => {
  const home = readFileSync(join(OUT, 'index.html'), 'utf8');

  // The wallet shell renders at "/" itself. A signed-out browser gets the
  // required account gate. Create/import forms exist in the bundle but must
  // not render before account sign-in.
  assert.match(home, /nw-root/, 'homepage does not render the wallet shell');
  assert.match(home, /nw-gate/, 'signed-out homepage does not offer the wallet gate');
  assert.match(home, /Open your wallet/, 'the gate must name what it does');
  // The buttons themselves are client-side (the gate reports the in-flight
  // session check in the static HTML), so they are asserted in the bundle below.
  assert.match(home, /Checking sign-in session|Account sign-in is not configured/,
    'the gate must show auth loading or an explicit configuration blocker');
  assert.doesNotMatch(home, /Create a New Wallet/, 'wallet forms must not render before sign-in');
  assert.doesNotMatch(home, /Import Existing Wallet/, 'wallet import must not render before sign-in');
  assert.match(home, /href="\/download\/?"/, 'homepage has no browser-extension action');

  // The actions still ship in the client bundle, so signing in needs no reload.
  const walletBundle = files
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');
  assert.match(walletBundle, /Continue with Google/, 'wallet bundle cannot start a session');
  assert.doesNotMatch(walletBundle, /Use without an account/, 'account gate must not offer a bypass');
  assert.doesNotMatch(walletBundle, /onUseStandalone|setStandalone/,
    'wallet bundle must not contain a client-side account-gate bypass');
  assert.match(walletBundle, /Account sign-in is not configured in this build/,
    'unconfigured auth must show a blocker instead of opening an accountless wallet');
  assert.match(walletBundle, /Create a New Wallet/, 'wallet bundle lost its create action');
  assert.match(walletBundle, /Import Existing Wallet/, 'wallet bundle lost its import action');

  // No intermediate marketing/entry page may sit in front of the wallet.
  assert.doesNotMatch(home, /Open NSAT Wallet/, 'the old landing CTA is still on the homepage');

  assert.ok(existsSync(join(OUT, 'download/index.html')), 'download page missing from export');
  assert.ok(existsSync(join(OUT, 'wallet/index.html')), 'wallet alias route missing from export');
});
