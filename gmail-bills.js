const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const runFile = require('node:util').promisify(execFile);

const API = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const TYPES = ['water', 'electricity', 'gas', 'internet'];
const MAX_ATTACHMENT = 8 * 1024 * 1024;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DUE = /\b(?:due date|payment due(?: date)?|pay(?:ment)? by)\b|(?:תאריך|מועד)\s*(?:אחרון\s*)?(?:ה?תשלום|לתשלום|ה?חיוב|ה?פירעון)|(?:תשלום|לתשלום|לשלם)\s*(?:עד|לא יאוחר מ)|(?:עד|לפני)\s*לתשלום/i;
const TOTAL = /\b(?:total amount due|amount due|total due|balance due|total to pay|total payable)\b|(?:סה\s*["״']?\s*כ|סך(?:\s*הכל)?|סכום)\s*(?:ה?לתשלום|החיוב)|(?:לתשלום)\s*[:=]/i;

function gmailSettings(env = process.env) {
  const credentials = [env.GMAIL_CLIENT_ID, env.GMAIL_CLIENT_SECRET, env.GMAIL_REFRESH_TOKEN].map(value => value?.trim());
  const requested = env.GMAIL_SYNC_ENABLED === 'true';
  if (!requested) return { enabled: false };
  if (credentials.some(value => !value)) throw new Error('Set the Gmail OAuth client ID, secret, and refresh token.');
  const senders = new Map();
  let rules;
  try { rules = JSON.parse(env.GMAIL_BILL_SENDERS || ''); }
  catch { throw new Error('GMAIL_BILL_SENDERS must contain the sender rules as JSON.'); }
  for (const [type, addresses] of Object.entries(rules || {})) {
    if (!TYPES.includes(type) || !Array.isArray(addresses)) throw new Error('Use water, electricity, gas, or internet as sender rule keys.');
    for (const value of addresses) {
      const address = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(address) || senders.has(address)) throw new Error('Use a distinct full email address for each Gmail sender rule.');
      senders.set(address, type);
    }
  }
  if (!senders.size) throw new Error('Add at least one approved Gmail bill sender.');
  return { enabled: true, credentials, senders };
}

function nextGmailCheck(lastRun) {
  const last = Date.parse(lastRun);
  return Number.isFinite(last) ? new Date(last + WEEK_MS).toISOString() : null;
}

function dueDates(text) {
  const dates = [];
  for (const match of text.matchAll(/(?<!\d)(?:(20\d\d)[/.\-](\d{1,2})[/.\-](\d{1,2})|(\d{1,2})[/.\-](\d{1,2})[/.\-](20\d\d|\d\d))(?!\d)/g)) {
    const year = match[1] || (match[6].length === 2 ? `20${match[6]}` : match[6]);
    const month = String(match[2] || match[5]).padStart(2, '0');
    const day = String(match[3] || match[4]).padStart(2, '0');
    const iso = `${year}-${month}-${day}`;
    const time = new Date(`${iso}T12:00:00Z`);
    if (Number.isFinite(+time) && time.toISOString().slice(0, 10) === iso) dates.push(iso);
  }
  return dates;
}

function parseBill(text) {
  const lines = String(text || '').normalize('NFKC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const dates = new Set(), amounts = new Set();
  for (const [index, line] of lines.entries()) {
    if (DUE.test(line)) {
      const matches = dueDates(line);
      if (!matches.length && /^[\d/.\-\s]+$/.test(lines[index + 1] || '')) matches.push(...dueDates(lines[index + 1]));
      for (const date of matches) dates.add(date);
    }
    if (!TOTAL.test(line) || /(?:הנחה|חסכת|טרם מע|לפני מע|subtotal|discount|excluding tax)/i.test(line)) continue;
    const withoutDates = line.replace(/(?<!\d)\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}(?!\d)/g, ' ');
    const number = '(?:\\d{1,3}(?:,\\d{3})+|\\d{1,6})(?:\\.\\d{2})';
    const lineAmounts = [...withoutDates.matchAll(new RegExp(`(?<![\\d.,-])(${number})(?![\\d.,%-])`, 'g'))];
    const next = lines[index + 1] || '';
    const adjacent = new RegExp(`^(?:₪\\s*)?(${number})(?:\\s*(?:₪|ש["״']?ח|ILS))?$`, 'i').exec(next);
    if (!lineAmounts.length && adjacent) lineAmounts.push(adjacent);
    for (const match of lineAmounts) {
      const amount = Number(match[1].replaceAll(',', ''));
      if (amount > 0 && amount <= 100000) amounts.add(amount);
    }
  }
  return dates.size === 1 && amounts.size === 1 ? { dueDate: [...dates][0], amount: [...amounts][0] } : null;
}

function plainHtml(html) {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:br|p|div|tr|table|li)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function partsOf(part) { return [part, ...(part.parts || []).flatMap(partsOf)]; }

async function readPdf(buffer) {
  if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) return '';
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cff-bill-'));
  const file = path.join(temp, 'invoice.pdf');
  const options = { timeout: 12000, maxBuffer: 512 * 1024 };
  try {
    await fs.writeFile(file, buffer);
    const { stdout } = await runFile('pdftotext', ['-f', '1', '-l', '3', '-layout', file, '-'], options);
    if (parseBill(stdout)) return stdout;
    const prefix = path.join(temp, 'page');
    await runFile('pdftoppm', ['-f', '1', '-l', '2', '-scale-to', '1800', '-png', file, prefix], options);
    const files = (await fs.readdir(temp)).filter(name => /^page-\d+\.png$/.test(name));
    const pages = await Promise.all(files.map(name => runFile('tesseract', [path.join(temp, name), 'stdout', '-l', 'heb+eng', '--psm', '6'], options)));
    return [stdout, ...pages.map(result => result.stdout)].join('\n');
  } catch { return ''; }
  finally { await fs.rm(temp, { recursive: true, force: true }); }
}

async function readJson(url, options, fetcher) {
  const res = await fetcher(url, { ...options, signal: AbortSignal.timeout(18000), redirect: 'error' });
  if (!res.ok) throw new Error(`Google request returned HTTP ${res.status}. Check Gmail API access and refresh token.`);
  return res.json();
}

async function importGmailBills(settings, { seen, record, fetcher = fetch, pdfReader = readPdf }) {
  const [client_id, client_secret, refresh_token] = settings.credentials;
  const form = new URLSearchParams({ grant_type: 'refresh_token', client_id, client_secret, refresh_token });
  const { access_token } = await readJson('https://oauth2.googleapis.com/token', { method: 'POST', body: form }, fetcher);
  if (!access_token) throw new Error('Google did not issue a Gmail access token.');
  const gmail = route => readJson(API + route, { headers: { Authorization: `Bearer ${access_token}` } }, fetcher);
  const q = `newer_than:90d {${[...settings.senders.keys()].map(address => `from:${address}`).join(' ')}}`;
  let pageToken;
  const ids = new Set();
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({ q, maxResults: '50' });
    if (pageToken) query.set('pageToken', pageToken);
    const list = await gmail(`messages?${query}`);
    for (const { id } of list.messages || []) if (typeof id === 'string' && /^[a-z0-9_-]{1,100}$/i.test(id) && !seen(id)) ids.add(id);
    pageToken = list.nextPageToken;
    if (!pageToken) break;
  }
  const counts = { imported: 0, review: 0, duplicate: 0 };
  for (const id of [...ids].reverse().slice(0, 12)) {
    const { payload } = await gmail(`messages/${encodeURIComponent(id)}?format=full`);
    if (!payload) continue;
    const from = (payload.headers || []).find(header => header.name.toLowerCase() === 'from')?.value || '';
    const sender = (/<([^<>]+)>\s*$/.exec(from)?.[1] || from).trim().toLowerCase();
    const type = settings.senders.get(sender);
    if (!type) continue;
    const parts = partsOf(payload);
    const texts = parts.filter(part => /^(text\/plain|text\/html)$/.test(part.mimeType) && part.body?.data)
      .map(part => {
        const body = Buffer.from(part.body.data, 'base64url').toString('utf8');
        return part.mimeType === 'text/html' ? plainHtml(body) : body;
      });
    for (const part of parts.filter(part => part.mimeType === 'application/pdf').slice(0, 3)) {
      if (!(part.body?.size > 0 && part.body.size <= MAX_ATTACHMENT)) continue;
      const attachment = part.body.attachmentId ? await gmail(`messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`) : part.body;
      if (typeof attachment.data !== 'string' || attachment.data.length > MAX_ATTACHMENT * 1.4) continue;
      texts.push(await pdfReader(Buffer.from(attachment.data, 'base64url')));
    }
    const fields = parseBill(texts.join('\n'));
    const outcome = record(id, type, fields);
    counts[outcome]++;
  }
  return counts;
}

module.exports = { gmailSettings, nextGmailCheck, parseBill, importGmailBills };
