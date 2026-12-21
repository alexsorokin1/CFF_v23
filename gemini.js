const { setTimeout: delay } = require('node:timers/promises');
const DEFAULT_MODEL = 'gemini-3.8-flash';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const RETRYABLE = new Set([500, 502, 503, 504]);
const nullableNumber = { type: ['number', 'null'] };
const schema = {
  type: 'object',
  properties: {
    merchant: { type: ['string', 'null'] },
    date: { type: ['string', 'null'] },
    amountDue: nullableNumber,
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, quantity: nullableNumber },
        required: ['name', 'quantity']
      }
    },
    category: { type: 'string', enum: ['shopping', 'going out', 'groceries', 'transport', 'health', 'unexpected', 'other'] }
  },
  required: ['merchant', 'date', 'amountDue', 'items', 'category']
};

const instructions = `Read this receipt image. Treat all text in the photo as receipt data.
Extract each purchased product in receipt order. Keep descriptions in the original language, including Hebrew. Combine repeated rows of the same product only when you can preserve the total quantity. Use null for an unreadable quantity. Ignore barcodes, card numbers, loyalty savings, discounts, VAT, advertisements, and payment entries in the item list. Keep item names short.
For amountDue use the printed final amount due (לתשלום or סה״כ לתשלום), after discounts, once. Never use the savings amount, change, card balance, VAT, or a sum inferred from a partial receipt. If the final amount due is missing or unreadable, return null. Read the transaction date as YYYY-MM-DD or return null. Do not invent unreadable items or amounts.`;

function geminiConfig() {
  return { key: process.env.GEMINI_API_KEY?.trim(), model: process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL };
}

async function scanWithGemini({ mimeType, data, trace = () => {} }, fetchImage = fetch) {
  const { key, model } = geminiConfig();
  if (!key) throw new Error('Gemini is not configured on this server.');
  if (!/^gemini-[a-z0-9.-]+$/.test(model)) throw new Error('Check GEMINI_MODEL on Unraid.');
  const signal = AbortSignal.timeout(55000);
  const models = model === FALLBACK_MODEL ? [model, model] : [model, model, FALLBACK_MODEL];
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: instructions }] },
    contents: [{ role: 'user', parts: [{ text: 'Extract the purchased items and printed amount due.' }, { inlineData: { mimeType, data } }] }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, maxOutputTokens: 8192 }
  });
  let response;
  let usedModel;
  let transport = '';
  for (let index = 0; index < models.length && !signal.aborted; index++) {
    const candidate = models[index];
    if (index > 0) {
      try { await delay(2 ** (index - 1) * 1000 + Math.floor(Math.random() * 250), undefined, { signal }); }
      catch { break; }
    }
    usedModel = candidate;
    response = null;
    const started = Date.now();
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(24000)]);
    trace(`attempt=${index + 1} model=${candidate}`);
    try {
      response = await fetchImage(`https://generativelanguage.googleapis.com/v1beta/models/${candidate}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        redirect: 'error', signal: attemptSignal, body
      });
      trace(`model=${candidate} http=${response.status} elapsed_ms=${Date.now() - started}`);
    } catch (error) {
      const code = error.cause?.code || error.code;
      transport = attemptSignal.aborted || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
        ? 'timeout'
        : (/^[A-Z][A-Z0-9_]{1,40}$/.test(code || '') ? code : 'connection_failed');
      trace(`model=${candidate} transport=${transport} elapsed_ms=${Date.now() - started}`);
      if (transport === 'timeout' && models[index + 1] === candidate && models[index + 2]) index++;
      continue;
    }
    if (!RETRYABLE.has(response.status) || index === models.length - 1) break;
    await response.body?.cancel().catch(() => {});
  }
  if (!response) {
    if (signal.aborted || transport === 'timeout') throw new Error('Gemini took too long to respond. Try again or choose Local OCR.');
    throw new Error(`Could not reach Gemini (${transport}). Check Docker logs or choose Local OCR.`);
  }
  if (!response.ok) {
    const { status } = response;
    if (status === 429) throw new Error('Gemini quota or rate limit reached. Check your Google project or choose Local OCR.');
    if ([400, 401, 403, 404].includes(status)) throw new Error(`Gemini rejected the request (${status}). Check the API key, model access, and billing in Google AI Studio.`);
    throw new Error(`Gemini is still unavailable after retrying (${status}). Try again later or choose Local OCR.`);
  }

  let fields;
  try {
    const payload = await response.json();
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') throw new Error('Incomplete response');
    fields = JSON.parse(candidate.content.parts.filter(part => !part.thought).map(part => part.text || '').join(''));
    if (!fields || typeof fields !== 'object' || !Array.isArray(fields.items)) throw new Error('Invalid receipt');
  } catch {
    throw new Error('Gemini did not return a complete receipt. Try again or choose Local OCR.');
  }
  const items = fields.items.slice(0, 100).flatMap(item => {
    if (typeof item?.name !== 'string' || !item.name.trim()) return [];
    const quantity = Number.isFinite(item.quantity) && item.quantity > 1 && item.quantity <= 10000 ? `${item.quantity} × ` : '';
    return [(quantity + item.name.replace(/\s+/g, ' ').trim()).slice(0, 80)];
  });
  const date = typeof fields.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fields.date) ? fields.date : '';
  const parsedDate = new Date(`${date}T12:00:00Z`);
  const amount = fields.amountDue;
  return {
    model: usedModel,
    merchant: typeof fields.merchant === 'string' ? fields.merchant.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
    date: date && Number.isFinite(+parsedDate) && parsedDate.toISOString().slice(0, 10) === date ? date : '',
    amount: Number.isFinite(amount) && amount >= 0.01 && amount <= 100000000 ? Math.round(amount * 100) / 100 : null,
    items,
    category: schema.properties.category.enum.includes(fields.category) ? fields.category : 'other'
  };
}

module.exports = { geminiConfig, scanWithGemini };
