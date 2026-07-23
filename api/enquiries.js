import crypto from 'node:crypto';

const CSV_HEADERS = ['Created At', 'Lead Type', 'Name', 'Phone', 'Course', 'Message', 'Status'];
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 100;
const CSV_PAGE_SIZE = 1000;
const DEFAULT_CSV_EXPORT_MAX_ROWS = 100000;
const VALID_TYPES = new Set(['Inquiry', 'Demo Booking', 'Contact', 'Site Access']);
const VALID_STATUSES = new Set(['new', 'contacted', 'converted', 'closed']);

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function env(name, fallback = '') {
  return String(process.env[name] || fallback).trim();
}

function requiredEnv(name) {
  const value = env(name);
  if (!value || /^(replace-with|your[-_])/i.test(value)) {
    throw new ApiError(500, name + ' is not configured. Add it in the Vercel project environment variables.');
  }
  return value;
}

function splitCsv(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function cleanText(value, limit) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function supabaseUrl() {
  const url = requiredEnv('SUPABASE_URL').replace(/\/+$/, '');
  if (!url || !/^https:\/\/[a-z0-9.-]+\.supabase\.co$/i.test(url)) {
    throw new ApiError(500, 'SUPABASE_URL is not configured correctly.');
  }
  return url;
}

function supabaseServiceKey() {
  return requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
}

function allowedAdminMobiles() {
  const configuredValue = env('ADMIN_MOBILE_NUMBERS') || env('ADMIN_MOBILES');
  if (!configuredValue) {
    throw new ApiError(500, 'ADMIN_MOBILE_NUMBERS is not configured. Add it in the Vercel project environment variables.');
  }
  const configured = splitCsv(configuredValue);
  const mobiles = configured.map(normalizePhone).filter((mobile) => /^[6-9]\d{9}$/.test(mobile));
  if (!mobiles.length) {
    throw new ApiError(500, 'ADMIN_MOBILE_NUMBERS must contain at least one valid 10 digit mobile number.');
  }
  return mobiles;
}

function adminPin() {
  const pin = requiredEnv('ADMIN_PIN');
  if (pin.length < 4) {
    throw new ApiError(500, 'ADMIN_PIN must be at least 4 characters long.');
  }
  return pin;
}

function sessionSecret() {
  const secret = requiredEnv('ADMIN_SESSION_SECRET');
  if (secret.length < 32) {
    throw new ApiError(500, 'ADMIN_SESSION_SECRET must be at least 32 characters long.');
  }
  return secret;
}

function csvExportMaxRows() {
  const configured = Number(env('CSV_EXPORT_MAX_ROWS', String(DEFAULT_CSV_EXPORT_MAX_ROWS)));
  if (!Number.isFinite(configured) || configured < 1) return DEFAULT_CSV_EXPORT_MAX_ROWS;
  return Math.min(Math.floor(configured), 1000000);
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  const configured = splitCsv(env('ALLOWED_ORIGINS'));
  const vercelOrigin = env('VERCEL_URL') ? 'https://' + env('VERCEL_URL') : '';
  const allowed = new Set(configured.concat(vercelOrigin).filter(Boolean));

  if (origin && (allowed.size === 0 || allowed.has(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, payload) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function sendCsv(res, filename, csv) {
  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.setHeader('Cache-Control', 'no-store');
  res.end('\uFEFF' + csv);
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return req.body.trim() ? JSON.parse(req.body) : {};

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function normalizeLead(payload) {
  const input = payload && typeof payload.lead === 'object' ? payload.lead : payload || {};
  const name = cleanText(input.name || input.studentName, 70);
  const phone = normalizePhone(input.phone || input.mobile);
  const course = cleanText(input.course || '', 120);
  const message = cleanText(input.message || input.note || '', 500);
  const source = cleanText(input.source || 'website', 40);
  const pageUrl = cleanText(input.pageUrl || input.page || '', 300);
  const userAgent = cleanText(input.userAgent || '', 300);
  let leadType = cleanText(input.leadType || input.type || 'Inquiry', 40);

  if (leadType === 'Demo Class') leadType = 'Demo Booking';
  if (!VALID_TYPES.has(leadType)) leadType = 'Inquiry';

  if (name.length < 2) {
    throw new ApiError(422, 'Please enter a valid name.');
  }
  if (!/^[6-9]\d{9}$/.test(phone)) {
    throw new ApiError(422, 'Please enter a valid 10 digit mobile number.');
  }
  if ((leadType === 'Inquiry' || leadType === 'Demo Booking') && !course) {
    throw new ApiError(422, 'Please select a course.');
  }
  if (leadType === 'Contact' && !course && !message) {
    throw new ApiError(422, 'Please enter a message or course interest.');
  }

  return {
    lead_type: leadType,
    name,
    phone,
    course,
    message,
    source,
    page_url: pageUrl,
    user_agent: userAgent,
    status: 'new'
  };
}

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function sign(value) {
  return crypto.createHmac('sha256', sessionSecret()).update(value).digest('base64url');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createAdminToken(mobile) {
  const payload = {
    sub: 'admin',
    mobile,
    exp: Date.now() + SESSION_TTL_MS
  };
  const body = base64UrlJson(payload);
  return body + '.' + sign(body);
}

function verifyAdminToken(req) {
  const header = String(req.headers.authorization || '');
  const token = header.replace(/^Bearer\s+/i, '').trim();
  const parts = token.split('.');

  if (parts.length !== 2 || !safeEqual(parts[1], sign(parts[0]))) {
    throw new ApiError(401, 'Admin session expired. Please login again.');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (error) {
    throw new ApiError(401, 'Admin session expired. Please login again.');
  }

  if (!payload || payload.sub !== 'admin' || Number(payload.exp || 0) < Date.now()) {
    throw new ApiError(401, 'Admin session expired. Please login again.');
  }

  return payload;
}

function supabaseHeaders(extra = {}) {
  const key = supabaseServiceKey();
  return {
    apikey: key,
    Authorization: 'Bearer ' + key,
    ...extra
  };
}

async function supabaseRequest(path, options = {}) {
  const response = await fetch(supabaseUrl() + '/rest/v1/' + path, {
    ...options,
    headers: supabaseHeaders(options.headers || {})
  });
  const text = await response.text();
  let data = null;

  if (text) {
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new ApiError(502, 'Supabase returned a non-JSON response.');
    }
  }

  if (!response.ok) {
    const message = data && (data.message || data.error || data.details);
    throw new ApiError(response.status >= 500 ? 502 : response.status, message || 'Supabase request failed.');
  }

  return {
    data,
    count: parseContentRange(response.headers.get('content-range'))
  };
}

function parseContentRange(value) {
  const match = String(value || '').match(/\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

function encodeFilterValue(value) {
  return encodeURIComponent(String(value || '').replace(/[%*]/g, ''));
}

function buildListQuery(query = {}) {
  const params = new URLSearchParams();
  const pageSize = Math.min(Math.max(Number(query.pageSize || 10), 1), MAX_PAGE_SIZE);
  const page = Math.max(Number(query.page || 1), 1);
  const offset = (page - 1) * pageSize;
  const search = cleanText(query.search || '', 80);
  const type = cleanText(query.type || '', 40);
  const status = cleanText(query.status || '', 40);

  params.set('select', 'id,created_at,updated_at,lead_type,name,phone,course,message,source,page_url,status');
  params.set('deleted_at', 'is.null');
  params.set('order', 'created_at.desc');
  params.set('limit', String(pageSize));
  params.set('offset', String(offset));

  if (VALID_TYPES.has(type)) {
    params.set('lead_type', 'eq.' + type);
  }
  if (VALID_STATUSES.has(status)) {
    params.set('status', 'eq.' + status);
  }
  if (search) {
    const term = encodeFilterValue(search);
    params.set('or', '(name.ilike.*' + term + '*,phone.ilike.*' + term + '*,course.ilike.*' + term + '*,message.ilike.*' + term + '*)');
  }

  return {
    params,
    page,
    pageSize
  };
}

function normalizeRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: row.id || '',
    timestamp: row.created_at || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    type: row.lead_type || 'Inquiry',
    leadType: row.lead_type || 'Inquiry',
    name: row.name || '',
    phone: row.phone || '',
    mobile: row.phone || '',
    course: row.course || '',
    message: row.message || '',
    source: row.source || '',
    pageUrl: row.page_url || '',
    status: row.status || 'new'
  }));
}

function rowToCsv(row) {
  return row.map((cell) => {
    const value = String(cell ?? '');
    // Prevent a spreadsheet from interpreting a submitted value as a formula.
    const safeValue = /^[=+\-@]/.test(value) ? "'" + value : value;
    return '"' + safeValue.replace(/"/g, '""') + '"';
  }).join(',');
}

function leadsToCsv(leads) {
  const rows = (Array.isArray(leads) ? leads : []).map((lead) => [
    lead.createdAt || lead.timestamp || '',
    lead.leadType || lead.type || '',
    lead.name || '',
    lead.mobile || lead.phone || '',
    lead.course || '',
    lead.message || '',
    lead.status || ''
  ]);
  return [CSV_HEADERS].concat(rows).map(rowToCsv).join('\r\n');
}

async function handleLogin(res, body) {
  const mobile = normalizePhone(body.mobile || body.phone);
  const pin = String(body.pin || '').trim();

  if (!allowedAdminMobiles().includes(mobile) || pin !== adminPin()) {
    throw new ApiError(401, 'Invalid mobile number or PIN.');
  }

  sendJson(res, 200, {
    ok: true,
    token: createAdminToken(mobile),
    expiresIn: Math.floor(SESSION_TTL_MS / 1000)
  });
}

async function handleCreate(req, res, body) {
  const lead = normalizeLead({
    ...body,
    source: body.source || 'website',
    pageUrl: body.pageUrl || body.page || req.headers.referer || '',
    userAgent: body.userAgent || req.headers['user-agent'] || ''
  });

  const { data } = await supabaseRequest('leads', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify(lead)
  });

  sendJson(res, 200, { ok: true, lead: normalizeRows(data)[0] });
}

async function handleList(req, res) {
  verifyAdminToken(req);
  const { params, page, pageSize } = buildListQuery(req.query || {});
  const { data, count } = await supabaseRequest('leads?' + params.toString(), {
    method: 'GET',
    headers: {
      Prefer: 'count=exact'
    }
  });

  sendJson(res, 200, {
    ok: true,
    leads: normalizeRows(data),
    page,
    pageSize,
    total: count || 0,
    totalPages: count ? Math.max(Math.ceil(count / pageSize), 1) : 1
  });
}

async function fetchAllLeadsForCsv() {
  const maxRows = csvExportMaxRows();
  const rows = [];
  let offset = 0;

  while (true) {
    const requestLimit = Math.min(CSV_PAGE_SIZE, maxRows - rows.length);
    const params = new URLSearchParams();
    params.set('select', 'id,created_at,updated_at,lead_type,name,phone,course,message,source,page_url,status');
    params.set('deleted_at', 'is.null');
    params.set('order', 'created_at.desc');
    params.set('limit', String(requestLimit));
    params.set('offset', String(offset));

    const { data } = await supabaseRequest('leads?' + params.toString(), { method: 'GET' });
    const page = Array.isArray(data) ? data : [];
    rows.push(...page);
    offset += page.length;

    if (page.length < requestLimit) return rows;
    if (rows.length >= maxRows) {
      const check = new URLSearchParams(params);
      check.set('limit', '1');
      check.set('offset', String(offset));
      const { data: remaining } = await supabaseRequest('leads?' + check.toString(), { method: 'GET' });
      if (Array.isArray(remaining) && remaining.length) {
        throw new ApiError(413, 'CSV export has more than ' + maxRows.toLocaleString('en-IN') + ' records. Increase CSV_EXPORT_MAX_ROWS and try again.');
      }
      return rows;
    }
  }
}

async function handleCsv(req, res) {
  verifyAdminToken(req);
  const rows = await fetchAllLeadsForCsv();
  sendCsv(res, 'gaurav-institute-records.csv', leadsToCsv(normalizeRows(rows)));
}

async function handleDelete(req, res, body) {
  verifyAdminToken(req);
  const id = cleanText(body.id || req.query?.id || '', 80);
  if (!id) throw new ApiError(400, 'Lead id is required.');

  await supabaseRequest('leads?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify({
      deleted_at: new Date().toISOString(),
      status: 'closed'
    })
  });

  sendJson(res, 200, { ok: true });
}

async function handleUpdate(req, res, body) {
  verifyAdminToken(req);
  const id = cleanText(body.id || '', 80);
  const status = cleanText(body.status || '', 40);
  if (!id) throw new ApiError(400, 'Lead id is required.');
  if (!VALID_STATUSES.has(status)) throw new ApiError(422, 'Invalid lead status.');

  const { data } = await supabaseRequest('leads?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify({ status })
  });

  sendJson(res, 200, { ok: true, lead: normalizeRows(data)[0] });
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    if (req.method === 'GET') {
      if (String(req.query?.format || '').toLowerCase() === 'csv') {
        await handleCsv(req, res);
      } else {
        await handleList(req, res);
      }
      return;
    }

    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
      const body = await readBody(req);
      const action = cleanText(body.action || (req.method === 'DELETE' ? 'delete' : 'create'), 20).toLowerCase();

      if (action === 'login') {
        await handleLogin(res, body);
        return;
      }
      if (action === 'create' || action === 'save' || action === 'submit') {
        await handleCreate(req, res, body);
        return;
      }
      if (action === 'delete') {
        await handleDelete(req, res, body);
        return;
      }
      if (action === 'update') {
        await handleUpdate(req, res, body);
        return;
      }

      throw new ApiError(400, 'Unsupported API action.');
    }

    res.setHeader('Allow', 'GET, POST, PATCH, DELETE, OPTIONS');
    throw new ApiError(405, 'Method not allowed.');
  } catch (error) {
    sendJson(res, Number(error.status || 500), {
      ok: false,
      error: error.message || 'Request failed.'
    });
  }
}
