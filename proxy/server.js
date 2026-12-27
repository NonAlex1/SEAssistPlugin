const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const https = require('https');
const path = require('path');
const { execFile, exec } = require('child_process');

// If a dependency refresh was interrupted halfway, put the old modules back
// before anything below tries to load them.
const MODULES_DIR = path.join(__dirname, 'node_modules');
const OLD_MODULES_DIR = path.join(__dirname, 'node_modules.old');
if (!fs.existsSync(MODULES_DIR) && fs.existsSync(OLD_MODULES_DIR)) {
  fs.renameSync(OLD_MODULES_DIR, MODULES_DIR);
}

const express = require('express');
const cors = require('cors');

// ── Self-update ───────────────────────────────────────────────────────────────
// Increment this integer each time proxy/server.js is changed.
// The update checker reads this value from the raw GitHub file to decide
// whether to apply an update.
const VERSION = 6;
const UPDATE_URL = 'https://raw.githubusercontent.com/NonAlex1/SEAssistPlugin/main/proxy/server.js';

function checkForUpdate() {
  https.get(UPDATE_URL, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      const match = body.match(/^const VERSION = (\d+)/m);
      if (!match) return;
      const remote = parseInt(match[1], 10);
      if (remote <= VERSION) return;
      console.log(`[update] New version available (${VERSION} → ${remote}). Applying…`);
      // Write to a temp file first, then replace atomically to avoid
      // corrupting the file if the process is killed mid-write.
      const tmp = __filename + '.tmp';
      try {
        fs.writeFileSync(tmp, body, 'utf8');
        fs.renameSync(tmp, __filename);
        console.log('[update] Update applied. Restarting…');
        process.exit(0); // Scheduled task (RestartCount=3) will restart us
      } catch (e) {
        console.error('[update] Failed to write update:', e.message);
        try { fs.unlinkSync(tmp); } catch {}
      }
    });
  }).on('error', (err) => {
    console.error('[update] Check failed:', err.message);
  });
}

// ── Self-maintenance ──────────────────────────────────────────────────────────
// Self-update only replaces this file, so installed copies also have to bring
// their dependencies and Windows launcher up to date themselves. Nothing here
// runs from a repository checkout.
const PROXY_DIR = path.join(os.homedir(), '.seassist');
const IS_INSTALLED = path.relative(PROXY_DIR, __dirname) === '';

// Keep PACKAGE in step with proxy/package.json. Raise MIN_VERSIONS to make
// installed proxies reinstall (and increment VERSION).
const PACKAGE = {
  name: 'se-assist-proxy',
  version: '1.0.0',
  private: true,
  dependencies: { cors: '^2.8.5', express: '^4.22.3' },
};
const MIN_VERSIONS = {
  express: '4.22.3',
  'body-parser': '1.20.6',
  'proxy-addr': '2.0.8',
  qs: '6.16.0',
};

function isOlder(version, minimum) {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  const i = a.findIndex((n, k) => n !== b[k]);
  return i !== -1 && a[i] < b[i];
}

function isOutdated(modulesDir) {
  return Object.entries(MIN_VERSIONS).some(([name, minimum]) => {
    try {
      const pkg = fs.readFileSync(path.join(modulesDir, name, 'package.json'), 'utf8');
      return isOlder(JSON.parse(pkg).version, minimum);
    } catch {
      return true;
    }
  });
}

function run(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5 * 60 * 1000, windowsHide: true, ...options },
      (err, _stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
  });
}

// launchd and Task Scheduler start us with a minimal PATH, so look for npm next
// to the running node before relying on PATH.
function runNpm(args, cwd) {
  const nodeDir = path.dirname(process.execPath);
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const env = { ...process.env, [pathKey]: `${nodeDir}${path.delimiter}${process.env[pathKey] || ''}` };
  const cli = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((file) => fs.existsSync(file));
  if (cli) return run(process.execPath, [cli, ...args], { cwd, env });
  const isWin = process.platform === 'win32';
  return run(isWin ? 'npm.cmd' : 'npm', args, { cwd, env, shell: isWin });
}

let refreshing = false;

// Install into a staging folder and swap it in only once it loads, so a failed
// or offline install leaves the working modules untouched.
async function refreshDependencies() {
  if (!IS_INSTALLED || refreshing || !isOutdated(MODULES_DIR)) return;
  refreshing = true;
  const staging = path.join(__dirname, '.deps-staging');
  const stagedModules = path.join(staging, 'node_modules');
  const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true });
  try {
    console.log('[deps] Updating dependencies…');
    remove(staging);
    fs.mkdirSync(staging);
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(PACKAGE, null, 2));
    await runNpm(['install', '--omit=dev', '--no-audit', '--no-fund'], staging);
    await run(process.execPath, ['-e', "require('express'); require('cors')"], { cwd: staging });
    if (isOutdated(stagedModules)) throw new Error('registry did not provide the required versions');

    remove(OLD_MODULES_DIR);
    fs.renameSync(MODULES_DIR, OLD_MODULES_DIR);
    try {
      fs.renameSync(stagedModules, MODULES_DIR);
    } catch (e) {
      fs.renameSync(OLD_MODULES_DIR, MODULES_DIR);
      throw e;
    }
    for (const file of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(staging, file), path.join(__dirname, file));
    }
    remove(OLD_MODULES_DIR);
    remove(staging);
    console.log('[deps] Dependencies updated.');
    // launchd restarts us straight away. Elsewhere the new modules load at the
    // next start, because an older Windows launcher would not restart us.
    if (process.platform === 'darwin' && !loginInProgress) process.exit(0);
  } catch (e) {
    console.error('[deps] Update failed, will retry:', e.message);
  } finally {
    try { remove(staging); } catch {}
    refreshing = false;
  }
}

// Launchers written by earlier installers start node once and exit, which left
// the proxy down after a self-update until the next sign-in. Keep these lines in
// step with install.ps1.
function repairWindowsLauncher() {
  if (!IS_INSTALLED || process.platform !== 'win32') return;
  const vbsPath = path.join(__dirname, 'run-proxy.vbs');
  try {
    if (!fs.existsSync(vbsPath) || fs.readFileSync(vbsPath, 'utf8').includes('Do While')) return;
    fs.writeFileSync(vbsPath, [
      'Set sh = CreateObject("WScript.Shell")',
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'cmd = Chr(34) & WScript.Arguments(0) & Chr(34) & " " & Chr(34) & WScript.Arguments(1) & Chr(34)',
      'Do While fso.FileExists(WScript.Arguments(1))',
      '    sh.Run cmd, 0, True',
      '    WScript.Sleep 5000',
      'Loop',
      '',
    ].join('\r\n'), 'ascii');
    console.log('[launcher] Updated run-proxy.vbs.');
  } catch (e) {
    console.error('[launcher] Could not update run-proxy.vbs:', e.message);
  }
}

// ── Certificate ───────────────────────────────────────────────────────────────
// Each computer generates its own self-signed certificate for localhost and
// trusts it for the current user, so the private key never leaves the machine.
// Earlier installs share one certificate whose key was published. This lives in
// server.js because self-update delivers only this file.
const LOCAL_PEM = path.join(PROXY_DIR, 'seassist-local.pem'); // key + certificate
const SHARED_CRT = path.join(PROXY_DIR, 'seassist.crt');
const SHARED_KEY = path.join(PROXY_DIR, 'seassist.key');
const SHARED_FINGERPRINT =
  '5F:E3:DF:29:3B:1C:69:EF:18:F1:E2:47:75:00:40:9C:2A:2C:26:2B:8C:9C:E7:93:88:9C:2D:CE:3F:C4:58:BC';
const DAY_MS = 24 * 60 * 60 * 1000;

// Minimal DER encoding: just enough for one X.509 certificate.
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const length = [];
  for (let n = body.length; n > 0; n >>= 8) length.unshift(n & 0xff);
  const header = body.length < 128 ? [tag, body.length] : [tag, 0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from(header), body]);
}
const seq = (...parts) => der(0x30, ...parts);
const bytes = (...values) => Buffer.from(values);
function oid(dotted) {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const out = [first * 40 + second];
  for (let n of rest) {
    const group = [n & 0x7f];
    while ((n >>= 7)) group.unshift(0x80 | (n & 0x7f));
    out.push(...group);
  }
  return der(0x06, Buffer.from(out));
}
const utcTime = (date) =>
  der(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));

function createCertificate() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), der(0x05)); // SHA-256 with RSA
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('SE Assist Local Proxy')))));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x3f) | 0x40; // positive, no leading zero
  const notBefore = new Date(Date.now() - DAY_MS);
  const notAfter = new Date(notBefore.getTime() + 825 * DAY_MS); // Apple's limit
  const critical = der(0x01, bytes(0xff));
  const extension = (id, value, ...flags) => seq(oid(id), ...flags, der(0x04, value));
  const extensions = seq(
    extension('2.5.29.19', seq(), critical),                               // not a CA
    extension('2.5.29.15', der(0x03, bytes(5, 0xa0)), critical),           // signature, key encipherment
    extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'))),                 // server authentication
    extension('2.5.29.17', seq(der(0x82, Buffer.from('localhost')), der(0x87, bytes(127, 0, 0, 1)))),
  );
  const tbs = seq(
    der(0xa0, der(0x02, bytes(2))), der(0x02, serial), algorithm, name,
    seq(utcTime(notBefore), utcTime(notAfter)), name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, extensions),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, algorithm, der(0x03, bytes(0), signature));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

const thumbprint = (certFile) =>
  new crypto.X509Certificate(fs.readFileSync(certFile)).fingerprint.replace(/:/g, '');
const loginKeychain = () => path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db');

// Both systems ask the user to confirm before they add a trusted certificate.
function trustCertificate(certFile) {
  if (process.platform === 'darwin') {
    return run('security', ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', loginKeychain(), certFile],
      { windowsHide: false });
  }
  if (process.platform === 'win32') {
    return run('certutil', ['-user', '-addstore', 'Root', certFile], { windowsHide: false });
  }
  return Promise.reject(new Error(`Cannot trust a certificate on ${process.platform}`));
}

function isTrusted(certFile) {
  const check = process.platform === 'win32'
    ? run('certutil', ['-user', '-store', 'Root', thumbprint(certFile)])
    : run('security', ['verify-cert', '-c', certFile, '-p', 'ssl', '-n', 'localhost', '-L']);
  return check.then(() => true, () => false);
}

function activeCertificate() {
  if (fs.existsSync(LOCAL_PEM)) {
    const pem = fs.readFileSync(LOCAL_PEM);
    return { cert: pem, key: pem };
  }
  if (fs.existsSync(SHARED_CRT) && fs.existsSync(SHARED_KEY)) {
    return { cert: fs.readFileSync(SHARED_CRT), key: fs.readFileSync(SHARED_KEY) };
  }
  return null;
}

// 'shared' and 'expiring' make the task pane offer an update.
function certificateStatus() {
  try {
    const cert = new crypto.X509Certificate(activeCertificate().cert);
    if (cert.fingerprint256 === SHARED_FINGERPRINT) return 'shared';
    return Date.parse(cert.validTo) - Date.now() < 30 * DAY_MS ? 'expiring' : 'ok';
  } catch {
    return 'ok';
  }
}

// The new certificate replaces the old one only after the system trusts it, so a
// cancelled or blocked prompt leaves the proxy working as before.
async function setupCertificate() {
  const pendingCrt = path.join(PROXY_DIR, 'pending.crt');
  const pendingPem = path.join(PROXY_DIR, 'pending.pem');
  if (fs.existsSync(LOCAL_PEM) && certificateStatus() === 'ok') {
    fs.writeFileSync(pendingCrt, new crypto.X509Certificate(fs.readFileSync(LOCAL_PEM)).toString());
    const trusted = await isTrusted(pendingCrt);
    fs.rmSync(pendingCrt, { force: true });
    if (trusted) return;
  }
  try {
    const { cert, key } = createCertificate();
    fs.writeFileSync(pendingCrt, cert);
    fs.writeFileSync(pendingPem, key + cert, { mode: 0o600 });
    await trustCertificate(pendingCrt);
    if (!(await isTrusted(pendingCrt))) throw new Error('The certificate was not trusted');
    fs.renameSync(pendingPem, LOCAL_PEM);
    fs.rmSync(SHARED_CRT, { force: true });
    fs.rmSync(SHARED_KEY, { force: true });
  } finally {
    fs.rmSync(pendingCrt, { force: true });
    fs.rmSync(pendingPem, { force: true });
  }
}

async function removeCertificate() {
  if (!fs.existsSync(LOCAL_PEM)) return;
  const crt = path.join(PROXY_DIR, 'remove.crt');
  fs.writeFileSync(crt, new crypto.X509Certificate(fs.readFileSync(LOCAL_PEM)).toString());
  try {
    const sha1 = thumbprint(crt);
    if (process.platform === 'win32') {
      await run('certutil', ['-user', '-delstore', 'Root', sha1], { windowsHide: false });
    } else if (process.platform === 'darwin') {
      await run('security', ['remove-trusted-cert', crt], {});
      await run('security', ['delete-certificate', '-Z', sha1, loginKeychain()], {});
    }
  } finally {
    fs.rmSync(crt, { force: true });
  }
}

const SF_ORG_ALIAS = 'seassist-plugin';
const SF_INSTANCE_URL = 'https://extremesaas.my.salesforce.com';

// Find sf CLI binary (cross-platform)
function findSfCli() {
  const { spawnSync } = require('child_process');
  const isWin = process.platform === 'win32';
  // On Windows, npm-installed CLIs live as <name>.cmd on PATH
  const sfExe = isWin ? 'sf.cmd' : 'sf';
  const probe = spawnSync(sfExe, ['--version'], { stdio: 'ignore', shell: isWin, timeout: 5000 });
  if (probe.status === 0) return sfExe;

  // Unix: also check known install paths (Homebrew, system)
  if (!isWin) {
    for (const c of ['/opt/homebrew/bin/sf', '/usr/local/bin/sf', '/usr/bin/sf']) {
      if (fs.existsSync(c)) return c;
    }
  }
  return null;
}

// Run an sf command with --json and return the parsed output
function runSfJson(sfBin, args) {
  return new Promise((resolve, reject) => {
    // NO_COLOR + TERM=dumb prevent sf from injecting ANSI escape codes into --json output
    const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb' };
    execFile(sfBin, [...args, '--json'], { env, shell: process.platform === 'win32' }, (err, stdout) => {
      try {
        // 1. Strip all ANSI/VT escape sequences (e.g. \x1b[0m injected by sf)
        // 2. Strip BOM (\uFEFF) and other C0/C1 control chars except \t \n \r
        const cleaned = stdout
          .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '') // ANSI sequences
          .replace(/\uFEFF/g, '')                                   // BOM
          .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');     // stray control chars

        // Find the outermost JSON object — skip any warning lines that precede it
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start === -1 || end === -1 || end <= start) {
          return reject(new Error(`No JSON object found in sf ${args.join(' ')} output`));
        }
        resolve(JSON.parse(cleaned.slice(start, end + 1)));
      } catch (e) {
        // Never include stdout here: it can contain the access token
        reject(new Error(`Failed to parse sf ${args.join(' ')} output`));
      }
    });
  });
}

// A real Salesforce session token starts with the org id: 00D...!...
const isAccessToken = (t) => typeof t === 'string' && /^00D[A-Za-z0-9]+![A-Za-z0-9._]+$/.test(t);

// Get access token from sf CLI for stored org
async function getSfToken(sfBin) {
  const target = ['--target-org', SF_ORG_ALIAS];
  const display = (await runSfJson(sfBin, ['org', 'display', ...target]))?.result;

  // The CLI keeps returning the old token after the refresh token expires,
  // so only trust it when the org is actually connected.
  const status = display?.connectedStatus;
  if (status && status !== 'Connected') {
    throw new Error(`Salesforce CLI login is not usable: ${status}`);
  }

  // Older CLIs include the token here; newer ones return "[REDACTED] ..."
  if (isAccessToken(display?.accessToken)) return display.accessToken;

  const shown = await runSfJson(sfBin, ['org', 'auth', 'show-access-token', ...target]);
  if (isAccessToken(shown?.result?.accessToken)) return shown.result.accessToken;
  throw new Error('No access token available from sf CLI');
}

const app = express();
const PORT = 3002;
const SF_HOST = 'extremesaas.my.salesforce.com';
const SF_API_BASE = '/services/data/v59.0';
const TOKEN_FILE = path.join(__dirname, '.token');

// Load persisted token on startup
let sessionToken = null;
if (fs.existsSync(TOKEN_FILE)) {
  try {
    sessionToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    console.log('Loaded persisted session token.');
  } catch (_) {}
}

const ALLOWED_ORIGINS = [
  'https://localhost:3000',
  'https://127.0.0.1:3000',
  'https://nonalex1.github.io',
];

app.use(cors({
  origin: ALLOWED_ORIGINS,
  credentials: true,
}));

// Allow private network access from public GitHub Pages origin
// (Chrome's Private Network Access policy blocks public→private requests without this)
app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  next();
});

app.use(express.json());

// ── Auth endpoints ──────────────────────────────────────────────────────────

app.get('/api/health', (_req, res) => {
  const sfBin = findSfCli();
  res.json({
    ok: true,
    authenticated: !!sessionToken,
    sfCliAvailable: !!sfBin,
    platform: process.platform,
    certificate: IS_INSTALLED ? certificateStatus() : 'ok',
  });
});

// ── Certificate update ──────────────────────────────────────────────────────

let certUpdate = { pending: false, failed: false };

app.get('/api/cert/status', (_req, res) => {
  res.json({ certificate: certificateStatus(), ...certUpdate });
});

app.post('/api/cert/update', (req, res) => {
  // CORS does not stop another website from sending a bare POST, which would
  // raise a system trust prompt, so require the add-in's origin.
  if (!ALLOWED_ORIGINS.includes(req.headers.origin)) return res.status(403).json({ error: 'Origin not allowed' });
  if (!IS_INSTALLED) return res.status(409).json({ error: 'Not an installed proxy' });
  res.status(202).json({ ok: true });
  if (certUpdate.pending) return;

  certUpdate = { pending: true, failed: false };
  setupCertificate()
    .then(() => {
      httpsServer.setSecureContext(activeCertificate()); // no restart needed
      certUpdate = { pending: false, failed: false };
      console.log('[cert] Now using this computer\'s own certificate.');
    })
    .catch((e) => {
      certUpdate = { pending: false, failed: true };
      console.error('[cert] Update failed:', e.message);
    });
});

// ── SF CLI OAuth flow ───────────────────────────────────────────────────────

let loginInProgress = false;

app.post('/api/login/start', async (_req, res) => {
  const sfBin = findSfCli();
  if (!sfBin) return res.status(503).json({ error: 'sf CLI not found. Run: brew install sf' });
  if (loginInProgress) return res.json({ ok: true, status: 'pending' });

  loginInProgress = true;
  res.json({ ok: true, status: 'started' });

  // First try re-using an existing cached org token
  try {
    const token = await getSfToken(sfBin);
    sessionToken = token;
    fs.writeFileSync(TOKEN_FILE, token, 'utf8');
    loginInProgress = false;
    console.log('Re-used cached sf CLI token.');
    return;
  } catch (e) {
    console.log(`No usable cached token, opening browser login. ${e.message}`);
  }

  // Full browser OAuth login — keep loginInProgress=true until token is stored
  execFile(sfBin, ['org', 'login', 'web',
    '--instance-url', SF_INSTANCE_URL,
    '--alias', SF_ORG_ALIAS,
    '--json',
  ], { shell: process.platform === 'win32' }, async (err, stdout, stderr) => {
    if (err) {
      console.error('sf org login web failed:', stderr);
      loginInProgress = false;
      return;
    }
    try {
      const token = await getSfToken(sfBin);
      sessionToken = token;
      fs.writeFileSync(TOKEN_FILE, token, 'utf8');
      console.log('SF CLI OAuth complete — token stored.');
    } catch (e) {
      console.error('Failed to retrieve token after login:', e.message);
    } finally {
      loginInProgress = false;   // only clear AFTER token is set (or failed)
    }
  });
});

app.get('/api/login/status', (_req, res) => {
  res.json({ authenticated: !!sessionToken, pending: loginInProgress });
});

// ── Manual token (fallback) ─────────────────────────────────────────────────

app.post('/api/auth', (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token required' });
  sessionToken = token.trim();
  fs.writeFileSync(TOKEN_FILE, sessionToken, 'utf8');
  res.json({ ok: true });
});

app.delete('/api/auth', (_req, res) => {
  sessionToken = null;
  if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
  res.json({ ok: true });
});

// ── Salesforce REST API proxy ───────────────────────────────────────────────

app.use('/api/sf', (req, res) => {
  if (!sessionToken) {
    return res.status(401).json({ error: 'Not authenticated. Please set your Salesforce session token.' });
  }

  const sfPath = SF_API_BASE + req.path;
  const queryString = new URLSearchParams(req.query).toString();
  const fullPath = queryString ? `${sfPath}?${queryString}` : sfPath;

  const options = {
    hostname: SF_HOST,
    path: fullPath,
    method: req.method,
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      Cookie: `sid=${sessionToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  };

  const sfReq = https.request(options, (sfRes) => {
    // If SF says session expired, clear the token so UI can prompt for a new one
    if (sfRes.statusCode === 401) {
      sessionToken = null;
      if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
      console.warn('Session expired — token cleared.');
    }
    res.status(sfRes.statusCode);
    Object.entries(sfRes.headers).forEach(([k, v]) => {
      if (k.toLowerCase() !== 'transfer-encoding') res.setHeader(k, v);
    });
    sfRes.pipe(res);
  });

  sfReq.on('error', (err) => {
    console.error('SF proxy error:', err.message);
    res.status(502).json({ error: 'Proxy error: ' + err.message });
  });

  if (['POST', 'PATCH', 'PUT'].includes(req.method) && req.body) {
    sfReq.write(JSON.stringify(req.body));
  }
  sfReq.end();
});

// ── Start (HTTPS) ───────────────────────────────────────────────────────────

let httpsServer;

function startServer() {
  const certificate = activeCertificate();
  if (!certificate) {
    console.error(`No certificate found in ${PROXY_DIR}. Run the SE Assist installer again.`);
    process.exit(1);
  }
  httpsServer = https.createServer(certificate, app);

  httpsServer.listen(PORT, '127.0.0.1', () => {
    console.log(`SE Assist proxy v${VERSION} listening on https://127.0.0.1:${PORT}`);
    console.log(`Authenticated: ${!!sessionToken}`);

    // Check for update 10 s after startup (non-blocking), then every 6 hours
    setTimeout(checkForUpdate, 10_000);
    setInterval(checkForUpdate, 6 * 60 * 60 * 1000);

    repairWindowsLauncher();
    setTimeout(refreshDependencies, 30_000);
    setInterval(refreshDependencies, 6 * 60 * 60 * 1000);
  });
}

// The installers and uninstallers call these; otherwise serve.
const command = { '--setup-cert': setupCertificate, '--remove-cert': removeCertificate }[process.argv[2]];
if (command) {
  command().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
} else {
  startServer();
}
