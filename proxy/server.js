const fs = require('fs');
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
const VERSION = 5;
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
  res.json({ ok: true, authenticated: !!sessionToken, sfCliAvailable: !!sfBin, platform: process.platform });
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

// ── Start (HTTPS using PKI-signed certificate) ──────────────────────────────

const certFile  = path.join(PROXY_DIR, 'seassist.crt');
const keyFile   = path.join(PROXY_DIR, 'seassist.key');

if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
  console.error(`Certificate or key not found in ${PROXY_DIR}.`);
  console.error('Expected: seassist.crt and seassist.key');
  process.exit(1);
}

const httpsServer = require('https').createServer(
  { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) },
  app
);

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
