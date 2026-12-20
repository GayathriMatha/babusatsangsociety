/**
 * Checks Zoho Mail for an existing signup email.
 * Secrets stay in .env — never send them to the browser.
 */
import http from 'http';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const envPath = join(root, '.env');
const storeDir = join(root, 'data');
const storePath = join(storeDir, 'registered-emails.json');
const PORT = Number(process.env.DUPLICATE_CHECK_PORT || 8788);

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
}

loadEnvFile(envPath);

const CLIENT_ID = process.env.ZOHO_CLIENT_ID || '';
const CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET || '';
const REFRESH_TOKEN = process.env.ZOHO_REFRESH_TOKEN || '';
const ACCOUNT_ID = process.env.ZOHO_ACCOUNT_ID || '';
const ACCOUNTS_URL = process.env.ZOHO_ACCOUNTS_URL || 'https://accounts.zoho.com';
const MAIL_URL = process.env.ZOHO_MAIL_URL || 'https://mail.zoho.com';

const ALLOWED_ORIGINS = new Set([
  'https://gayathrimatha.github.io',
  'https://comm-babusatsangsociety.github.io',
  'https://register.babusatsangsociety.org',
  'http://register.babusatsangsociety.org',
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    return (
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
      (url.protocol === 'http:' || url.protocol === 'https:')
    );
  } catch {
    return false;
  }
}

let cachedToken = '';
let tokenExpiresAt = 0;

function normalizeEmail(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function loadReserved() {
  if (!existsSync(storePath)) return new Set();
  try {
    const list = JSON.parse(readFileSync(storePath, 'utf8'));
    return new Set((Array.isArray(list) ? list : []).map(normalizeEmail).filter(Boolean));
  } catch {
    return new Set();
  }
}

function saveReserved(set) {
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(storePath, JSON.stringify([...set].sort(), null, 2));
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) ? origin : 'https://register.babusatsangsociety.org';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Content-Type': 'application/json',
  };
}

function send(res, status, body, origin) {
  res.writeHead(status, corsHeaders(origin));
  res.end(JSON.stringify(body));
}

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) {
    throw new Error('Zoho credentials missing');
  }

  const params = new URLSearchParams({
    refresh_token: REFRESH_TOKEN,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
  });
  const res = await fetch(`${ACCOUNTS_URL}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(data.error || 'Could not refresh Zoho token');
  }
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 120) * 1000;
  return cachedToken;
}

function decodeMailText(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

async function zohoGet(token, path, params = {}) {
  const url = new URL(`${MAIL_URL}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Zoho-oauthtoken ${token}`,
    },
  });
  const data = await res.json();
  if (data.status?.code && data.status.code !== 200) {
    throw new Error(data.status.description || 'Zoho request failed');
  }
  return data;
}

async function messageContainsEmail(token, row, email) {
  const preview = decodeMailText(`${row.subject || ''} ${row.summary || ''}`);
  if (preview.includes(email)) return true;
  if (!row.folderId || !row.messageId) return false;
  const data = await zohoGet(
    token,
    `/api/accounts/${ACCOUNT_ID}/folders/${row.folderId}/messages/${row.messageId}/content`
  );
  return decodeMailText(data.data?.content || '').includes(email);
}

async function zohoHasEmail(email) {
  const token = await getAccessToken();

  for (const searchKey of [`entire:${email}`, `content:${email}`, `entire:"${email}"`]) {
    const data = await zohoGet(token, `/api/accounts/${ACCOUNT_ID}/messages/search`, {
      searchKey,
      limit: 20,
      receivedTime: Date.now() + 60_000,
    });
    const rows = Array.isArray(data.data) ? data.data : [];
    for (const row of rows) {
      if (await messageContainsEmail(token, row, email)) return true;
    }
  }

  let start = 1;
  while (start <= 200) {
    const data = await zohoGet(token, `/api/accounts/${ACCOUNT_ID}/messages/view`, {
      start,
      limit: 50,
    });
    const messages = Array.isArray(data.data) ? data.data : [];
    if (!messages.length) break;
    for (const row of messages) {
      if (String(row.subject || '').toLowerCase() !== 'signup') continue;
      if (await messageContainsEmail(token, row, email)) return true;
    }
    if (messages.length < 50) break;
    start += 50;
  }

  return false;
}

async function checkEmail(rawEmail, { reserve = false } = {}) {
  const email = normalizeEmail(rawEmail);
  if (!isEmail(email)) {
    return { ok: false, error: 'invalid-email' };
  }

  const reserved = loadReserved();
  if (reserved.has(email)) {
    return { ok: true, duplicate: true, email };
  }

  const inZoho = await zohoHasEmail(email);
  if (inZoho) {
    reserved.add(email);
    saveReserved(reserved);
    return { ok: true, duplicate: true, email };
  }

  if (reserve) {
    reserved.add(email);
    saveReserved(reserved);
  }
  return { ok: true, duplicate: false, email };
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/status') {
    send(
      res,
      200,
      {
        ok: Boolean(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN && ACCOUNT_ID),
      },
      origin
    );
    return;
  }

  if (url.pathname !== '/check') {
    send(res, 404, { ok: false, error: 'not-found' }, origin);
    return;
  }

  try {
    let email = url.searchParams.get('email') || '';
    let reserve = url.searchParams.get('reserve') === '1';
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      email = body.email || email;
      reserve = body.reserve !== false;
    }
    const result = await checkEmail(email, { reserve });
    send(res, result.ok ? 200 : 400, result, origin);
  } catch (err) {
    console.error('[duplicate-check]', err.message);
    send(res, 500, { ok: false, error: 'check-failed' }, origin);
  }
});

server.listen(PORT, () => {
  const ready = Boolean(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN && ACCOUNT_ID);
  console.log(`[duplicate-check] http://localhost:${PORT}/status`);
  console.log(ready ? '[duplicate-check] Zoho ready' : '[duplicate-check] Missing Zoho .env values');
});
