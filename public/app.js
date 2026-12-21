const $ = id => document.getElementById(id);
const today = new Date();
const localDate = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const state = { user: null, month: localDate(today).slice(0,7), data: null, view: 'overview', receipt: null };
function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelectorAll('[data-theme-toggle]').forEach(button => {
    button.querySelector('.theme-icon').textContent = dark ? '☀' : '☾';
    button.querySelector('.theme-label').textContent = dark ? 'Light mode' : 'Dark mode';
    button.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    button.setAttribute('aria-pressed', String(dark));
  });
  document.querySelector('meta[name="theme-color"]').content = dark ? '#090b16' : '#ebedf5';
}
applyTheme(document.documentElement.dataset.theme);
document.querySelectorAll('[data-theme-toggle]').forEach(button => button.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('cff-theme', next); } catch {}
}));
const labels = { shopping:'Shopping', 'going out':'Going out', groceries:'Groceries', transport:'Transport', health:'Health', unexpected:'Unexpected', other:'Other', rent:'Rent', water:'Water', electricity:'Electricity', internet:'Internet', gas:'Gas' };
const icons = { shopping:'◈', 'going out':'✳', groceries:'◉', transport:'↗', health:'✚', unexpected:'!', other:'•', rent:'⌂', water:'≈', electricity:'ϟ', internet:'⌁', gas:'◌' };
const money = n => new Intl.NumberFormat(undefined, { style:'currency', currency:state.data?.currency || 'ILS', maximumFractionDigits:2 }).format(n || 0);
const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const toast = message => { const el=$('toast'); el.textContent=message; el.classList.add('show'); clearTimeout(toast.timer); toast.timer=setTimeout(()=>el.classList.remove('show'),3500); };
async function request(url, options={}) { const res=await fetch(url,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}}); const data=await res.json(); if(!res.ok) { const error=new Error(data.error||'Something went wrong.');error.status=res.status;throw error; } return data; }
async function load() { state.data=await request(`/api/state?month=${state.month}`); render(); }
function expenseShare(expense) {
  if (expense.scope !== 'household') return expense.amount;
  const halfCents = Math.round(expense.amount * 100) / 2;
  return ((expense.paidBy || expense.user) === state.user ? Math.ceil(halfCents) : Math.floor(halfCents)) / 100;
}
function payerOptions(current, includeUnassigned = false) {
  const empty = includeUnassigned ? '<option value="">No payer recorded</option>' : '';
  return empty + state.data.users.map(name => `<option value="${escapeHtml(name)}"${name === current ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
}
function renderSettlement() {
  const summary = state.data.settlement;
  $('settlement-month').textContent = monthLabel(state.month);
  $('settlement-headline').textContent = !summary ? 'Available when both accounts are set up.'
    : summary.amount === 0 ? (summary.confirmed.length ? 'Paid · confirmed by both' : 'No transfer due') : summary.from === state.user
      ? `Send ${money(summary.amount)} to ${summary.to}` : `${summary.from} owes you ${money(summary.amount)}`;
  $('settlement-breakdown').innerHTML = (summary?.accounts || []).map(account => `<div><strong>${escapeHtml(account.name)}</strong><span>Paid ${money(account.paid)} · Owes ${money(account.owed)} for the other person’s payments</span></div>`).join('');
  $('settlement-unassigned').textContent = summary?.unassignedBills > 0 ? `${money(summary.unassignedBills)} in bills has no payer recorded.` : '';
  const pending = summary?.pending;
  $('transfer-sent').classList.toggle('hidden', Boolean(pending) || summary?.from !== state.user);
  $('transfer-confirm').classList.toggle('hidden', pending?.to !== state.user);
  $('transfer-cancel').classList.toggle('hidden', !pending);
  $('transfer-status').textContent = pending ? `${pending.from} marked ${money(pending.cents / 100)} as sent. Waiting for ${pending.to} to confirm.` : '';
  $('transfer-history').classList.toggle('hidden', !summary?.confirmed.length);
  $('transfer-history-list').replaceChildren(...(summary?.confirmed || []).map(transfer => {
    const item = document.createElement('li');
    item.textContent = `${transfer.from} paid ${transfer.to} ${money(transfer.cents / 100)} · Confirmed ${new Date(transfer.confirmedAt).toLocaleDateString()}`;
    return item;
  }));
}
function renderBillMeeting() {
  const meeting = state.data.billMeeting;
  const input = $('bill-meeting-time');
  const date = meeting ? new Date(meeting.startsAt) : null;
  const time = date?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  $('bill-meeting-status').textContent = meeting ? `${time} · Set by ${meeting.setBy}` : 'No meeting scheduled for this month’s bills.';
  $('bill-meeting-zone').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time';
  if (date) {
    const pad = n => String(n).padStart(2, '0');
    input.value = `${localDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } else input.value = '';
  $('bill-meeting-save').textContent = meeting ? 'Update meeting' : 'Schedule meeting';
  $('bill-meeting-cancel').classList.toggle('hidden', !meeting);
}
function billTotal(){ return Object.values(state.data.bills).reduce((s,v)=>s+Number(v||0),0); }
function salary(){ return state.data.salaries[state.user] ?? state.data.previousSalary ?? undefined; }
function monthLabel(month) {
  return new Date(`${month}-01T12:00:00`).toLocaleString(undefined, { month: 'long', year: 'numeric' });
}
function showView(view) { const changed=state.view!==view;state.view=view; document.querySelectorAll('.view').forEach(el=>el.classList.toggle('hidden',el.id!==`view-${view}`)); document.querySelectorAll('[data-view]').forEach(el=>el.classList.toggle('active',el.dataset.view===view)); window.scrollTo(0,0);if(changed&&view==='bills')refreshGmail(); }

let gmailPoll;
async function refreshGmail() {
  clearTimeout(gmailPoll);
  try {
    const status = await request('/api/bills/gmail');
    const date = time => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const pieces = [status.running ? 'Checking Gmail…' : status.enabled ? 'Checks Gmail once a week.' : 'Gmail sync is off.'];
    if (status.lastRun && !status.running) pieces.push(`Last check ${date(status.lastRun)}.`);
    if (status.nextRun && !status.running) pieces.push(`Next check around ${date(status.nextRun)}.`);
    if (status.error) pieces.push(status.error);
    $('gmail-status').textContent = pieces.join(' ');
    $('gmail-sync-now').disabled = !status.enabled || status.running;
    $('gmail-sync-now').classList.toggle('hidden', !status.enabled);
    $('gmail-imports').replaceChildren(...status.recent.map(record => {
      const entry = document.createElement('li');
      const period = record.month ? ` · ${monthLabel(record.month)}` : '';
      const amount = record.amount ? ` · ${money(record.amount)}` : '';
      entry.textContent = `${labels[record.type]}${period}${amount} · ${record.status === 'review' ? `Review: ${record.reason}` : 'Imported'}`;
      return entry;
    }));
    if (status.running && state.view === 'bills') gmailPoll = setTimeout(refreshGmail, 2000);
    else if ($('gmail-panel').dataset.waiting === 'true') {
      delete $('gmail-panel').dataset.waiting;
      if (state.view === 'bills') await load();
    }
  } catch (error) { $('gmail-status').textContent = error.message; }
}
$('gmail-sync-now').addEventListener('click', async () => {
  $('gmail-sync-now').disabled = true;
  try {
    await request('/api/bills/gmail/sync', { method: 'POST' });
    $('gmail-panel').dataset.waiting = 'true';
    await refreshGmail();
  } catch (error) { toast(error.message); $('gmail-sync-now').disabled = false; }
});
function render(){
  if(!state.user||!state.data)return;
  const expenses = state.data.expenses;
  const spending = expenses.reduce((sum, expense) => sum + expenseShare(expense), 0);
  const household = expenses.filter(expense => expense.scope === 'household').reduce((sum, expense) => sum + expenseShare(expense), 0);
  const bills=billTotal(), income=salary();
  const billShare = state.data.settlement?.accounts.find(account => account.name === state.user)?.billShare ?? bills / 2;
  const balance=(income||0)-spending-billShare;
  $('hello-name').textContent=state.user; $('side-name').textContent=state.user; $('side-avatar').textContent=state.user[0].toUpperCase(); $('side-avatar').className='avatar avatar-user';
  $('hero-savings').textContent=income===undefined?'Add your salary':money(Math.max(0,balance));
  $('hero-caption').textContent=income===undefined?'Enter your take home pay to see your savings estimate.':balance<0?`Your spending is ${money(-balance)} over your salary this month.`:'Salary minus personal spending and your share of household purchases and bills.';
  $('stat-salary').textContent=income===undefined?'—':money(income); $('stat-personal').textContent=money(spending); $('stat-bills').textContent=money(billShare); $('stat-transactions').textContent=`Includes ${money(household)} in household purchases`;
  $('stat-salary-note').textContent = income !== undefined && state.data.salaries[state.user] === undefined ? 'Carried forward from your last salary' : 'For this month';
  $('expense-total').textContent=money(spending); $('expense-count').textContent=expenses.length; $('bill-total').textContent=money(bills); $('bill-half').textContent=money(billShare);
  renderSettlement();
  renderBillMeeting();
  const history = $('spending-month');
  history.replaceChildren(new Option('Months with spending', ''));
  for (const month of state.data.expenseMonths || []) history.add(new Option(monthLabel(month), month));
  history.value = state.data.expenseMonths?.includes(state.month) ? state.month : '';
  const groups={}; for(const e of expenses)groups[e.category]=(groups[e.category]||0)+expenseShare(e);
  const sorted=Object.entries(groups).sort((a,b)=>b[1]-a[1]);
  $('category-list').innerHTML=sorted.length?sorted.map(([key,val])=>`<div class="category-row"><div class="cat-icon">${icons[key]}</div><div class="category-info"><div class="category-title"><span>${labels[key]}</span><span>${money(val)}</span></div><div class="category-track"><div class="category-bar" style="width:${spending?Math.max(3,val/spending*100):0}%"></div></div></div></div>`).join(''):'<div class="empty">No spending yet this month.<br>Add a transaction to see your breakdown.</div>';
  $('bill-snapshot').innerHTML=state.data.billTypes.map(key=>`<div class="bill-row"><span class="bill-icon">${icons[key]}</span><span class="name">${labels[key]}</span><span class="amount">${money(state.data.bills[key]||0)}</span></div>`).join('');
  $('bill-list').innerHTML=state.data.billTypes.map(key=>`<div class="bill-edit-row"><span class="bill-icon">${icons[key]}</span><div><strong>${labels[key]}</strong>${state.data.billReceipts[key] ? `<button type="button" class="bill-receipt" data-preview-receipt="${encodeURIComponent(state.data.billReceipts[key])}" aria-label="View ${labels[key]} receipt">Receipt</button>` : ''}</div><input data-bill="${key}" type="number" min="0" max="100000000" step="0.01" placeholder="0.00" value="${state.data.bills[key]??''}" aria-label="${labels[key]} amount"><label class="bill-payer"><small>Paid by</small><select data-bill-payer="${key}" aria-label="Who paid ${labels[key]}">${payerOptions(state.data.billPayers[key], true)}</select></label><button data-save-bill="${key}">Save</button></div>`).join('');
  $('bulk-bill-payer').innerHTML = '<option value="">Choose who paid</option>' + payerOptions();
  $('bulk-bill-submit').disabled = bills <= 0;
  const row=e=>`<div class="transaction"><span class="cat-icon">${icons[e.category]}</span><div class="details"><strong dir="auto">${escapeHtml(e.note||labels[e.category])}</strong><small>${e.scope==='household'?`Household · Paid by ${escapeHtml(e.paidBy || e.user)} · Your share ${money(expenseShare(e))} · `:'Personal · '}${labels[e.category]} · ${escapeHtml(e.date)}</small>${e.scope==='household'&&e.user===state.user ? `<label class="purchase-payer"><small>Change payer</small><select data-purchase-payer="${e.id}" aria-label="Who paid for this purchase">${payerOptions(e.paidBy || e.user)}</select></label>`:''}</div><span class="amount">−${money(e.amount)}</span>${e.receipt?`<button type="button" class="receipt-link" data-preview-receipt="${encodeURIComponent(e.receipt)}" aria-label="View receipt photo" title="View receipt photo">▧</button>`:''}${e.user===state.user?`<button class="delete-btn" data-delete="${e.id}" title="Delete spending">×</button>`:''}${e.items?.length?`<details class="scan-details"><summary>Items bought</summary><ul dir="auto">${e.items.map(item=>"<li>"+escapeHtml(item)+"</li>").join("")}</ul></details>`:''}</div>`;
  $('recent-list').innerHTML=expenses.length?expenses.slice(0,4).map(row).join(''):'<div class="empty">No transactions yet. Add your first one.</div>';
  $('expense-list').innerHTML=expenses.length?expenses.map(row).join(''):'<div class="empty">No transactions for this month.</div>';
  showView(state.view);
}
function openSalary(){ $('salary-month-label').textContent=new Date(`${state.month}-01T12:00:00`).toLocaleString(undefined,{month:'long',year:'numeric'}); $('salary-amount').value=salary()??''; $('salary-currency').textContent=money(0).replace(/[\d.,\s\u00a0]/g,'')||'₪'; $('salary-dialog').showModal(); }
function openAccountDialog(id){if(location.protocol==='file:'){toast('This is a design preview. Run CFF with Docker or Node to sign in.');return}$(id==='register-dialog'?'register-form':'login-form').reset();$(id).showModal();}
async function maybePromptSalary() {
  const month = state.month;
  if (month !== localDate(new Date()).slice(0, 7) || state.data?.salaries[state.user] !== undefined) return;
  const result = await request('/api/salary/prompt', { method: 'POST', body: JSON.stringify({ month }) });
  if (result.show && state.month === month && !$('salary-dialog').open) openSalary();
}
async function openApp(user){state.user=user;$('entry').classList.add('hidden');$('app').classList.remove('hidden');try{await load();await maybePromptSalary();}catch(e){toast(e.message);}}
async function discardReceipt(){if(!state.receipt)return;const name=state.receipt;state.receipt=null;try{await request(`/api/receipt/${encodeURIComponent(name)}`,{method:'DELETE'});}catch{}}
let scanSerial=0;
function close(id){ if(id==='expense-dialog'){scanSerial++;discardReceipt()}$(id).close(); }
$('new-account').addEventListener('click',()=>openAccountDialog('register-dialog'));
$('existing-account').addEventListener('click',()=>openAccountDialog('login-dialog'));
async function logout(){try{await request('/api/logout',{method:'POST'});location.reload();}catch{toast('Could not sign out. Try again.');}}
$('switch-user').addEventListener('click',logout); $('mobile-switch').addEventListener('click',logout);
async function init(){try{const session=await request('/api/session');if(session.user)await openApp(session.user);if(!session.canRegister){$('new-account').disabled=true;$('new-account').querySelector('small').textContent='This household already has two accounts';}}catch(e){toast(e.message)}}
if(location.protocol==='file:')toast('Design preview only. Run CFF with Docker or Node to use it.');else init();
$('register-form').addEventListener('submit',async e=>{e.preventDefault();if($('register-password').value!==$('register-confirm').value){toast('Passwords do not match.');return}const button=e.target.querySelector('[type=submit]');button.disabled=true;try{const result=await request('/api/register',{method:'POST',body:JSON.stringify({name:$('register-name').value,password:$('register-password').value})});close('register-dialog');await openApp(result.user);toast('Account created.')}catch(err){toast(err.message)}finally{button.disabled=false}});
$('login-form').addEventListener('submit',async e=>{e.preventDefault();const button=e.target.querySelector('[type=submit]');button.disabled=true;try{const result=await request('/api/login',{method:'POST',body:JSON.stringify({name:$('login-name').value,password:$('login-password').value})});close('login-dialog');await openApp(result.user);}catch(err){toast(err.message)}finally{button.disabled=false}});
document.querySelectorAll('[data-view]').forEach(el=>el.addEventListener('click',()=>showView(el.dataset.view)));
document.querySelectorAll('[data-go]').forEach(el=>el.addEventListener('click',()=>showView(el.dataset.go)));
$('month').value=state.month; $('month').addEventListener('change',async e=>{if(!e.target.value)return;state.month=e.target.value;try{await load();await maybePromptSalary();}catch(err){toast(err.message)}});
$('spending-month').addEventListener('change', async e => {
  if (!e.target.value) return;
  state.month = e.target.value;
  $('month').value = state.month;
  try { await load(); } catch (error) { toast(error.message); }
});
$('edit-salary').addEventListener('click',openSalary);
const receiptViewer = $('receipt-viewer');
const receiptImage = $('receipt-viewer-image');
const receiptMessage = $('receipt-viewer-status');
document.addEventListener('click', event => {
  const button = event.target.closest('button[data-preview-receipt]');
  if (!button) return;
  receiptMessage.textContent = 'Loading receipt…';
  receiptImage.hidden = true;
  receiptViewer.showModal();
  receiptImage.src = `/api/receipt/${button.dataset.previewReceipt}`;
});
receiptImage.addEventListener('load', () => {
  if (!receiptViewer.open) return;
  receiptImage.hidden = false;
  receiptMessage.textContent = '';
});
receiptImage.addEventListener('error', () => {
  if (receiptViewer.open) receiptMessage.textContent = 'Could not load this receipt photo.';
});
receiptViewer.addEventListener('close', () => receiptImage.removeAttribute('src'));
document.querySelectorAll('[data-close]').forEach(el=>el.addEventListener('click',()=>close(el.dataset.close)));
$('expense-dialog').addEventListener('cancel',()=>{scanSerial++;discardReceipt()});
$('salary-form').addEventListener('submit',async e=>{e.preventDefault();const button=e.target.querySelector('[type=submit]');button.disabled=true;try{await request('/api/salary',{method:'PUT',body:JSON.stringify({month:state.month,user:state.user,amount:Number($('salary-amount').value)})});close('salary-dialog');await load();toast('Salary saved.');}catch(err){toast(err.message)}finally{button.disabled=false}});
function billChoice() { return $('expense-scope').value === 'bill' ? $('expense-bill-type').value : null; }
function isFixedBill() { return ![null, 'groceries', 'other'].includes(billChoice()); }
function updateSpendingType(resetPayer = false) {
  const scope = $('expense-scope').value;
  const choice = billChoice();
  $('expense-payer-field').classList.toggle('hidden', scope === 'personal');
  $('expense-payer').required = scope !== 'personal';
  if (resetPayer) $('expense-payer').innerHTML = (scope === 'bill' ? '<option value="">Choose who paid</option>' : '') + payerOptions(scope === 'bill' ? null : state.user);
  $('expense-bill-field').classList.toggle('hidden', scope !== 'bill');
  $('expense-bill-type').required = scope === 'bill';
  $('expense-category-field').classList.toggle('hidden', scope === 'bill');
  $('expense-note-field').classList.toggle('hidden', isFixedBill());
  $('expense-note-label').textContent = choice === 'other' ? 'Describe the purchase' : 'Merchant or note';
  $('expense-note').placeholder = choice === 'other' ? 'e.g. Furniture for the living room' : 'What was it for?';
  $('expense-note').required = choice === 'other';
  $('receipt-preview').classList.toggle('hidden', isFixedBill() || !state.receipt);
  $('save-spending').textContent = isFixedBill() ? 'Save shared bill' : 'Save spending ↗';
}
$('expense-scope').addEventListener('change', () => updateSpendingType(true));
$('expense-bill-type').addEventListener('change', () => updateSpendingType());
let acceptedReceiptDate = '';
function resetReceiptDateChoice() {
  const button = $('use-receipt-date');
  if (acceptedReceiptDate && $('expense-date').value === acceptedReceiptDate) {
    $('expense-date').value = button.dataset.previousDate;
  }
  acceptedReceiptDate = '';
  delete button.dataset.receiptDate;
  delete button.dataset.previousDate;
  button.classList.add('hidden');
}
function showReceiptDate(date) {
  const button = $('use-receipt-date');
  if (!date) return '';
  if (date.slice(0, 7) === state.month) {
    $('expense-date').value = date;
    return '';
  }
  button.dataset.receiptDate = date;
  button.textContent = `Use scanned date ${date}`;
  button.classList.remove('hidden');
  return `Scanner read ${date}. Check the date before saving.`;
}
$('use-receipt-date').addEventListener('click', () => {
  const button = $('use-receipt-date');
  if (!button.dataset.receiptDate) return;
  button.dataset.previousDate = $('expense-date').value;
  acceptedReceiptDate = button.dataset.receiptDate;
  $('expense-date').value = acceptedReceiptDate;
  button.classList.add('hidden');
  $('receipt-status').textContent = `This entry will be saved in ${monthLabel(acceptedReceiptDate.slice(0, 7))}.`;
});
function openExpense(){if(!state.data)return;scanSerial++;discardReceipt();resetReceiptDateChoice();$('expense-form').reset();updateSpendingType(true);$('scanner-picker').classList.toggle('hidden',!state.data?.geminiAvailable);$('receipt-scanner').value=state.data?.geminiAvailable?'gemini':'local';$('expense-form').querySelector('[type=submit]').disabled=false;$('expense-date').value=localDate(today).startsWith(state.month)?localDate(today):`${state.month}-01`;$('receipt-status').classList.add('hidden');$('receipt-preview').classList.add('hidden');$('expense-currency').textContent=money(0).replace(/[\d.,\s\u00a0]/g,'')||'₪';$('expense-dialog').showModal();}
$('add-expense-top').addEventListener('click',openExpense);$('add-expense-page').addEventListener('click',openExpense);
$('receipt-photo').addEventListener('change',async e=>{
  const file=e.target.files[0];if(!file)return;if(file.size>8*1024*1024){toast('Choose a receipt photo under 8 MB.');return}const thisScan=++scanSerial;await discardReceipt();
  resetReceiptDateChoice();
  const scanner = $('receipt-scanner').value;
  const status=$('receipt-status');status.classList.remove('hidden');status.textContent=scanner==='gemini'?'Reading with Gemini…':'Reading with Local OCR…';
  const saveButton=$('expense-form').querySelector('[type=submit]');saveButton.disabled=true;$('receipt-preview').classList.add('hidden');
  try{const image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file)});
    const draft=await request('/api/receipt',{method:'POST',body:JSON.stringify({month:state.month,image,scanner})});
    if(thisScan!==scanSerial||!$('expense-dialog').open){try{await request(`/api/receipt/${encodeURIComponent(draft.receipt)}`,{method:'DELETE'})}catch{}return}
    state.receipt=draft.receipt;
    $('expense-amount').value=draft.amount??'';if(draft.merchant && billChoice() !== 'other' && !$('expense-note').value.trim())$('expense-note').value=draft.merchant;$('expense-category').value=draft.category;
    $('receipt-items').value=(draft.items||[]).join('\n');
    const isBill = isFixedBill();
    $('receipt-preview').classList.toggle('hidden', isBill);
    const scanMessages = [];
    if (!draft.amount) scanMessages.push('Enter the total from the receipt.');
    if (!isBill && !draft.items?.length) scanMessages.push('No items detected. You can add them below.');
    const dateMessage = showReceiptDate(draft.date);
    if (dateMessage) scanMessages.push(dateMessage);
    const source = draft.scanner === 'gemini' ? `Gemini (${draft.model || 'default model'})` : 'Local OCR';
    status.textContent = `${source}. ${scanMessages.join(' ') || (isBill ? 'Review the bill total.' : 'Review items and total.')}`;
  }catch(err){if(thisScan===scanSerial){state.receipt=null;status.textContent=err.message;$('receipt-photo').value=''}}finally{if(thisScan===scanSerial)saveButton.disabled=false}
});
$('expense-form').addEventListener('submit', async e => {
  e.preventDefault();
  const button = e.target.querySelector('[type=submit]');
  button.disabled = true;
  try {
    const date = $('expense-date').value;
    const expenseMonth = date.slice(0, 7);
    if (expenseMonth !== state.month && date !== acceptedReceiptDate && !confirm(`Save this entry in ${monthLabel(expenseMonth)}?`)) return;
    const choice = billChoice();
    const isBill = isFixedBill();
    const note = $('expense-note').value.trim();
    if (choice === 'other' && !note) { toast('Enter a description for this shared purchase.'); return; }
    if (isBill) {
      const bill = { month: expenseMonth, type: $('expense-bill-type').value,
        amount: Number($('expense-amount').value), paidBy: $('expense-payer').value,
        receipt: state.receipt, replaceExisting: false };
      const saveBill = () => request('/api/bill', { method: 'PUT', body: JSON.stringify(bill) });
      try { await saveBill(); }
      catch (error) {
        if (error.status !== 409) throw error;
        if (!confirm(error.message)) return;
        bill.replaceExisting = true;
        await saveBill();
      }
    } else await request('/api/expense', { method: 'POST', body: JSON.stringify({
      month: expenseMonth, user: state.user, amount: Number($('expense-amount').value),
      date, category: choice ?? $('expense-category').value,
      scope: choice === null ? $('expense-scope').value : 'household', paidBy: $('expense-payer').value, note,
      receipt: state.receipt, items: $('receipt-items').value.split('\n')
    }) });
    state.receipt = null;
    close('expense-dialog');
    if (isBill && expenseMonth === state.month) showView('bills');
    await load();
    toast(`${isBill ? 'Shared bill' : 'Spending'} saved in ${monthLabel(expenseMonth)}.`);
  } catch (err) { toast(err.message); }
  finally { button.disabled = false; }
});
$('bulk-bill-form').addEventListener('submit', async event => {
  event.preventDefault();
  const paidBy = $('bulk-bill-payer').value;
  const month = state.month;
  if (!paidBy || !confirm(`Mark ${paidBy} as the payer for every entered bill in ${monthLabel(month)}?`)) return;
  const button = $('bulk-bill-submit');
  button.disabled = true;
  try {
    const result = await request('/api/bills/payer', { method: 'PUT', body: JSON.stringify({ month, paidBy }) });
    await load();
    toast(`${result.updated} ${result.updated === 1 ? 'bill' : 'bills'} marked as paid by ${paidBy}.`);
  } catch (error) { toast(error.message); }
  finally { button.disabled = billTotal() <= 0; }
});
async function updateTransfer(action, button) {
  const summary = state.data?.settlement;
  if (!summary) return;
  const start = action === 'sent';
  const transfer = summary.pending;
  if (!start && !transfer) return;
  const prompt = start ? `Did you send ${money(summary.amount)} to ${summary.to}?`
    : action === 'confirm' ? `Did you receive ${money(transfer.cents / 100)} from ${transfer.from}?` : 'Cancel this pending confirmation?';
  if (!confirm(prompt)) return;
  button.disabled = true;
  try {
    await request('/api/settlement/transfer', { method: start ? 'POST' : 'PUT', body: JSON.stringify(start
      ? { month: state.month, amount: summary.amount, to: summary.to }
      : { month: state.month, id: transfer.id, action }) });
    await load();
    toast(start ? 'Transfer marked as sent.' : action === 'confirm' ? 'Payment confirmed by both.' : 'Pending transfer canceled.');
  } catch (error) {
    if (error.status === 409) { try { await load(); } catch {} }
    toast(error.message);
  } finally { button.disabled = false; }
}
for (const action of ['sent', 'confirm', 'cancel']) {
  const button = $(`transfer-${action}`);
  button.addEventListener('click', () => updateTransfer(action, button));
}
$('refresh-settlement').addEventListener('click', async () => {
  try { await load(); }
  catch (error) { toast(error.message); }
});
async function saveBillMeeting(startsAt, button) {
  button.disabled = true;
  try {
    await request('/api/bills/meeting', { method: 'PUT', body: JSON.stringify({ month: state.month, startsAt }) });
    await load();
    toast(startsAt ? 'Bill review meeting saved for both accounts.' : 'Bill review meeting canceled.');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
}
$('bill-meeting-form').addEventListener('submit', event => {
  event.preventDefault();
  const date = new Date($('bill-meeting-time').value);
  if (!Number.isFinite(+date) || +date <= Date.now()) { toast('Choose a future meeting date and time.'); return; }
  saveBillMeeting(date.toISOString(), $('bill-meeting-save'));
});
$('bill-meeting-cancel').addEventListener('click', () => {
  if (confirm('Cancel the bill review meeting for both accounts?')) saveBillMeeting(null, $('bill-meeting-cancel'));
});
$('bill-list').addEventListener('click',async e=>{const key=e.target.dataset.saveBill;if(!key)return;const input=document.querySelector(`[data-bill="${key}"]`);const payer=document.querySelector(`[data-bill-payer="${key}"]`);if(input.value===''){toast('Enter an amount, including 0.');return}if(!input.reportValidity())return;e.target.disabled=true;try{await request('/api/bill',{method:'PUT',body:JSON.stringify({month:state.month,type:key,amount:Number(input.value),paidBy:payer.value||null})});await load();toast(`${labels[key]} saved.`)}catch(err){toast(err.message)}finally{e.target.disabled=false}});
document.addEventListener('change', async event => {
  const select = event.target;
  if (!select.dataset.purchasePayer) return;
  const expense = state.data.expenses.find(e => e.id === select.dataset.purchasePayer);
  select.disabled = true;
  try {
    await request(`/api/expense/${select.dataset.purchasePayer}`, { method: 'PATCH', body: JSON.stringify({ paidBy: select.value }) });
    await load();
    toast('Payer updated.');
  } catch (error) {
    if (expense) select.value = expense.paidBy || expense.user;
    toast(error.message);
  } finally { select.disabled = false; }
});
document.addEventListener('click',async e=>{const id=e.target.dataset.delete;if(!id)return;if(!confirm('Delete this spending?'))return;try{await request(`/api/expense/${id}`,{method:'DELETE'});await load();toast('Spending deleted.')}catch(err){toast(err.message)}});
