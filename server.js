const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { geminiConfig, scanWithGemini } = require('./gemini');
const { gmailSettings, nextGmailCheck, importGmailBills } = require('./gmail-bills');
const runFile = promisify(execFile);
const sessions = new Map();
const pendingReceipts = new Map();
const loginAttempts = new Map();

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'cff.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const RECEIPT_DIR = path.join(DATA_DIR, 'receipts');
const MAX_USERS = 2;
const BILLS = ['rent', 'water', 'electricity', 'internet', 'gas'];
const CATEGORIES = ['shopping', 'going out', 'groceries', 'transport', 'health', 'unexpected', 'other'];

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(RECEIPT_DIR, { recursive: true });
let db = { salaries: {}, salaryPrompts: {}, bills: {}, billPayers: {}, billReceipts: {}, expenses: [], transfers: {}, billMeetings: {}, gmailImports: {}, auth: {} };
if (fs.existsSync(DATA_FILE)) {
  db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  db.salaries ||= {};
  db.salaryPrompts ||= {};
  db.bills ||= {};
  db.billPayers ||= {};
  db.billReceipts ||= {};
  db.expenses ||= [];
  db.transfers ||= {};
  db.billMeetings ||= {};
  db.gmailImports ||= {};
  db.auth ||= {};
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expected] = stored.split(':');
  const actual = crypto.scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, 'hex');
  return expectedBuffer.length === actual.length && crypto.timingSafeEqual(actual, expectedBuffer);
}
function password(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) throw new Error('Use a password between 8 and 128 characters.');
  return value;
}
function sessionUser(req) {
  const token = /(?:^|;\s*)cff_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expires < Date.now()) { sessions.delete(token); return null; }
  return session.user;
}
function sessionToken(req) { return /(?:^|;\s*)cff_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1]; }
function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new Error('Invalid request origin.');
}

function save() {
  const temp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(db, null, 2));
  fs.renameSync(temp, DATA_FILE);
}

const gmailSync = { running: false, error: null, counts: null };
let mailConfig;
try { mailConfig = gmailSettings(); }
catch (error) { mailConfig = { enabled: false }; gmailSync.error = error.message; }

function recordGmailBill(id, type, fields) {
  const key = `gmail:${id}`;
  if (Object.hasOwn(db.gmailImports, key)) return 'duplicate';
  const month = fields?.dueDate.slice(0, 7);
  const previous = month ? db.bills[month] : null;
  const exists = Object.hasOwn(previous || {}, type);
  const status = !fields || (exists && previous[type] !== fields.amount) ? 'review' : exists ? 'duplicate' : 'imported';
  db.gmailImports[key] = { type, month, status, createdAt: new Date().toISOString(),
    ...(fields && { amount: fields.amount, dueDate: fields.dueDate }),
    ...(status === 'review' && { reason: !fields ? 'Amount or due date unclear' : 'A different amount is already saved' }) };
  if (status === 'imported') db.bills[month] = { ...previous, [type]: fields.amount };
  try { save(); }
  catch (error) {
    delete db.gmailImports[key];
    if (status === 'imported') {
      if (previous) db.bills[month] = previous;
      else delete db.bills[month];
    }
    throw error;
  }
  return status;
}

async function syncGmail(manual = false) {
  if (!mailConfig.enabled || gmailSync.running) return;
  if (!manual && Date.now() < Date.parse(nextGmailCheck(db.gmailLastRun))) return;
  gmailSync.running = true;
  gmailSync.error = null;
  const previous = db.gmailLastRun;
  try {
    db.gmailLastRun = new Date().toISOString();
    try { save(); }
    catch (error) { db.gmailLastRun = previous; throw error; }
    gmailSync.counts = await importGmailBills(mailConfig, {
      seen: id => Object.hasOwn(db.gmailImports, `gmail:${id}`), record: recordGmailBill
    });
  } catch (error) {
    gmailSync.error = /^Google (?:request returned HTTP \d{3}\.|did not issue a Gmail access token)/.test(error.message)
      ? error.message : 'Gmail sync could not finish. Check the Unraid connection and try again.';
    console.warn(`[Gmail bills] ${gmailSync.error}`);
  } finally {
    gmailSync.running = false;
  }
}

function gmailStatus() {
  const lastRun = db.gmailLastRun || null;
  return { enabled: mailConfig.enabled, ...gmailSync, lastRun,
    nextRun: mailConfig.enabled ? nextGmailCheck(lastRun) : null,
    recent: Object.values(db.gmailImports).filter(record => record.status !== 'duplicate').slice(-12).reverse() };
}
function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000000 || Math.abs(Math.round(n * 100) - n * 100) > 0.000001) throw new Error('Enter a valid amount with up to two decimals.');
  return n;
}
function month(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value || '')) throw new Error('Choose a valid month.');
  return value;
}
function user(value) {
  const found = Object.keys(db.auth).find(name => name.toLocaleLowerCase() === String(value || '').trim().toLocaleLowerCase());
  if (!found) throw new Error('Account not found.');
  return found;
}
function newUserName(value) {
  const name = String(value || '').trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .'-]{1,29}$/u.test(name)) throw new Error('Choose a name with 2–30 letters or numbers.');
  if (Object.keys(db.auth).some(existing => existing.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('That name is already taken.');
  return name;
}
function cleanText(value, name, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`Enter a valid ${name}.`);
  return value.trim();
}
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}
function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > limit) { reject(new Error('Request is too large.')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { reject(new Error('Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}
const receiptFooter = /לתשלום|לת(?:ח)?פלום|ליחרשלום|סך\s*הכל|grand\s*total|amount\s*due|פעולת.{0,20}אשרא|מסוף|כפוף לתקנ|תודה ולהתראות/i;
const receiptMetadata = /חשבונית|קבלה|טלפו|עוסק|בע["']?מ|ח\s*\.?פ\b|כתובת|תאריך|שעה|כרטי[סט]|אשרא|מספר|כמות|סה\s*["']?\s*כ|הנחה|חסכ|מע["']?ם|מע["']?מ|מחיר|יתרת|עיגול|ביטול|זיכוי|\b(?:receipt|invoice|subtotal|total|change|discount|tax|balance|card|cashier|phone)\b/i;
const itemPrice = /(?:^|\s)₪?\s*\d{1,5}\s*[., ]\s*\d{2}\s*₪?$/;

function purchaseRows(lines, merchant) {
  const items = new Map();
  for (const [index, line] of lines.entries()) {
    if (receiptFooter.test(line)) break;
    if (receiptMetadata.test(line) || /כוטיס|כרטים|(?:^[-−]\s*\d|\d\s*[-−]\s*$)/.test(line)) continue;
    const description = line.replace(/\s+\d{6,}\s*$/, '').trim();
    const trailingPrice = itemPrice.exec(description);
    const leadingPrice = /^₪?\s*\d{1,5}[., ]\d{2}\s+/.exec(description);
    let product = '';
    let price = '';
    if (trailingPrice && trailingPrice.index > 0) {
      product = description.slice(0, trailingPrice.index);
      price = trailingPrice[0];
    } else if (leadingPrice) {
      product = description.slice(leadingPrice[0].length);
      price = leadingPrice[0];
    } else if (/\b\d{6,}\b/.test(line) && itemPrice.test(lines[index + 1] || '') && !/\p{L}/u.test(lines[index + 1])) {
      product = description;
      price = lines[index + 1];
    }
    const name = product
      .replace(/\b\d{4,}\b/g, ' ')
      .replace(/(?:\b\d+\s*[x×א]\s*)?\d+[.,]\d{2}\s*ליחי[א-ת]+/gi, ' ')
      .replace(/(?:^|\s)ליחי[א-ת]+(?=\s|$)/g, ' ')
      .replace(/^[^\p{L}]+/u, '')
      .replace(/\s+\d+$/, '')
      .replace(/[^\p{L}\p{N}\s"'.%&-]/gu, ' ')
      .replace(/\s+/g, ' ').trim();
    if (!/[א-ת]{3}|[A-Za-z]{3}/.test(name) || name === merchant || name.length > 60) continue;
    if (name.replace(/[^\p{L}]/gu, '').length < name.replace(/\D/g, '').length) continue;
    const cents = Number(price.replace(/\D/g, ''));
    if (!cents) continue;
    items.set(name, { name, cents, code: line.match(/\b\d{6,14}\b/)?.[0] });
  }
  return [...items.values()].slice(0, 30);
}

function mergePurchaseRows(lists) {
  const [base = [], ...other] = [...lists].sort((a, b) => b.length - a.length);
  const merged = [...base];
  const key = name => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  for (const row of other.flat()) {
    const exists = merged.some(item => key(item.name) === key(row.name) || (row.code && item.code === row.code) ||
      (row.cents === item.cents && (!row.code || !item.code)));
    if (!exists) merged.push(row);
  }
  return merged.slice(0, 30);
}

function reconciledTotal(rows, scans, candidates) {
  if (!rows.length) return null;
  const subtotal = rows.reduce((sum, row) => sum + row.cents, 0);
  const discounts = new Set();
  for (const scan of scans) {
    for (const line of scan.split(/\r?\n/)) {
      if (receiptFooter.test(line)) break;
      const amount = /(?:^|\s)[-−]\s*(\d{1,5})[., ](\d{2})(?!\d)|(\d{1,5})[., ](\d{2})\s*[-−]\s*$/.exec(line);
      if (amount) discounts.add(Number((amount[1] || amount[3]) + (amount[2] || amount[4])));
    }
  }
  const net = subtotal - [...discounts].reduce((sum, discount) => sum + discount, 0);
  return net > 0 ? candidates.find(amount => amount > 0 && Math.round(amount * 100) === net) ?? null : null;
}

function repeatedColumnTotal(scans) {
  const amounts = new Map();
  const formatted = new Set();
  for (const scan of scans) {
    const seen = new Set();
    for (const line of scan.split(/\r?\n/)) {
      const match = /^(\d{1,5})(?:\s*[.,]\s*|\s+)(\d{2})$/.exec(line.trim());
      if (match) {
        const amount = Number(`${match[1]}.${match[2]}`);
        formatted.add(amount);
        seen.add(amount);
      } else if (/^\d{4,5}$/.test(line.trim())) {
        seen.add(Number(line.trim()) / 100);
      }
    }
    for (const amount of seen) if (amount > 0) amounts.set(amount, (amounts.get(amount) || 0) + 1);
  }
  const ranked = [...amounts].filter(([amount]) => formatted.has(amount)).sort((a, b) => b[1] - a[1]);
  if (!ranked.length || ranked[0][1] < 2 || ranked[0][1] === ranked[1]?.[1]) return null;
  return ranked[0][0];
}

async function scanReceiptColumns(source, prefix) {
  const options = { timeout: 15000, maxBuffer: 1024 * 1024 };
  const { stdout } = await runFile('magick', ['identify', '-format', '%w %h', source], options);
  const [width, height] = stdout.trim().split(/\s+/).map(Number);
  if (!width || !height) return { total: null, itemScans: [] };
  const crops = [
    [0.12, 0.25, 0.39, 0.24], [0.12, 0.49, 0.39, 0.24], [0.12, 0.73, 0.39, 0.24],
    [0.11, 0.23, 0.79, 0.24], [0.12, 0.29, 0.66, 0.12]
  ];
  const results = await Promise.all(crops.map(async ([x, y, w, h], i) => {
    const output = `${prefix}.column-${i}.png`;
    try {
      const region = `${Math.round(width * w)}x${Math.round(height * h)}+${Math.round(width * x)}+${Math.round(height * y)}`;
      await runFile('magick', [source, '-crop', region, '+repage', '-resize', '1600x<', '-contrast-stretch', '1%x1%', output], options);
      const digits = i < 3;
      const args = [output, 'stdout', '-l', digits ? 'eng' : 'heb+eng', '--psm', digits ? '11' : '6'];
      if (digits) args.push('-c', 'tessedit_char_whitelist=0123456789., ');
      return (await runFile('tesseract', args, options)).stdout;
    } catch { return ''; }
    finally { try { fs.unlinkSync(output); } catch {} }
  }));
  return { total: repeatedColumnTotal(results.slice(0, 3)), itemScans: results.slice(3) };
}

function parseReceipt(raw, selectedMonth) {
  const cleaned = String(raw || '').normalize('NFKC')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\u0591-\u05c7]/g, '')
    .replace(/[״“”]/g, '"').replace(/[׳‘’]/g, "'");
  const lines = cleaned.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const paymentLabel = /לתשלום|לת(?:ח)?פלום|ליחרשלום|סך\s*הכל|סכום\s*(?:עסקה|כולל|נט[ור])|grand\s*total|amount\s*due|total\s*due|to\s*pay/i;
  const totalLabel = /סה\s*["']?\s*כ|\btotal\b/i;
  const exclusion = /חשבונית|קבלה|העתק|מקור|תאריך|שעה|מספר|עוסק|בע["']?מ|ח\.?פ|טלפון|כתובת|מע["']?מ|מס\s*ערך|invoice|receipt|date|time|tax|www\.|https?:/i;
  const exactBrand = lines.slice(0, 10).find(s => /^שופרסל(?:\s|$)/.test(s));
  const shufersal = lines.some(s => /שופרסל|פופרסל|שופום/.test(s));
  const superStore = lines.some(s => /סופר\s*סטור/.test(s));
  const isTotal = line => paymentLabel.test(line) || totalLabel.test(line);
  const standaloneAmount = /^\s*[₪$€£]?\s*(?:\d{1,6}|\d{1,3}(?:[., ]\d{3})+)(?:[., ]\s*\d{2})?\s*[₪$€£]?\s*$/;
  const amountOnLabelLine = line => line.replace(paymentLabel, '').replace(totalLabel, '')
    .replace(/ש\s*["']?\s*ח|\bNIS\b/gi, '').replace(/[:=]/g, '').trim();
  let merchant = exactBrand || (shufersal ? 'שופרסל' : superStore ? 'סופר סטור' : lines.slice(0, 10).find(s => /[A-Za-z\u0590-\u05ff]{2}/.test(s) && !exclusion.test(s) && !isTotal(s))) || '';
  merchant = merchant.replace(/[^\p{L}\p{N} .&'-]/gu, '').trim().slice(0, 70);
  const candidates = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const numericLine = line.replace(/(\d)\s*([.,])\s*(\d{2})(?!\d)/g, '$1$2$3');
    const previous = lines[i - 1] || '';
    const totalHere = isTotal(line), totalNear = isTotal(previous) && amountOnLabelLine(previous) === '' && standaloneAmount.test(line);
    const currencyHere = /[₪$€£]|ש\s*["']?\s*ח|\bNIS\b/i.test(line);
    const dateHere = /תאריך|שעה|date|time/i.test(line) || /\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}/.test(line);
    const excluded = /מס\s*ערך|עודף|הנחה|זיכוי|ביניים|לפני|חס[כק][תטח]?|חיסכ|יתרת|יתרה|מעודכנ|נקודות|פריטים|subtotal|change|discount|balance|מסוף|קופאי/.test(line.toLowerCase());
    const taxOnly = !/כולל\s*מע|incl\.?\s*(?:tax|vat)/i.test(line) && /מע\s*["']?\s*[מם]|\btax\b|\bvat\b/i.test(line);
    if (excluded || taxOnly || dateHere || /\d\s*[-−]\s*$/.test(line)) continue;
    const direct = totalHere && standaloneAmount.test(amountOnLabelLine(line));
    const baseScore = (direct ? 30 : totalNear ? 20 : 0) + (currencyHere ? 2 : 0);
    const matches = [...numericLine.matchAll(/(?:^|[^\d])((?:\d{1,3}(?:[.,\s]\d{3})+|\d{1,6})[.,]\d{2})(?!\d)/g)];
    for (const match of matches) {
      const token = match[1], decimalAt = Math.max(token.lastIndexOf('.'), token.lastIndexOf(','));
      const amount = Number(token.slice(0, decimalAt).replace(/[.,\s]/g, '') + '.' + token.slice(decimalAt + 1));
      if (amount <= 0 || amount >= 1000000) continue;
      candidates.push({ amount, score: baseScore, inferred: false });
    }
    if (!matches.length && !dateHere && (totalHere || totalNear || currencyHere)) {
      const joined = [...numericLine.matchAll(/(?:^|[^\d])(\d{1,5})\s+(\d{2})(?!\d)/g)];
      for (const match of joined) {
        const amount = Number(`${match[1]}.${match[2]}`);
        if (amount > 0 && amount < 1000000) candidates.push({ amount, score: baseScore - 1, inferred: true });
      }
      if (!joined.length) {
        for (const match of numericLine.matchAll(/(?:^|[^\d])(\d{1,3}(?:[,.\s]\d{3})+|\d{1,6})(?!\d)/g)) {
          const digits = match[1].replace(/[,.\s]/g, '');
          const integer = Number(digits);
          if (integer <= 0 || integer >= 1000000) continue;
          if (direct && digits.length >= 4 && digits.length <= 6) {
            candidates.push({ amount: integer / 100, score: baseScore - 3, inferred: true });
          }
          if (direct && currencyHere && digits.length >= 2) candidates.push({ amount: integer, score: baseScore - 8, inferred: true });
        }
      }
    }
  }
  const grouped = new Map();
  for (const candidate of candidates) {
    const key = candidate.amount.toFixed(2);
    const item = grouped.get(key) || { ...candidate, count: 0 };
    item.count++;
    if (candidate.score > item.score) { item.score = candidate.score; item.inferred = candidate.inferred; }
    grouped.set(key, item);
  }
  const ranked = [...grouped.values()].filter(item => item.score >= 10)
    .map(item => ({ ...item, rank: item.score + Math.min(item.count - 1, 4) * 4 }));
  ranked.sort((a, b) => b.rank - a.rank || b.score - a.score || b.amount - a.amount);
  const best = ranked[0];
  const usableTotal = best && (!ranked[1] || best.rank - ranked[1].rank >= 4);
  let date = '';
  for (const match of cleaned.matchAll(/\b(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})\b/g)) {
    const yearFirst = match[1].length === 4;
    const yearPart = yearFirst ? match[1] : match[3];
    if (yearPart.length !== 2 && yearPart.length !== 4) continue;
    const year = yearPart.length === 2 ? selectedMonth.slice(0, 2) + yearPart : yearPart;
    const mm = match[2].padStart(2, '0');
    const dd = (yearFirst ? match[3] : match[1]).padStart(2, '0');
    const iso = `${year}-${mm}-${dd}`;
    const parsed = new Date(`${iso}T12:00:00Z`);
    if (iso.startsWith(selectedMonth) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso) { date = iso; break; }
  }
  const haystack = `${merchant} ${cleaned}`.toLowerCase();
  let category = 'other';
  if (/pharmacy|clinic|doctor|בית\s*מרקחת|פארם|קופת\s*חולים/.test(haystack)) category = 'health';
  else if (/supermarket|grocery|market|מכולת|שופרסל|פופרסל|שופום|רמי\s*לוי|יינות\s*ביתן|אושר\s*עד|סופרמרקט|סופר/.test(haystack)) category = 'groceries';
  else if (/restaurant|cafe|coffee|pizza|מסעדה|בית\s*קפה|קפיטריה|פיצה/.test(haystack)) category = 'going out';
  else if (/taxi|uber|bus|train|fuel|parking|דלק|חניה|מונית|רכבת|סונול|פז\s/.test(haystack)) category = 'transport';
  else if (/store|shop|fashion|clothing|חנות|ביגוד|אופנה|קניון/.test(haystack)) category = 'shopping';
  const rows = purchaseRows(lines, merchant);
  return { merchant, amount: usableTotal ? best.amount : null, amountInferred: Boolean(usableTotal && best.inferred), date, category, items: rows.map(row => row.name), rows };
}
function snapshot(selectedMonth) {
  const users = Object.keys(db.auth);
  const bills = db.bills[selectedMonth] || {};
  const billPayers = db.billPayers[selectedMonth] || {};
  const expenses = db.expenses.filter(e => e.month === selectedMonth).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  return {
    month: selectedMonth,
    currency: process.env.CURRENCY || 'ILS',
    geminiAvailable: Boolean(geminiConfig().key),
    users,
    categories: CATEGORIES,
    billTypes: BILLS,
    salaries: db.salaries[selectedMonth] || {},
    bills, billPayers, billReceipts: db.billReceipts[selectedMonth] || {}, expenses,
    billMeeting: db.billMeetings[selectedMonth] || null,
    settlement: settlementFor(users, expenses, bills, billPayers, db.transfers[selectedMonth] || [])
  };
}

function settlementFor(users, expenses, bills, billPayers, transfers) {
  if (users.length !== 2) return null;
  const [first, second] = users;
  const paid = new Map(users.map(name => [name, 0]));
  const owed = new Map(users.map(name => [name, 0]));
  let unassignedBills = 0;
  function add(amount, payer) {
    if (!paid.has(payer)) return;
    const cents = Math.round(amount * 100);
    const other = payer === first ? second : first;
    paid.set(payer, paid.get(payer) + cents);
    owed.set(other, owed.get(other) + Math.floor(cents / 2));
  }
  for (const expense of expenses) {
    if (expense.scope === 'household') add(expense.amount, expense.paidBy || expense.user);
  }
  const billShares = new Map(users.map(name => [name, 0]));
  for (const type of BILLS) {
    const amount = bills[type] || 0;
    const payer = billPayers[type];
    if (paid.has(payer)) add(amount, payer);
    else unassignedBills += Math.round(amount * 100);
    const cents = Math.round(amount * 100);
    const firstShare = payer === second ? Math.floor(cents / 2) : Math.ceil(cents / 2);
    billShares.set(first, billShares.get(first) + firstShare);
    billShares.set(second, billShares.get(second) + cents - firstShare);
  }
  const confirmed = transfers.filter(transfer => transfer.confirmedAt);
  const confirmedNet = confirmed.reduce((sum, transfer) => sum + (transfer.from === first ? transfer.cents : -transfer.cents), 0);
  const net = owed.get(first) - owed.get(second) - confirmedNet;
  return {
    from: net > 0 ? first : net < 0 ? second : null,
    to: net > 0 ? second : net < 0 ? first : null,
    amount: Math.abs(net) / 100,
    unassignedBills: unassignedBills / 100,
    pending: transfers.find(transfer => !transfer.confirmedAt) || null,
    confirmed: confirmed.slice().reverse(),
    accounts: users.map(name => ({ name, paid: paid.get(name) / 100, owed: owed.get(name) / 100, billShare: billShares.get(name) / 100 }))
  };
}
function canViewExpense(expense, signedIn) {
  return expense.scope === 'household' || expense.user === signedIn;
}

function previousSalary(selectedMonth, signedIn) {
  const earlier = Object.keys(db.salaries).filter(m => m < selectedMonth && Object.hasOwn(db.salaries[m], signedIn)).sort().pop();
  return earlier ? db.salaries[earlier][signedIn] : null;
}

async function api(req, res, url) {
  try {
    if (!['GET', 'HEAD'].includes(req.method)) checkOrigin(req);
    if (req.method === 'GET' && url.pathname === '/api/version') return send(res, 200, { version: 'gmail-bills-v23', scanner: geminiConfig().key ? 'gemini' : 'local' });
    if (req.method === 'GET' && url.pathname === '/api/session') return send(res, 200, { user: sessionUser(req), canRegister: Object.keys(db.auth).length < MAX_USERS });
    if (req.method === 'POST' && url.pathname === '/api/register') {
      if (Object.keys(db.auth).length >= MAX_USERS) return send(res, 409, { error: 'This household already has two accounts.' });
      const body = await readBody(req);
      const name = newUserName(body.name);
      db.auth[name] = hashPassword(password(body.password));
      save();
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { user: name, expires: Date.now() + 30 * 24 * 60 * 60 * 1000 });
      res.setHeader('Set-Cookie', `cff_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${req.socket.encrypted ? '; Secure' : ''}`);
      return send(res, 201, { user: name });
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readBody(req);
      const ip = req.socket.remoteAddress || 'unknown';
      const attempts = loginAttempts.get(ip) || { count: 0, until: 0 };
      if (attempts.until > Date.now()) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const u = Object.keys(db.auth).find(name => name.toLocaleLowerCase() === String(body.name || '').trim().toLocaleLowerCase());
      if (!u || typeof body.password !== 'string' || !verifyPassword(body.password, db.auth[u])) {
        attempts.count += 1;
        if (attempts.count >= 10) { attempts.until = Date.now() + 15 * 60 * 1000; attempts.count = 0; }
        loginAttempts.set(ip, attempts);
        return send(res, 401, { error: 'Incorrect password.' });
      }
      loginAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { user: u, expires: Date.now() + 30 * 24 * 60 * 60 * 1000 });
      res.setHeader('Set-Cookie', `cff_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${req.socket.encrypted ? '; Secure' : ''}`);
      return send(res, 200, { user: u });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      sessions.delete(sessionToken(req));
      res.setHeader('Set-Cookie', 'cff_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return send(res, 200, { ok: true });
    }
    const signedIn = sessionUser(req);
    if (!signedIn) return send(res, 401, { error: 'Please sign in.' });
    if (req.method === 'GET' && /^\/api\/receipt\/[0-9a-f-]+\.(jpg|png|webp)$/.test(url.pathname)) {
      const filename = url.pathname.split('/').pop();
      const sharedBillReceipt = Object.values(db.billReceipts).some(receipts => Object.values(receipts || {}).includes(filename));
      if (!sharedBillReceipt && !db.expenses.some(e => e.receipt === filename && canViewExpense(e, signedIn)) && pendingReceipts.get(filename)?.user !== signedIn) return send(res, 404, { error: 'Receipt not found.' });
      const file = path.join(RECEIPT_DIR, filename);
      if (!fs.existsSync(file)) return send(res, 404, { error: 'Receipt not found.' });
      const ext = path.extname(file).slice(1);
      res.writeHead(200, { 'Content-Type': `image/${ext === 'jpg' ? 'jpeg' : ext}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'DELETE' && /^\/api\/receipt\/[0-9a-f-]+\.(jpg|png|webp)$/.test(url.pathname)) {
      const filename = url.pathname.split('/').pop();
      if (pendingReceipts.get(filename)?.user !== signedIn) return send(res, 404, { error: 'Receipt not found.' });
      pendingReceipts.delete(filename);
      try { fs.unlinkSync(path.join(RECEIPT_DIR, filename)); } catch {}
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const data = snapshot(month(url.searchParams.get('month')));
      data.salaries = { [signedIn]: data.salaries[signedIn] };
      data.previousSalary = previousSalary(data.month, signedIn);
      data.expenseMonths = [...new Set(db.expenses.filter(e => canViewExpense(e, signedIn)).map(e => e.month))].sort().reverse();
      data.expenses = data.expenses.filter(e => canViewExpense(e, signedIn)).map(({ receiptText, ...expense }) => expense);
      return send(res, 200, data);
    }
    if (req.method === 'POST' && url.pathname === '/api/receipt') {
      const body = await readBody(req, 12 * 1024 * 1024);
      const scanner = body.scanner || 'local';
      if (!['local', 'gemini'].includes(scanner)) throw new Error('Choose a valid receipt scanner.');
      const m = month(body.month);
      const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.image || '');
      if (!match) throw new Error('Choose a JPG, PNG, or WebP receipt photo.');
      const bytes = Buffer.from(match[2], 'base64');
      if (bytes.length < 100 || bytes.length > 8 * 1024 * 1024) throw new Error('Receipt photo must be under 8 MB.');
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const filename = `${crypto.randomUUID()}.${ext}`;
      const file = path.join(RECEIPT_DIR, filename);
      fs.writeFileSync(file, bytes);
      pendingReceipts.set(filename, { user: signedIn });
      if (scanner === 'gemini') {
        const scanId = filename.slice(0, 8);
        const trace = message => console.log(`[Gemini scan ${scanId}] ${message}`);
        try {
          trace('started');
          const draft = await scanWithGemini({ mimeType: `image/${match[1]}`, data: match[2], trace });
          trace(`draft_ready items=${draft.items.length} total_found=${draft.amount !== null}`);
          return send(res, 200, { receipt: filename, scanner, ...draft });
        } catch (error) {
          pendingReceipts.delete(filename);
          fs.unlinkSync(file);
          trace('scan_failed');
          return send(res, 502, { error: error.message });
        }
      }
      const processed = path.join(RECEIPT_DIR, `${path.parse(filename).name}.ocr.png`);
      const contrast = `${processed}.contrast.png`;
      const legacy = `${processed}.threshold.png`;
      try {
        let prepared = false;
        try {
          await runFile('magick', [file, '-auto-orient', '-colorspace', 'Gray', '-resize', '1200x<', '-contrast-stretch', '1%x1%', '-sharpen', '0x0.8', '-density', '300', processed], { timeout: 30000, maxBuffer: 1024 * 1024 });
          prepared = true;
        } catch { /* Keep the original photo as the OCR fallback. */ }
        const passes = prepared ? [[processed, 6], [processed, 11], [file, 6]] : [[file, 6], [file, 11]];
        if (prepared) {
          try {
            await runFile('magick', [processed, '-gravity', 'center', '-crop', '88x94%+0+0', '+repage', '-lat', '45x45+5%', contrast], { timeout: 15000 });
            passes.push([contrast, 4]);
          } catch { /* Continue with the other passes. */ }
        }
        const legacyScan = (async () => {
          if (!prepared) return '';
          try {
            await runFile('magick', [processed, '-gravity', 'center', '-crop', '88x94%+0+0', '+repage', '-threshold', '65%', legacy], { timeout: 15000 });
            return (await runFile('tesseract', [legacy, 'stdout', '-l', 'heb+eng', '--psm', '4'], { timeout: 20000, maxBuffer: 1024 * 1024 })).stdout;
          } catch { return ''; }
        })();
        const attempts = await Promise.allSettled(passes.map(([source, psm]) =>
          runFile('tesseract', [source, 'stdout', '-l', 'heb+eng', '--psm', String(psm)], { timeout: 45000, maxBuffer: 1024 * 1024 })
        ));
        const scans = attempts.filter(result => result.status === 'fulfilled').map(result => result.value.stdout);
        const parsed = parseReceipt(scans.join('\n\u0000\n'), m);
        delete parsed.rows;
        scans.push(await legacyScan);
        const lists = scans.map(scan => parseReceipt(scan, m).rows);
        let rows = mergePurchaseRows(lists);
        const needsReview = rows.length <= 1 && parsed.amount <= 1;
        if (!parsed.amount || rows.length < 4 || parsed.amountInferred) {
          const focused = prepared ? await scanReceiptColumns(processed, processed).catch(() => null) : null;
          if (focused?.itemScans) {
            scans.push(...focused.itemScans);
            lists.push(...focused.itemScans.map(scan => parseReceipt(scan, m).rows));
            rows = mergePurchaseRows(lists);
          }
          const confirmed = reconciledTotal(rows, scans, [parsed.amount, focused?.total]);
          if (confirmed) {
            parsed.amount = confirmed;
          } else if (focused?.total && (!parsed.amount || parsed.amountInferred)) {
            parsed.amount = focused.total;
            parsed.amountInferred = true;
          } else if (needsReview && focused?.total && focused.total > 1) {
            parsed.amount = focused.total;
            parsed.amountInferred = true;
          } else if (needsReview || (focused?.total && parsed.amount !== focused.total)) {
            parsed.amount = null;
          }
        }
        parsed.items = rows.map(row => row.name);
        return send(res, 200, { receipt: filename, scanner, ...parsed });
      } catch (error) {
        fs.unlinkSync(file);
        pendingReceipts.delete(filename);
        throw new Error('Could not read the receipt. Try a clearer photo or enter the expense manually.');
      } finally {
        try { fs.unlinkSync(processed); } catch {}
        try { fs.unlinkSync(contrast); } catch {}
        try { fs.unlinkSync(legacy); } catch {}
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/salary/prompt') {
      const body = await readBody(req);
      const m = month(body.month);
      const key = JSON.stringify([signedIn, m]);
      if (Object.hasOwn(db.salaries[m] || {}, signedIn) || db.salaryPrompts[key]) return send(res, 200, { show: false });
      db.salaryPrompts[key] = true;
      try { save(); }
      catch (error) { delete db.salaryPrompts[key]; throw error; }
      return send(res, 200, { show: true });
    }
    if (req.method === 'PUT' && url.pathname === '/api/salary') {
      const body = await readBody(req);
      const m = month(body.month), u = user(body.user), amount = money(body.amount);
      if (u !== signedIn) return send(res, 403, { error: 'You can only edit your own salary.' });
      db.salaries[m] ||= {};
      db.salaries[m][u] = amount;
      save();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/bills/gmail') return send(res, 200, gmailStatus());
    if (req.method === 'POST' && url.pathname === '/api/bills/gmail/sync') {
      if (!mailConfig.enabled) return send(res, 409, { error: gmailSync.error || 'Gmail bill sync is disabled.' });
      void syncGmail(true);
      return send(res, 202, gmailStatus());
    }
    if (req.method === 'PUT' && url.pathname === '/api/bills/meeting') {
      const body = await readBody(req);
      const m = month(body.month);
      const prior = db.billMeetings[m];
      if (body.startsAt === null) delete db.billMeetings[m];
      else {
        if (typeof body.startsAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(body.startsAt)) throw new Error('Choose a valid meeting date and time.');
        const startsAt = new Date(body.startsAt);
        if (!Number.isFinite(+startsAt) || startsAt.toISOString() !== body.startsAt || +startsAt <= Date.now()) throw new Error('Choose a future meeting date and time.');
        db.billMeetings[m] = { startsAt: body.startsAt, setBy: signedIn };
      }
      try { save(); }
      catch (error) { if (prior) db.billMeetings[m] = prior; else delete db.billMeetings[m]; throw error; }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/settlement/transfer') {
      const body = await readBody(req);
      const m = month(body.month);
      const summary = snapshot(m).settlement;
      if (!summary || summary.from !== signedIn) return send(res, 403, { error: 'Only the person who owes the balance can mark a transfer as sent.' });
      if (summary.pending) return send(res, 409, { error: 'A transfer is already waiting for confirmation.' });
      if (summary.amount !== body.amount || summary.to !== body.to) return send(res, 409, { error: 'The balance changed. Review the new amount before marking it sent.' });
      const transfer = { id: crypto.randomUUID(), from: signedIn, to: summary.to, cents: Math.round(summary.amount * 100), sentAt: new Date().toISOString() };
      const previous = db.transfers[m];
      db.transfers[m] = [...(previous || []), transfer];
      try { save(); }
      catch (error) { db.transfers[m] = previous; throw error; }
      return send(res, 201, { ok: true });
    }
    if (req.method === 'PUT' && url.pathname === '/api/settlement/transfer') {
      const body = await readBody(req);
      const m = month(body.month);
      const previous = db.transfers[m] || [];
      const transfer = previous.find(item => item.id === body.id && !item.confirmedAt);
      if (!transfer) return send(res, 409, { error: 'That transfer is no longer awaiting confirmation.' });
      if (body.action === 'confirm') {
        if (transfer.to !== signedIn) return send(res, 403, { error: 'Only the recipient can confirm receipt.' });
        db.transfers[m] = previous.map(item => item === transfer ? { ...item, confirmedAt: new Date().toISOString() } : item);
      } else if (body.action === 'cancel') {
        if (![transfer.from, transfer.to].includes(signedIn)) return send(res, 403, { error: 'Only the participants can cancel this transfer.' });
        db.transfers[m] = previous.filter(item => item !== transfer);
      } else throw new Error('Choose a valid transfer action.');
      try { save(); }
      catch (error) { db.transfers[m] = previous; throw error; }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'PUT' && url.pathname === '/api/bills/payer') {
      const body = await readBody(req);
      const m = month(body.month), payer = user(body.paidBy);
      const entered = BILLS.filter(type => db.bills[m]?.[type] > 0);
      if (!entered.length) throw new Error('Enter at least one bill amount for this month first.');
      const oldPayers = db.billPayers[m];
      db.billPayers[m] = { ...oldPayers, ...Object.fromEntries(entered.map(type => [type, payer])) };
      try { save(); }
      catch (error) { db.billPayers[m] = oldPayers; throw error; }
      return send(res, 200, { updated: entered.length });
    }
    if (req.method === 'PUT' && url.pathname === '/api/bill') {
      const body = await readBody(req);
      const m = month(body.month), type = body.type, amount = money(body.amount);
      if (!BILLS.includes(type)) throw new Error('Choose a valid bill.');
      const payer = body.paidBy == null ? body.paidBy : user(body.paidBy);
      const receipt = body.receipt;
      if (receipt && (typeof receipt !== 'string' || pendingReceipts.get(receipt)?.user !== signedIn || !fs.existsSync(path.join(RECEIPT_DIR, receipt)))) throw new Error('Receipt photo not found.');
      const oldBills = db.bills[m], oldPayers = db.billPayers[m], oldReceipts = db.billReceipts[m];
      if (body.replaceExisting === false && Object.hasOwn(oldBills || {}, type) && oldBills[type] !== amount) {
        return send(res, 409, { error: 'This bill already has a different amount for that month. Replace it?' });
      }
      db.bills[m] = { ...oldBills, [type]: amount };
      if (body.paidBy !== undefined) db.billPayers[m] = { ...oldPayers, [type]: payer };
      if (receipt) db.billReceipts[m] = { ...oldReceipts, [type]: receipt };
      try { save(); }
      catch (error) { db.bills[m] = oldBills; db.billPayers[m] = oldPayers; db.billReceipts[m] = oldReceipts; throw error; }
      if (receipt) {
        pendingReceipts.delete(receipt);
        const prior = oldReceipts?.[type];
        if (prior && prior !== receipt) { try { fs.unlinkSync(path.join(RECEIPT_DIR, prior)); } catch {} }
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/expense') {
      const body = await readBody(req);
      const m = month(body.month), u = user(body.user), amount = money(body.amount);
      if (u !== signedIn) return send(res, 403, { error: 'You can only add your own spending.' });
      const scope = body.scope ?? 'personal';
      if (!['personal', 'household'].includes(scope)) throw new Error('Choose Personal or Household.');
      const paidBy = scope === 'household' ? user(body.paidBy ?? signedIn) : signedIn;
      if (amount <= 0) throw new Error('Spending must be greater than zero.');
      const category = body.category;
      if (!CATEGORIES.includes(category)) throw new Error('Choose a valid category.');
      const date = cleanText(body.date, 'date', 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date || date.slice(0, 7) !== m) throw new Error('Choose a date in the selected month.');
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
      const receipt = body.receipt || null;
      if (receipt && (!/^[0-9a-f-]+\.(jpg|png|webp)$/.test(receipt) || !fs.existsSync(path.join(RECEIPT_DIR, receipt)) || pendingReceipts.get(receipt)?.user !== signedIn)) throw new Error('Receipt photo not found.');
      const items = receipt && Array.isArray(body.items) ? body.items.slice(0, 100)
        .filter(item => typeof item === 'string').map(item => item.trim().slice(0, 80)).filter(Boolean) : [];
      const expense = { id: crypto.randomUUID(), month: m, user: u, amount, scope, paidBy, category, date, note, receipt, items, createdAt: new Date().toISOString() };
      db.expenses.push(expense);
      try { save(); }
      catch (error) {
        db.expenses.pop();
        throw new Error('Could not save spending to disk. Try again before closing the form.');
      }
      if (receipt) pendingReceipts.delete(receipt);
      return send(res, 201, expense);
    }
    if (req.method === 'PATCH' && /^\/api\/expense\/[0-9a-f-]+$/.test(url.pathname)) {
      const expense = db.expenses.find(e => e.id === url.pathname.split('/').pop() && e.scope === 'household' && e.user === signedIn);
      if (!expense) return send(res, 404, { error: 'Household purchase not found.' });
      const body = await readBody(req);
      const paidBy = user(body.paidBy);
      const oldPayer = expense.paidBy;
      expense.paidBy = paidBy;
      try { save(); }
      catch (error) { expense.paidBy = oldPayer; throw error; }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && /^\/api\/expense\/[0-9a-f-]+$/.test(url.pathname)) {
      const id = url.pathname.split('/').pop();
      const index = db.expenses.findIndex(e => e.id === id);
      if (index < 0) return send(res, 404, { error: 'Expense not found.' });
      if (db.expenses[index].user !== signedIn) return send(res, 403, { error: 'You can only delete your own spending.' });
      const receipt = db.expenses[index].receipt;
      const [removed] = db.expenses.splice(index, 1);
      try { save(); }
      catch (error) {
        db.expenses.splice(index, 0, removed);
        throw new Error('Could not remove spending from disk.');
      }
      if (receipt) { try { fs.unlinkSync(path.join(RECEIPT_DIR, receipt)); } catch {} }
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found.' });
  } catch (error) { return send(res, 400, { error: error.message || 'Invalid request.' }); }
}
function staticFile(req, res, url) {
  let target = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!['/index.html', '/app.css', '/theme.css', '/cyber.css', '/app.js'].includes(target)) { res.writeHead(404); return res.end(); }
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
  res.writeHead(200, { 'Content-Type': `${types[path.extname(target)]}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(path.join(PUBLIC_DIR, target)).pipe(res);
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) return api(req, res, url);
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  staticFile(req, res, url);
});
if (require.main === module) server.listen(PORT, '0.0.0.0', () => {
  console.log(`CFF listening on ${PORT}`);
  if (mailConfig.enabled) {
    void syncGmail();
    setInterval(syncGmail, 15 * 60 * 1000).unref();
  }
});
module.exports = { server, snapshot, money, month, parseReceipt, repeatedColumnTotal, mergePurchaseRows, reconciledTotal, recordGmailBill };
