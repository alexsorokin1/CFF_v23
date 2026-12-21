const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cff-test-'));
process.on('exit', () => fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }));
const { server, money, month, parseReceipt, repeatedColumnTotal, mergePurchaseRows, reconciledTotal, recordGmailBill, snapshot } = require('./server');
const { gmailSettings, nextGmailCheck, parseBill, importGmailBills } = require('./gmail-bills');

test('accepts cents and rejects invalid money', () => {
  assert.equal(money(0.29), 0.29);
  assert.throws(() => money(-1));
  assert.throws(() => money(1.234));
});
test('validates month', () => {
  assert.equal(month('2026-12'), '2026-12');
  assert.throws(() => month('2026-13'));
});
test('receipt parsing finds a total and date in selected month', () => {
  const parsed = parseReceipt('Corner Market\nDate 18/12/2026\nSubtotal 40.00\nVAT 6.00\nTOTAL 46.00', '2026-12');
  assert.equal(parsed.amount, 46);
  assert.equal(parsed.date, '2026-12-18');
  assert.equal(parsed.category, 'groceries');
  assert.equal(parseReceipt('TOTAL 1,234.56', '2026-12').amount, 1234.56);
});
test('Hebrew receipt parsing handles total on next line and short date', () => {
  const parsed = parseReceipt('שופרסל דיל\nחשבונית מס קבלה\nתאריך: 18.12.26\nמע״מ 17.00\nסה״כ לתשלום\n₪ 123.45', '2026-12');
  assert.equal(parsed.merchant, 'שופרסל דיל');
  assert.equal(parsed.amount, 123.45);
  assert.equal(parsed.date, '2026-12-18');
  assert.equal(parsed.category, 'groceries');
});
test('Hebrew pharmacy receipt keeps total and category', () => {
  const parsed = parseReceipt('סופר פארם\nסך הכל 1.234,50 ₪\nתאריך 03/01/2027', '2027-01');
  assert.equal(parsed.amount, 1234.50);
  assert.equal(parsed.date, '2027-01-03');
  assert.equal(parsed.category, 'health');
});
test('low quality Hebrew OCR can recover totals without a decimal mark', () => {
  const inferred = parseReceipt('שופרסל שלי\nסכום נטו 15672', '2026-12');
  assert.equal(inferred.amount, 156.72);
  assert.equal(inferred.amountInferred, true);
  assert.equal(parseReceipt('שופרסל שלי\nסהכ לתשלום\n156 72', '2026-12').amount, 156.72);
  assert.equal(parseReceipt('סהכ לתשלום ₪ 156', '2026-12').amount, 156);
});
test('the supplied Shufersal OCR finds 156.72 after a misread total label', () => {
  const parsed = parseReceipt('שופום? 0\nאולוזוו 53 ת.\nמחיר 210.00\nכחבר הככת מתאדיך 01/01/12 : 87.00\nלתפלום\n156.72\nשופרסל22', '2026-12');
  assert.equal(parsed.amount, 156.72);
  assert.equal(parsed.merchant, 'שופרסל');
  assert.equal(parsed.category, 'groceries');
});
test('repeated payment total wins over the receipt savings amount', () => {
  const parsed = parseReceipt('שופרסל22\nni128n? 156.72\nכוטיס 1 חרט 156.72\nסה"כ חסכת נקניה זו: 35.20 ש"ח\nכחנר חסכת מתאריך 01/01/12 : 97.00\nסכום )18: 156.72\nלתחפלום\n156.72\nסכום נטר: 72. 156', '2026-12');
  assert.equal(parsed.amount, 156.72);
});
test('unclear OCR does not invent a purchase total from item prices', () => {
  const parsed = parseReceipt('סופר סטור\nמגבות הפלא 29.90\nכולל מע"ם 10.94\nו 710 ש"ח\nיתרתך המעודכנח היא 50.26', '2026-12');
  assert.equal(parsed.amount, null);
  assert.equal(parsed.merchant, 'סופר סטור');
});
test('payment text with unreadable digits does not turn the next price into a total', () => {
  const noisy = 'סופר סטור\nלתשלום: סדור\n90.29\nכולל מע"ם 71790';
  assert.equal(parseReceipt(noisy, '2026-12').amount, null);
  assert.equal(parseReceipt(`${noisy}\n71 70 : לתשלום`, '2026-12').amount, 71.70);
});
test('focused crops of the Super Store JPEG agree on 71.70', () => {
  assert.equal(repeatedColumnTotal(['8 90\n29 90\n71\n71 70', '14 11\n71 70\noo 76', '71 70\n00 0003 n']), 71.70);
  assert.equal(repeatedColumnTotal(['71 70\n71 70', '29 90']), null);
  assert.equal(repeatedColumnTotal(['71 70\n29 90', '71 70\n29 90']), null);
  assert.equal(repeatedColumnTotal(['7170', '71 70']), 71.70);
  assert.equal(repeatedColumnTotal(['7170', '7170']), null);
  assert.equal(parseReceipt('סופר סטור\nלתשלום: 1', '2026-12').amount, null);
});
test('the compact summary keeps priced products and skips receipt metadata', () => {
  const parsed = parseReceipt([
    'סופר סטור', 'טלפון: 02-6223273', '7290004 משקה סויה וניל 38 70',
    'מלח גס 8.90', '7290108 מגבות הפלא 29.90', 'הנחה 5.80-',
    'לתשלום: 71 70', 'מסוף: 100085', 'סה"כ חסכת 5.80'
  ].join('\n'), '2026-12');
  assert.deepEqual(parsed.items, ['משקה סויה וניל', 'מלח גס', 'מגבות הפלא']);
  assert.equal(parsed.amount, 71.70);
});
test('keeps named items across unit prices, RTL price order and split OCR rows', () => {
  const receipt = 'סופר סטור\n38 70 משקה סויה וניל 7290004\n2 א 7.99 ליחידה 15.98\n7290005 מיץ אפרסק 2 א 7.99 ליחידה 15.98\n7290006 מלח גס\n8.90\nלתשלום 71.70\nכרטיס 71.70';
  const parsed = parseReceipt(receipt, '2026-12');
  assert.deepEqual(parsed.items, ['משקה סויה וניל', 'מיץ אפרסק', 'מלח גס']);
  assert.equal(parsed.amount, 71.70);
});
test('combines complementary item scans and reconciles the photographed receipt total', () => {
  const scans = [
    'סופר סטור\n38 70 משקה סויה וניל 7290004\n-5.80\n29 90 מגבות הפלא 7290108\nלתשלום 71 70',
    '8.90 מלח גס 7290008\n29.90 מגבות הפלא 7290108'
  ];
  const rows = mergePurchaseRows(scans.map(scan => parseReceipt(scan, '2026-12').rows));
  assert.deepEqual(rows.map(row => row.name), ['משקה סויה וניל', 'מגבות הפלא', 'מלח גס']);
  assert.equal(reconciledTotal(rows, scans, [90.29, 71.70]), 71.70);
  assert.equal(reconciledTotal(rows, scans, [90.29]), null);
});
test('weekly Gmail import records the full bill in its due month and preserves an existing amount', async () => {
  const bill = 'Billing period: 01/02/2027 - 31/03/2027\nתאריך אחרון לתשלום: 15/04/2027\nסה״כ לתשלום: ₪1,243.50';
  assert.deepEqual(parseBill(bill), { dueDate: '2027-04-15', amount: 1243.50 });
  assert.equal(parseBill('Total due: 400.00\nTransaction date: 15/04/2027'), null);
  assert.equal(parseBill(`${bill}\nAmount due: 20.00`), null);
  assert.equal(nextGmailCheck('2027-04-15T10:00:00.000Z'), '2027-04-22T10:00:00.000Z');
  assert.equal(nextGmailCheck(null), null);

  const settings = gmailSettings({ GMAIL_SYNC_ENABLED: 'true', GMAIL_CLIENT_ID: 'demo', GMAIL_CLIENT_SECRET: 'demo',
    GMAIL_REFRESH_TOKEN: 'demo', GMAIL_BILL_SENDERS: '{"water":["bill@water.example"]}' });
  let count = 0;
  const counts = await importGmailBills(settings, {
    seen: id => id === 'old', record: recordGmailBill,
    fetcher: async (url, options) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'mock-access' });
      assert.equal(options.headers.Authorization, 'Bearer mock-access');
      if (parsed.searchParams.has('q')) {
        assert.match(parsed.searchParams.get('q'), /from:bill@water\.example/);
        return Response.json({ messages: [{ id: 'ignored' }, { id: 'new' }, { id: 'old' }] });
      }
      if (parsed.pathname.includes('/attachments/')) {
        count++;
        return Response.json({ data: Buffer.from('%PDF-mock').toString('base64url') });
      }
      assert.doesNotMatch(parsed.pathname, /\/old$/);
      const from = parsed.pathname.endsWith('/new') ? 'Utility <bill@water.example>' : 'Fake <unknown@elsewhere.example>';
      return Response.json({ payload: { mimeType: 'application/pdf', headers: [{ name: 'From', value: from }], body: { attachmentId: 'pdf', size: 9 } } });
    },
    pdfReader: async bytes => { assert.equal(bytes.toString(), '%PDF-mock'); return bill; }
  });
  assert.deepEqual(counts, { imported: 1, review: 0, duplicate: 0 });
  assert.equal(count, 1);
  assert.equal(snapshot('2027-04').bills.water, 1243.50);
  assert.equal(snapshot('2027-03').bills.water, undefined);
  assert.equal(recordGmailBill('new', 'water', parseBill(bill)), 'duplicate');
  assert.equal(recordGmailBill('revision', 'water', { dueDate: '2027-04-20', amount: 1200 }), 'review');
  assert.equal(snapshot('2027-04').bills.water, 1243.50);
});
test('salary, shared bill, and spending persist in the monthly state', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const send = async (route, method, body, expectedStatus = 200) => {
    const response = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
    assert.equal(response.status, expectedStatus, `${route}: ${response.status}`);
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  };
  try {
    const themeResponse = await fetch(`${base}/theme.css`);
    assert.equal(themeResponse.status, 200);
    assert.match(await themeResponse.text(), /data-theme="dark"/);
    const cyber = await fetch(`${base}/cyber.css?v=21`);
    assert.equal(cyber.status, 200);
    assert.match(await cyber.text(), /prefers-reduced-motion: reduce/);
    const home = await (await fetch(base)).text();
    assert.match(home, /id="switch-user"[^>]*>Sign out/);
    assert.match(home, /id="mobile-switch"[^>]*>↪<span>Sign out/);
    assert.equal((await (await fetch(`${base}/api/version`)).json()).version, 'gmail-bills-v23');
    await send('/api/state?month=2026-12', 'GET', undefined, 401);
    await send('/api/register', 'POST', { name: 'Alex', password: 'alex-secret-123' }, 201);
    const previousKey = process.env.GEMINI_API_KEY;
    const previousModel = process.env.GEMINI_MODEL;
    const originalFetch = global.fetch;
    process.env.GEMINI_API_KEY = 'test-only-key';
    process.env.GEMINI_MODEL = 'gemini-3.8-flash';
    let modelFields = {
      merchant: 'סופר סטור', date: '2026-12-18', amountDue: 71.70, category: 'groceries',
      items: [{ name: 'משקה סויה וניל', quantity: 3 }, { name: 'מלח גס', quantity: 1 }, { name: 'מגבות נייר', quantity: 1 }]
    };
    const photo = Buffer.alloc(120, 41).toString('base64');
    let billReceipt;
    let failPrimary = false;
    let dnsFailure = false;
    const requestedModels = [];
    global.fetch = (url, options) => {
      if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return originalFetch(url, options);
      const model = String(url).match(/\/models\/([^:]+):generateContent$/)?.[1];
      requestedModels.push(model);
      assert.equal(options.headers['x-goog-api-key'], 'test-only-key');
      const request = JSON.parse(options.body);
      assert.equal(request.contents[0].parts[1].inlineData.data, photo);
      assert.ok(request.generationConfig.responseJsonSchema.properties.items);
      if (dnsFailure) {
        dnsFailure = false;
        throw new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } });
      }
      if (failPrimary && model === 'gemini-3.8-flash') return Promise.resolve(new Response('', { status: 503 }));
      return Promise.resolve(Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(modelFields) }] } }] }));
    };
    try {
      const body = { month: '2026-12', scanner: 'gemini', image: `data:image/jpeg;base64,${photo}` };
      const draft = await send('/api/receipt', 'POST', body);
      assert.equal(draft.amount, 71.70);
      assert.equal(draft.model, 'gemini-3.8-flash');
      assert.equal(draft.scanner, 'gemini');
      assert.deepEqual(draft.items, ['3 × משקה סויה וניל', 'מלח גס', 'מגבות נייר']);
      await send(`/api/receipt/${draft.receipt}`, 'DELETE');
      modelFields = { ...modelFields, amountDue: null, date: '2026-02-29' };
      const cropped = await send('/api/receipt', 'POST', body);
      assert.equal(cropped.amount, null);
      assert.equal(cropped.date, '');
      await send(`/api/receipt/${cropped.receipt}`, 'DELETE');
      failPrimary = true;
      const fallback = await send('/api/receipt', 'POST', body);
      assert.equal(fallback.model, 'gemini-3.1-flash-lite');
      assert.deepEqual(requestedModels.slice(-3), ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite']);
      await send(`/api/receipt/${fallback.receipt}`, 'DELETE');
      failPrimary = false;
      const scannedBill = await send('/api/receipt', 'POST', body);
      billReceipt = scannedBill.receipt;
      await send('/api/bill', 'PUT', { month: '2012-04', type: 'gas', amount: 75, paidBy: 'Alex', receipt: billReceipt, replaceExisting: false });
      await send('/api/bill', 'PUT', { month: '2012-04', type: 'gas', amount: 80, paidBy: 'Alex', replaceExisting: false }, 409);
      assert.equal((await send('/api/state?month=2012-04', 'GET')).bills.gas, 75);
      await send('/api/bill', 'PUT', { month: '2012-04', type: 'gas', amount: 80, paidBy: 'Alex', replaceExisting: true });
      dnsFailure = true;
      modelFields = { ...modelFields, merchant: 'שופרסל', amountDue: 156.72, date: '2012-03-23' };
      const historic = await send('/api/receipt', 'POST', body);
      assert.equal(historic.date, '2012-03-23');
      const saved = await send('/api/expense', 'POST', {
        month: '2012-03', user: 'Alex', amount: historic.amount, date: historic.date,
        category: historic.category, receipt: historic.receipt
      }, 201);
      assert.ok(fs.readFileSync(path.join(process.env.DATA_DIR, 'cff.json'), 'utf8').includes(saved.id));
      const historicMonth = await send('/api/state?month=2012-03', 'GET');
      assert.deepEqual(historicMonth.expenseMonths, ['2012-03']);
      assert.equal(historicMonth.expenses[0].id, saved.id);
      const preview = await fetch(`${base}/api/receipt/${saved.receipt}`, { headers: { Cookie: cookie } });
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get('content-type'), 'image/jpeg');
    } finally {
      global.fetch = originalFetch;
      if (previousKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previousKey;
      if (previousModel === undefined) delete process.env.GEMINI_MODEL; else process.env.GEMINI_MODEL = previousModel;
    }
    await send('/api/register', 'POST', { name: 'alex', password: 'another-secret' }, 400);
    await send('/api/salary', 'PUT', { month: '2026-12', user: 'Alex', amount: 10000 });
    assert.deepEqual(await send('/api/salary/prompt', 'POST', { month: '2026-12' }), { show: false });
    assert.deepEqual(await send('/api/salary/prompt', 'POST', { month: '2027-01' }), { show: true });
    assert.deepEqual(await send('/api/salary/prompt', 'POST', { month: '2027-01' }), { show: false });
    await send('/api/bill', 'PUT', { month: '2026-12', type: 'rent', amount: 4000 });
    await send('/api/expense', 'POST', { month: '2026-12', user: 'Alex', amount: 100, category: 'shopping', date: '2026-12-18', note: 'Shoes' }, 201);
    const state = await (await fetch(`${base}/api/state?month=2026-12`, { headers: { Cookie: cookie } })).json();
    assert.equal(state.salaries.Alex, 10000);
    assert.equal(state.bills.rent, 4000);
    assert.equal(state.expenses.length, 1);
    assert.equal(state.salaries.Alex - state.expenses[0].amount - state.bills.rent / 2, 7900);
    const otherMonth = await (await fetch(`${base}/api/state?month=2027-01`, { headers: { Cookie: cookie } })).json();
    assert.equal(otherMonth.expenses.length, 0);
    assert.equal(otherMonth.previousSalary, 10000);
    const shared = await send('/api/expense', 'POST', { month: '2026-12', user: 'Alex', scope: 'household', amount: 71.70, category: 'groceries', date: '2026-12-18' }, 201);
    await send('/api/logout', 'POST', {});
    await send('/api/register', 'POST', { name: 'Galik', password: 'galik-secret-123' }, 201);
    await send('/api/register', 'POST', { name: 'Third', password: 'third-secret-123' }, 409);
    await send('/api/salary', 'PUT', { month: '2026-12', user: 'Alex', amount: 5 }, 403);
    await send('/api/logout', 'POST', {});
    await send('/api/login', 'POST', { name: 'galik', password: 'galik-secret-123' });
    assert.deepEqual(await send('/api/salary/prompt', 'POST', { month: '2027-01' }), { show: true });
    assert.equal((await send('/api/state?month=2027-01', 'GET')).previousSalary, null);
    await send('/api/salary', 'PUT', { month: '2026-12', user: 'Galik', amount: 9000 });
    const galikState = await (await fetch(`${base}/api/state?month=2026-12`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(Object.keys(galikState.salaries), ['Galik']);
    assert.equal(galikState.salaries.Galik, 9000);
    assert.deepEqual(galikState.expenses.map(expense => expense.id), [shared.id]);
    assert.equal(galikState.expenses[0].scope, 'household');
    assert.equal(galikState.settlement.from, 'Galik');
    assert.equal(galikState.settlement.to, 'Alex');
    assert.equal(galikState.settlement.amount, 35.85);
    assert.equal(galikState.settlement.unassignedBills, 4000);
    assert.deepEqual(galikState.expenseMonths, ['2026-12']);
    await send(`/api/expense/${shared.id}`, 'DELETE', undefined, 403);
    await send(`/api/expense/${shared.id}`, 'PATCH', { paidBy: 'Galik' }, 404);
    assert.equal(galikState.bills.rent, 4000);
    const billMonth = await send('/api/state?month=2012-04', 'GET');
    assert.equal(billMonth.billReceipts.gas, billReceipt);
    assert.equal(billMonth.bills.gas, 80);
    assert.equal(billMonth.expenses.length, 0);
    assert.equal((await fetch(`${base}/api/receipt/${billReceipt}`, { headers: { Cookie: cookie } })).status, 200);
    const paidByGalik = await send('/api/expense', 'POST', { month: '2026-12', user: 'Galik', paidBy: 'Galik', scope: 'household', amount: 30.01, category: 'groceries', date: '2026-12-19' }, 201);
    let summary = (await send('/api/state?month=2026-12', 'GET')).settlement;
    assert.deepEqual([summary.from, summary.to, summary.amount], ['Galik', 'Alex', 20.85]);
    await send('/api/bill', 'PUT', { month: '2026-12', type: 'internet', amount: 100, paidBy: 'Galik' });
    summary = (await send('/api/state?month=2026-12', 'GET')).settlement;
    assert.deepEqual([summary.from, summary.to, summary.amount], ['Alex', 'Galik', 29.15]);
    await send(`/api/expense/${paidByGalik.id}`, 'PATCH', { paidBy: 'Alex' });
    summary = (await send('/api/state?month=2026-12', 'GET')).settlement;
    assert.deepEqual([summary.from, summary.to, summary.amount], ['Galik', 'Alex', 0.85]);
    assert.deepEqual(await send('/api/bills/payer', 'PUT', { month: '2026-12', paidBy: 'Galik' }), { updated: 2 });
    const reallocated = await send('/api/state?month=2026-12', 'GET');
    assert.deepEqual(reallocated.billPayers, { rent: 'Galik', internet: 'Galik' });
    assert.deepEqual([reallocated.settlement.from, reallocated.settlement.to, reallocated.settlement.amount], ['Alex', 'Galik', 1999.15]);
    await send('/api/expense', 'POST', { month: '2027-01', user: 'Galik', paidBy: 'Galik', scope: 'household', amount: 40, category: 'groceries', date: '2027-01-01' }, 201);
    await send('/api/expense', 'POST', { month: '2027-01', user: 'Galik', paidBy: 'Alex', scope: 'household', amount: 20, category: 'groceries', date: '2027-01-02' }, 201);
    await send('/api/expense', 'POST', { month: '2027-01', user: 'Galik', paidBy: 'Alex', scope: 'household', amount: 120, category: 'other', note: 'Living room furniture', date: '2027-01-03' }, 201);
    const variable = await send('/api/state?month=2027-01', 'GET');
    assert.deepEqual(variable.expenses.map(expense => expense.category), ['other', 'groceries', 'groceries']);
    assert.equal(variable.expenses[0].note, 'Living room furniture');
    assert.deepEqual(variable.bills, {});
    assert.deepEqual([variable.settlement.from, variable.settlement.to, variable.settlement.amount], ['Galik', 'Alex', 50]);
    const startsAt = new Date(Date.now() + 3600000).toISOString();
    await send('/api/bills/meeting', 'PUT', { month: '2027-01', startsAt });
    await send('/api/settlement/transfer', 'POST', { month: '2027-01', amount: 49, to: 'Alex' }, 409);
    await send('/api/settlement/transfer', 'POST', { month: '2027-01', amount: 50, to: 'Alex' }, 201);
    await send('/api/settlement/transfer', 'POST', { month: '2027-01', amount: 50, to: 'Alex' }, 409);
    const waiting = (await send('/api/state?month=2027-01', 'GET')).settlement;
    assert.equal(waiting.amount, 50);
    assert.equal(waiting.pending.cents, 5000);
    await send('/api/settlement/transfer', 'PUT', { month: '2027-01', id: waiting.pending.id, action: 'confirm' }, 403);
    await send('/api/logout', 'POST', {});
    await send('/api/login', 'POST', { name: 'Alex', password: 'alex-secret-123' });
    assert.deepEqual((await send('/api/state?month=2027-01', 'GET')).billMeeting, { startsAt, setBy: 'Galik' });
    await send('/api/settlement/transfer', 'PUT', { month: '2027-01', id: waiting.pending.id, action: 'confirm' });
    const settled = (await send('/api/state?month=2027-01', 'GET')).settlement;
    assert.equal(settled.amount, 0);
    assert.equal(settled.pending, null);
    assert.equal(settled.confirmed[0].id, waiting.pending.id);
    await send('/api/expense', 'POST', { month: '2027-01', user: 'Alex', scope: 'household', amount: 20, category: 'groceries', date: '2027-01-04' }, 201);
    const freshBalance = (await send('/api/state?month=2027-01', 'GET')).settlement;
    assert.deepEqual([freshBalance.from, freshBalance.to, freshBalance.amount], ['Galik', 'Alex', 10]);
    await send('/api/bills/meeting', 'PUT', { month: '2027-01', startsAt: null });
    assert.equal((await send('/api/state?month=2027-01', 'GET')).billMeeting, null);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
