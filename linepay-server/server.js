'use strict';

const http = require('http');

const PORT = Number(process.env.PORT || 8080);
const CHANNEL_ID = process.env.LINEPAY_CHANNEL_ID || '';
const CHANNEL_SECRET = process.env.LINEPAY_CHANNEL_SECRET || '';
const LINEPAY_ENV = (process.env.LINEPAY_ENV || 'PRODUCTION').toUpperCase();
const STOREFRONT_URL = process.env.STOREFRONT_URL || 'https://a0980778082-coder.github.io/savage-order/';
const STOREFRONT_ORIGIN = new URL(STOREFRONT_URL).origin;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const SPREADSHEET_ID = process.env.SPREADSHEET_ID || '1kzWWfa7ES04Ly4oyNdcwsTsOtSjPC01VF5ovHMSSwcE';
const ORDER_SHEET = process.env.ORDER_SHEET || '訂單主檔';
const DETAIL_SHEET = process.env.DETAIL_SHEET || '訂單明細';

const API_BASE = LINEPAY_ENV === 'SANDBOX'
  ? 'https://sandbox-api-pay.line.me'
  : 'https://api-pay.line.me';

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': STOREFRONT_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(data);
}

function redirect(res, url) {
  res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
  res.end();
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100000) throw new Error('Request too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function lineHeaders() {
  if (!CHANNEL_ID || !CHANNEL_SECRET) throw new Error('LINE Pay credentials are not configured');
  return {
    'Content-Type': 'application/json; charset=UTF-8',
    'X-LINE-ChannelId': CHANNEL_ID,
    'X-LINE-ChannelSecret': CHANNEL_SECRET
  };
}

// Quote unsafe integer tokens before JSON.parse can round them. Matching whole
// JSON strings first keeps numbers embedded in messages and URLs untouched.
// This also works on the Node 20 runtime used by Cloud Run.
function parseLinePayResponse(text) {
  const lossless = text.replace(
    /"(?:\\[\s\S]|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))
      ? JSON.stringify(token)
      : token
  );
  return JSON.parse(lossless);
}

function paymentTransactionId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new Error('LINE Pay transaction ID lost precision');
  }
  const id = String(value ?? '');
  if (!/^[1-9]\d{0,29}$/.test(id)) throw new Error('Invalid LINE Pay transaction ID');
  return id;
}

async function linePost(path, body) {
  const r = await fetch(API_BASE + path, {
    method: 'POST',
    headers: lineHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40000)
  });
  const text = await r.text();
  let data;
  try { data = parseLinePayResponse(text); }
  catch { data = { returnCode: String(r.status), returnMessage: text }; }
  return data;
}

async function lineGet(path) {
  const r = await fetch(API_BASE + path, {
    method: 'GET',
    headers: lineHeaders(),
    signal: AbortSignal.timeout(20000)
  });
  const text = await r.text();
  try { return parseLinePayResponse(text); }
  catch { return { returnCode:String(r.status), returnMessage:text }; }
}

function safeOrderNo(value) {
  const s = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(s)) throw new Error('Invalid orderNo');
  return s;
}

function safeAmount(value) {
  const n = Number(String(value ?? '').replace(/[^0-9.-]/g, ''));
  if (!Number.isInteger(n) || n <= 0 || n > 1000000) throw new Error('Invalid amount');
  return n;
}

function sheetRange(a1) {
  return "'" + ORDER_SHEET.replace(/'/g, "''") + "'!" + a1;
}

function colLetter(n) {
  let s = '';
  while (n > 0) {
    n--;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

// Retry only read-only Google requests. Never replay LINE Pay payment POSTs.
async function googleRead(url, options = {}, timeoutMs = 15000) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (attempt >= 2) throw error;
    }
    if (response && ![429, 500, 502, 503, 504].includes(response.status)) return response;
    if (response && attempt >= 2) return response;
    if (response && response.body) await response.body.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
  }
}

async function googleToken() {
  const r = await googleRead(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' } }, 10000
  );
  if (!r.ok) throw new Error('Google service account token unavailable');
  const data = await r.json();
  return data.access_token;
}

async function sheetsRequest(method, range, body) {
  const token = await googleToken();
  let url = 'https://sheets.googleapis.com/v4/spreadsheets/' +
    encodeURIComponent(SPREADSHEET_ID) + '/values/' + encodeURIComponent(range);
  if (method === 'PUT') url += '?valueInputOption=USER_ENTERED';
  const r = await (method === 'GET' ? googleRead : fetch)(url, {
    method,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!r.ok) {
    const msg = data && data.error && data.error.message ? data.error.message : text;
    throw new Error('Google Sheets API: ' + msg);
  }
  return data;
}

async function getSheetValues(range) {
  return (await sheetsRequest('GET', range)).values || [];
}

async function putSheetValues(range, values) {
  return sheetsRequest('PUT', range, { range, majorDimension:'ROWS', values });
}

async function ensurePaymentHeaders() {
  const rows = await getSheetValues(sheetRange('1:1'));
  const headers = rows[0] || [];
  const needed = ['LINE Pay交易編號','LINE Pay付款時間'];
  for (const name of needed) {
    if (headers.indexOf(name) === -1) {
      headers.push(name);
      const c = colLetter(headers.length);
      await putSheetValues(sheetRange(c + '1'), [[name]]);
    }
  }
  return headers;
}

async function findOrder(orderNo) {
  await ensurePaymentHeaders();
  const rows = await getSheetValues(sheetRange('A:AK'));
  if (!rows.length) throw new Error('訂單主檔沒有資料');
  const headers = rows[0].map(x => String(x || '').trim());
  const orderCol = headers.indexOf('訂單編號');
  if (orderCol < 0) throw new Error('訂單主檔缺少訂單編號欄位');

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][orderCol] || '') === String(orderNo)) {
      const obj = {};
      headers.forEach((h, idx) => { if (h) obj[h] = rows[i][idx] ?? ''; });
      return { rowNumber:i + 1, headers, values:rows[i], obj };
    }
  }
  throw new Error('找不到訂單 ' + orderNo);
}

async function findOrderByTransactionId(transactionId) {
  const rows = await getSheetValues(sheetRange('A:AK'));
  if (!rows.length) throw new Error('訂單主檔沒有資料');
  const headers = rows[0].map(x => String(x || '').trim());
  const txCol = headers.indexOf('LINE Pay交易編號');
  if (txCol < 0) throw new Error('訂單主檔缺少 LINE Pay交易編號欄位');

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][txCol] || '').trim() === String(transactionId).trim()) {
      const obj = {};
      headers.forEach((h, idx) => { if (h) obj[h] = rows[i][idx] ?? ''; });
      return { rowNumber:i + 1, headers, values:rows[i], obj };
    }
  }
  throw new Error('找不到 LINE Pay 交易 ' + transactionId);
}

async function findOrderItems(orderNo) {
  const rows = await getSheetValues("'" + DETAIL_SHEET.replace(/'/g, "''") + "'!A:H");
  if (!rows.length) return [];
  const headers = rows[0].map(x => String(x || '').trim());
  const orderCol = headers.indexOf('訂單編號');
  if (orderCol < 0) return [];
  return rows.slice(1).filter(row => String(row[orderCol] || '') === orderNo).map(row => {
    const value = name => row[headers.indexOf(name)] ?? '';
    return {
      category:String(value('分類')),
      name:String(value('品項')),
      price:Number(value('單價') || 0),
      qty:Number(value('數量') || 0),
      riceOption:String(value('飯量/客製')),
      subtotal:Number(value('小計') || 0)
    };
  });
}

async function handleReceipt(url, res) {
  const orderNo = safeOrderNo(url.searchParams.get('orderNo'));
  const transactionId = String(url.searchParams.get('transactionId') || '').trim();
  if (!/^\d{1,30}$/.test(transactionId)) return json(res, 400, { ok:false, error:'Invalid transactionId' });
  const order = await findOrder(orderNo);
  if (String(order.obj['LINE Pay交易編號'] || '').trim() !== transactionId || String(order.obj['付款狀態'] || '').trim() !== '已付款') {
    return json(res, 403, { ok:false, error:'Payment receipt unavailable' });
  }
  // The success screen needs only payment status, amount and delivery date.
  // Transaction identifiers are not customer authentication credentials.
  return json(res, 200, {
    ok:true,
    orderNo,
    total:safeAmount(order.obj['總金額']),
    paymentStatus:'已付款',
    order:{deliveryDate:String(order.obj['送餐日期'] || '')}
  });
}

async function updateOrderFields(order, fields) {
  for (const [name, value] of Object.entries(fields)) {
    const idx = order.headers.indexOf(name);
    if (idx < 0) throw new Error('訂單主檔缺少欄位：' + name);
    const cell = colLetter(idx + 1) + order.rowNumber;
    const storedValue = name === 'LINE Pay交易編號' ? ("'" + String(value)) : value;
    await putSheetValues(sheetRange(cell), [[storedValue]]);
  }
}

// Process-local serialization only. A shared atomic claim remains necessary
// for deployments with multiple instances.
const requestingOrders = new Set();
async function withPaymentRequestLock(orderNo, res, action) {
  if (requestingOrders.has(orderNo)) return json(res, 409, {ok:false,error:'付款處理中，請勿重複付款'});
  requestingOrders.add(orderNo);
  try { return await action(); } finally { requestingOrders.delete(orderNo); }
}
async function handleRequestPayment(req, res) {
  if (!PUBLIC_BASE_URL) return json(res, 503, { ok:false, error:'PUBLIC_BASE_URL is not configured' });

  const b = await readJson(req);
  const orderNo = safeOrderNo(b.orderNo);
  return withPaymentRequestLock(orderNo, res, async () => {
  const order = await findOrder(orderNo);

  const paymentMethod = String(order.obj['付款方式'] || '').trim();
  if (paymentMethod !== 'LINE Pay' && paymentMethod !== '線上付款') {
    return json(res, 409, { ok:false, error:'此訂單不是 LINE Pay 付款' });
  }

  if (String(order.obj['付款狀態'] || '').trim() === '已付款') {
    return json(res, 409, { ok:false, error:'此訂單已完成付款' });
  }

  // Never overwrite an earlier transaction before reconciliation.
  if (String(order.obj['LINE Pay交易編號'] || '').trim()) {
    return json(res, 409, {ok:false,error:'已有付款紀錄，請先聯絡店家確認交易狀態'});
  }
  const amount = safeAmount(order.obj['總金額']);
  const confirmUrl = PUBLIC_BASE_URL + '/linepay/confirm/' + encodeURIComponent(orderNo);
  const cancelUrl = PUBLIC_BASE_URL + '/linepay/cancel?orderNo=' + encodeURIComponent(orderNo);

  const result = await linePost('/v2/payments/request', {
    productName: '小野人餐盒 ' + orderNo,
    amount,
    currency: 'TWD',
    orderId: orderNo,
    confirmUrl,
    cancelUrl,
    capture: true,
    confirmUrlType: 'CLIENT'
  });

  if (result.returnCode !== '0000') {
    await updateOrderFields(order, { '付款狀態':'未付款' });
    return json(res, 502, {
      ok:false,
      returnCode:result.returnCode,
      returnMessage:result.returnMessage
    });
  }

  const transactionId = paymentTransactionId(result.info && result.info.transactionId);
  const paymentUrl = result.info && result.info.paymentUrl && result.info.paymentUrl.web;
  if (!transactionId || !paymentUrl) {
    await updateOrderFields(order, { '付款狀態':'未付款' });
    return json(res, 502, { ok:false, error:'LINE Pay 未回傳付款網址' });
  }

  await updateOrderFields(order, {
    '付款方式':'LINE Pay',
    '付款狀態':'未付款',
    'LINE Pay交易編號':transactionId
  });

  return json(res, 200, { ok:true, orderNo, transactionId, paymentUrl });
  });
}

function paymentPending(res, orderNo) {
  // orderNo is validated before inclusion in HTML. An unknown charge outcome
  // must never invite a second payment or be presented as a definite failure.
  const safeNo = safeOrderNo(orderNo);
  res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store' });
  res.end('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>付款結果待確認</title><body style="font-family:system-ui;max-width:32rem;margin:12vh auto;padding:24px;line-height:1.8"><h1>付款結果待確認</h1><p>訂單：' + safeNo + '</p><p>目前暫時無法確認付款結果，請勿重複付款。</p><p>請查看 LINE Pay 交易紀錄，並提供訂單編號給店家協助確認。</p></body></html>');
}

async function handleConfirm(url, res) {
  const transactionId = String(url.searchParams.get('transactionId') || '').trim();
  if (!/^\d{1,30}$/.test(transactionId)) {
    return redirect(res, STOREFRONT_URL + '?linepay=error');
  }

  const suppliedOrderNo = String(url.searchParams.get('orderId') || url.searchParams.get('orderNo') || '').trim();
  let order;
  if (suppliedOrderNo) {
    order = await findOrder(safeOrderNo(suppliedOrderNo));
  } else {
    order = await findOrderByTransactionId(transactionId);
  }
  const orderNo = safeOrderNo(order.obj['訂單編號']);
  const storedTx = String(order.obj['LINE Pay交易編號'] || '').trim();
  if (!storedTx || storedTx !== transactionId) {
    return redirect(res, STOREFRONT_URL + '?linepay=error&orderNo=' + encodeURIComponent(orderNo));
  }
  if (String(order.obj['付款狀態'] || '').trim() === '已付款') {
    return redirect(res, STOREFRONT_URL + '?linepay=success&orderNo=' + encodeURIComponent(orderNo) + '&tx=' + encodeURIComponent(transactionId));
  }

  const amount = safeAmount(order.obj['總金額']);
  let result;
  try {
    result = await linePost('/v2/payments/' + encodeURIComponent(transactionId) + '/confirm', {
      amount,
      currency: 'TWD'
    });
  } catch (error) {
    console.error('LINE Pay confirm outcome unknown:', orderNo, error.message);
    result = { returnCode:'UNKNOWN', returnMessage:'Confirmation response unavailable' };
  }

  if (result.returnCode === '0000') {
    const paidAt = new Date().toLocaleString('zh-TW', { timeZone:'Asia/Taipei', hour12:false });
    await updateOrderFields(order, {
      '付款狀態':'已付款',
      'LINE Pay交易編號':transactionId,
      'LINE Pay付款時間':paidAt
    });
    return redirect(res, STOREFRONT_URL + '?linepay=success&orderNo=' + encodeURIComponent(orderNo) + '&tx=' + encodeURIComponent(transactionId));
  }

  console.error('LINE Pay confirm failed:', result.returnCode, result.returnMessage);

  // A confirm response can be lost after LINE Pay has already completed the
  // charge. Reconcile against LINE Pay before declaring the order unpaid.
  try {
    const lookup = await lineGet('/v2/payments?transactionId=' + encodeURIComponent(transactionId));
    const payments = lookup && lookup.info;
    const matched = Array.isArray(payments) && payments.find(payment =>
      String(payment.transactionId || '') === transactionId &&
      String(payment.orderId || '') === orderNo &&
      payment.transactionType === 'PAYMENT' && payment.currency === 'TWD' &&
      Array.isArray(payment.payInfo) &&
      Number(payment.payInfo && payment.payInfo.reduce((sum, item) => sum + Number(item.amount || 0), 0)) === amount
    );
    if (lookup.returnCode === '0000' && matched) {
      const paidAt = new Date().toLocaleString('zh-TW', { timeZone:'Asia/Taipei', hour12:false });
      await updateOrderFields(order, {
        '付款狀態':'已付款',
        'LINE Pay交易編號':transactionId,
        'LINE Pay付款時間':paidAt
      });
      return redirect(res, STOREFRONT_URL + '?linepay=success&orderNo=' + encodeURIComponent(orderNo) + '&tx=' + encodeURIComponent(transactionId));
    }
  } catch (lookupError) {
    console.error('LINE Pay reconciliation failed:', lookupError.message);
  }

  // A missing detail response is not proof that no charge occurred.
  // Preserve the stored status until a verified result is available.
  return paymentPending(res, orderNo);
}

async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'OPTIONS') return json(res, 204, {});
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return json(res, 200, {
        ok:true,
        service:'savage-linepay',
        version:'2026-10-03-confirm-reconcile-2',
        env:LINEPAY_ENV,
        sheetsConfigured:!!SPREADSHEET_ID
      });
    }
    if (req.method === 'POST' && url.pathname === '/linepay/request') {
      return await handleRequestPayment(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/linepay/order') {
      return await handleReceipt(url, res);
    }
    if (req.method === 'GET' && (url.pathname === '/linepay/confirm' || url.pathname.startsWith('/linepay/confirm/'))) {
      if (!url.searchParams.get('orderId') && !url.searchParams.get('orderNo')) {
        const pathOrderNo = decodeURIComponent(url.pathname.slice('/linepay/confirm/'.length));
        if (pathOrderNo) url.searchParams.set('orderNo', pathOrderNo);
      }
      return await handleConfirm(url, res);
    }
    if (req.method === 'GET' && url.pathname === '/linepay/cancel') {
      const orderNo = safeOrderNo(url.searchParams.get('orderNo'));
      // Do not mutate payment state from an untrusted cancellation redirect.
      // Verified payment reconciliation remains authoritative.
      return redirect(res, STOREFRONT_URL + '?linepay=cancel&orderNo=' + encodeURIComponent(orderNo));
    }

    return json(res, 404, { ok:false, error:'Not found' });
  } catch (err) {
    console.error(err);
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname.startsWith('/linepay/confirm')) {
        const pathOrderNo = decodeURIComponent(url.pathname.slice('/linepay/confirm/'.length));
        const orderNo = url.searchParams.get('orderId') || url.searchParams.get('orderNo') || pathOrderNo;
        if (orderNo) return paymentPending(res, orderNo);
        return redirect(res, STOREFRONT_URL + '?linepay=error&code=SERVER');
      }
    } catch (_) {}
    return json(res, 500, { ok:false, error:err.message || 'Internal error' });
  }
}

http.createServer(handler).listen(PORT, '0.0.0.0', () => {
  console.log('savage-linepay listening on', PORT);
});
