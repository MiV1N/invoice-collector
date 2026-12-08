// Cloudflare Worker 版本：API + 静态页面 + R2 对象存储
// R2 key 布局：archive/<recordId>/<文件名>，archive/<recordId>/info.txt

import { zipSync } from 'fflate';

const PREFIX = 'archive/';
const INFO_FILE = 'info.txt';
const ALLOWED_EXTENSIONS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'bmp']);
const FILE_TYPES = ['发票', '付款截图', '消费小票或明细'];
const TYPE_FIELDS = {
  invoice: '发票',
  payment: '付款截图',
  receipt: '消费小票或明细',
};

// Workers 免费版 128MB 内存，FormData 会整体驻留内存；按需调大
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

const MIME_TYPES = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  txt: 'text/plain; charset=utf-8',
};

// 访问密码提示会显示在浏览器 Basic Auth 弹窗的 realm 上
const ACCESS_PASSWORD_HINT = '密码为:公司英文名u....t';
const DEFAULT_ACCESS_PASSWORD = 'unisinsight';
const ACCESS_COOKIE = 'ic_access';
const ACCESS_TTL_SECONDS = 7 * 24 * 60 * 60;
const ADMIN_COOKIE = 'ic_admin';
const ADMIN_TTL_SECONDS = 8 * 60 * 60;

function accessPassword(env) {
  return env.ACCESS_PASSWORD || DEFAULT_ACCESS_PASSWORD;
}

function adminPassword(env) {
  // 未单独配置 ADMIN_PASSWORD 时，复用访问密码；建议部署后单独设置
  return env.ADMIN_PASSWORD || accessPassword(env);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeSegment(value) {
  return String(value ?? '')
    .replace(/[\\/]/g, '_')
    .replace(/\.\./g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 200);
}

function getExtension(filename) {
  const dot = String(filename).lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

function contentType(filename) {
  return MIME_TYPES[getExtension(filename)] || 'application/octet-stream';
}

function keyFor(recordId, filename) {
  return `${PREFIX}${recordId}/${filename}`;
}

function parseDirName(recordId) {
  const first = recordId.indexOf('-');
  const second = first >= 0 ? recordId.indexOf('-', first + 1) : -1;
  if (first <= 0 || second <= first + 1 || second >= recordId.length - 1) return null;
  return {
    date: recordId.slice(0, first),
    amount: recordId.slice(first + 1, second),
    company: recordId.slice(second + 1),
  };
}

function parseInfo(text) {
  const info = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    const colon = line.indexOf(':');
    if (colon >= 0) {
      info[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  return info;
}

function infoFromMetadata(metadata) {
  if (!metadata) return null;
  return {
    name: metadata.name || '',
    company: metadata.company || '',
    amount: metadata.amount || '',
    remark: metadata.remark || '',
    used: metadata.used === '1' || metadata.used === 'true',
    usageRemark: metadata.usageRemark || '',
  };
}

function usageFromInfoObject(infoObject) {
  const metadata = infoObject?.customMetadata || {};
  return {
    used: metadata.used === '1' || metadata.used === 'true',
    usageRemark: metadata.usageRemark || '',
  };
}

async function listObjects(env, prefix) {
  const objects = [];
  let cursor;
  do {
    const page = await env.BUCKET.list({
      prefix,
      limit: 1000,
      cursor,
      include: ['customMetadata'],
    });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

async function recordExists(env, recordId) {
  const page = await env.BUCKET.list({ prefix: keyFor(recordId, ''), limit: 1 });
  return page.objects.length > 0;
}

function groupFiles(recordId, filenames, company, amount) {
  const files = { 发票: [], 付款截图: [], 消费小票或明细: [] };
  const pattern = new RegExp(`^${escapeRegExp(company)}-${escapeRegExp(amount)}-(.+?)(?:-\\d+)?\\.[^.]+$`, 'i');

  for (const filename of filenames) {
    if (filename === INFO_FILE) continue;
    const match = filename.match(pattern);
    if (match && files[match[1]] !== undefined) {
      files[match[1]].push(filename);
    }
  }

  for (const type of FILE_TYPES) {
    files[type].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }
  return files;
}

async function getAllRecords(env) {
  const objects = await listObjects(env, PREFIX);
  const byRecord = new Map();

  for (const obj of objects) {
    const relative = obj.key.slice(PREFIX.length);
    const slash = relative.indexOf('/');
    if (slash <= 0) continue;
    const recordId = relative.slice(0, slash);
    const filename = relative.slice(slash + 1);
    if (!byRecord.has(recordId)) byRecord.set(recordId, []);
    byRecord.get(recordId).push(filename);
  }

  const records = [];
  for (const [recordId, filenames] of byRecord) {
    const dirInfo = parseDirName(recordId);
    if (!dirInfo) continue;

    const infoObject = objects.find((obj) => obj.key === keyFor(recordId, INFO_FILE));
    let info = infoFromMetadata(infoObject?.customMetadata);
    if (!info && infoObject) {
      // 兼容从本地 archive 迁移过来的旧数据（没有 customMetadata）
      const body = await env.BUCKET.get(infoObject.key);
      if (body) info = parseInfo(await body.text());
    }
    info = info || {};

    const files = groupFiles(recordId, filenames, dirInfo.company, dirInfo.amount);
    records.push({
      id: recordId,
      date: dirInfo.date,
      amount: dirInfo.amount,
      company: dirInfo.company,
      name: info.name || '',
      remark: info.remark || '',
      used: !!info.used,
      usageRemark: info.usageRemark || '',
      files,
      isComplete:
        files['发票'].length > 0 &&
        files['付款截图'].length > 0 &&
        files['消费小票或明细'].length > 0,
    });
  }

  records.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return records;
}

function basicCredential(user, password) {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers },
  });
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64UrlEncode(text) {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return atob(padded);
}

async function signToken(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return toHex(signature);
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return null;
}

async function createToken(secret, type, ttlSeconds) {
  const payload = base64UrlEncode(
    JSON.stringify({ type, exp: Date.now() + ttlSeconds * 1000 }),
  );
  const signature = await signToken(secret, payload);
  return `${payload}.${signature}`;
}

function cookieHeader(request, name, token, ttlSeconds) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlSeconds}${secure}`;
}

async function verifyToken(request, cookieName, secret, type) {
  const token = readCookie(request, cookieName);
  if (!token) return false;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return false;

  try {
    const data = JSON.parse(base64UrlDecode(payload));
    if (data.type !== type || !data.exp || data.exp < Date.now()) return false;
    const expected = await signToken(secret, payload);
    return signature === expected;
  } catch {
    return false;
  }
}

async function isAuthorized(request, env) {
  if (request.headers.get('Authorization') === basicCredential('invoice', accessPassword(env))) {
    return true;
  }
  return await verifyToken(request, ACCESS_COOKIE, accessPassword(env), 'access');
}

async function isAdmin(request, env) {
  return await verifyToken(request, ADMIN_COOKIE, adminPassword(env), 'admin');
}

function handleLoginPage(error = '', status = 200) {
  const errorHtml = error ? `<p class="error">${error}</p>` : '';
  return html(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>访问验证 - 发票收集系统</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#667eea,#764ba2);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:16px;}
.card{background:#fff;border-radius:16px;padding:32px;max-width:380px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,.3);}
h1{font-size:20px;margin:0 0 8px;color:#333;text-align:center;}
.hint{font-size:13px;color:#888;text-align:center;margin-bottom:24px;}
label{display:block;font-size:14px;color:#555;margin-bottom:8px;}
input{width:100%;box-sizing:border-box;padding:12px 14px;font-size:16px;border:2px solid #e0e0e0;border-radius:8px;}
input:focus{outline:none;border-color:#667eea;}
button{width:100%;margin-top:16px;padding:12px;border:none;border-radius:8px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;font-size:16px;font-weight:600;cursor:pointer;}
.error{margin-top:12px;padding:10px;border-radius:6px;background:#f8d7da;color:#721c24;font-size:13px;text-align:center;}
</style>
</head>
<body>
<div class="card">
<h1>🧾 发票收集系统</h1>
<div class="hint">${ACCESS_PASSWORD_HINT}</div>
<form method="post" action="/login">
<label for="password">访问密码</label>
<input type="password" id="password" name="password" autocomplete="current-password" required autofocus>
<button type="submit">进入</button>
</form>
${errorHtml}
</div>
</body>
</html>`, status);
}

async function handleLogin(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return handleLoginPage('请求格式错误', 400);
  }
  if (String(form.get('password') ?? '') !== accessPassword(env)) {
    return handleLoginPage('访问密码错误', 403);
  }
  const token = await createToken(accessPassword(env), 'access', ACCESS_TTL_SECONDS);
  return new Response(null, {
    status: 303,
    headers: {
      Location: '/',
      'Set-Cookie': cookieHeader(request, ACCESS_COOKIE, token, ACCESS_TTL_SECONDS),
    },
  });
}

async function handleAdminUnlock(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ success: false, message: '请求格式错误' }, 400);
  }

  const password = String(form.get('password') ?? '');
  if (password !== adminPassword(env)) {
    return json({ success: false, message: '管理密码错误' }, 403);
  }

  const token = await createToken(adminPassword(env), 'admin', ADMIN_TTL_SECONDS);
  const cookie = cookieHeader(request, ADMIN_COOKIE, token, ADMIN_TTL_SECONDS);

  return json({ success: true, message: '管理权限已解锁' }, 200, { 'Set-Cookie': cookie });
}

async function handleDeleteRecord(request, env) {
  const form = await request.formData();
  const recordId = safeSegment(String(form.get('record_id') ?? '').trim());
  if (!recordId) {
    return json({ success: false, message: '参数不完整' }, 400);
  }

  const objects = await listObjects(env, keyFor(recordId, ''));
  if (objects.length === 0) {
    return json({ success: false, message: '记录不存在' }, 404);
  }

  const keys = objects.map((object) => object.key);
  for (let index = 0; index < keys.length; index += 1000) {
    await env.BUCKET.delete(keys.slice(index, index + 1000));
  }
  return json({ success: true, message: '记录已删除' });
}

async function handleUpload(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch (error) {
    return json({ success: false, message: `表单解析失败：${error.message}` }, 400);
  }

  const text = (name) => String(form.get(name) ?? '').trim();
  const name = text('name');
  let company = safeSegment(text('company'));
  let amount = safeSegment(text('amount'));
  const remark = text('remark');
  let recordId = safeSegment(text('record_id'));

  if (!name || !company || !amount) {
    return json({ success: false, message: '姓名、开票方名称和金额不能为空' }, 400);
  }

  const fileEntries = [];
  for (const [field, typeName] of Object.entries(TYPE_FIELDS)) {
    for (const value of form.getAll(field)) {
      if (value && typeof value !== 'string' && typeof value.arrayBuffer === 'function') {
        fileEntries.push({ file: value, typeName });
      }
    }
  }

  if (fileEntries.length === 0 && !recordId) {
    return json({ success: false, message: '至少需要上传一种类型的文件' }, 400);
  }

  let totalBytes = 0;
  for (const { file, typeName } of fileEntries) {
    const ext = getExtension(file.name);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return json({ success: false, message: `${typeName}格式不支持` }, 400);
    }
    if (file.size > MAX_FILE_BYTES) {
      return json(
        { success: false, message: `${file.name} 超过单文件 ${MAX_FILE_BYTES / 1024 / 1024}MB 限制` },
        400,
      );
    }
    totalBytes += file.size;
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    return json(
      { success: false, message: `本次上传超过 ${MAX_TOTAL_BYTES / 1024 / 1024}MB 总大小限制` },
      400,
    );
  }

  if (recordId) {
    const parsed = parseDirName(recordId);
    if (!parsed) {
      return json({ success: false, message: '记录编号不合法' }, 400);
    }
    // 文件名和目录分组都依赖 recordId 中的开票方/金额，编辑时不允许改这两项
    if (parsed.company !== company || parsed.amount !== amount) {
      return json(
        { success: false, message: '编辑记录时开票方名称和金额不能修改，如需修改请新建记录' },
        400,
      );
    }
    if (!(await recordExists(env, recordId))) {
      return json({ success: false, message: '记录不存在' }, 404);
    }
  } else {
    // 固定使用北京时间（UTC+8），避免 UTC 日期与本地日期差一天
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
    recordId = `${today}-${amount}-${company}`;
  }

  const existing = await listObjects(env, keyFor(recordId, ''));
  const existingNames = existing.map((obj) => obj.key.slice(keyFor(recordId, '').length));

  for (const { file, typeName } of fileEntries) {
    const ext = getExtension(file.name);
    const seqPattern = new RegExp(
      `^${escapeRegExp(company)}-${escapeRegExp(amount)}-${escapeRegExp(typeName)}(?:-(\\d+))?\\.${escapeRegExp(ext)}$`,
      'i',
    );
    let maxSeq = 0;
    for (const filename of existingNames) {
      const match = filename.match(seqPattern);
      if (match) maxSeq = Math.max(maxSeq, match[1] ? Number(match[1]) : 1);
    }
    const filename =
      maxSeq > 0
        ? `${company}-${amount}-${typeName}-${maxSeq + 1}.${ext}`
        : `${company}-${amount}-${typeName}.${ext}`;

    await env.BUCKET.put(keyFor(recordId, filename), await file.arrayBuffer(), {
      httpMetadata: { contentType: MIME_TYPES[ext] || 'application/octet-stream' },
    });
    existingNames.push(filename);
  }

  const priorUsage = usageFromInfoObject(
    existing.find((object) => object.key === keyFor(recordId, INFO_FILE)),
  );
  const infoText =
    `姓名: ${name}\n` +
    `开票方名称: ${company}\n` +
    `金额: ${amount}\n` +
    (remark ? `备注: ${remark}\n` : '') +
    (priorUsage.used ? '已使用: 是\n' : '') +
    (priorUsage.usageRemark ? `使用备注: ${priorUsage.usageRemark}\n` : '');

  await env.BUCKET.put(keyFor(recordId, INFO_FILE), infoText, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: {
      name,
      company,
      amount,
      remark: remark.slice(0, 1000),
      used: priorUsage.used ? '1' : '0',
      usageRemark: priorUsage.usageRemark.slice(0, 1000),
    },
  });

  return json({ success: true, message: `文件已归档到: ${recordId}`, record_id: recordId });
}

async function handleDeleteFile(request, env) {
  const form = await request.formData();
  const recordId = safeSegment(String(form.get('record_id') ?? '').trim());
  const filename = String(form.get('filename') ?? '').trim();

  if (!recordId || !filename) {
    return json({ success: false, message: '参数不完整' }, 400);
  }
  if (filename === INFO_FILE) {
    return json({ success: false, message: '不能删除记录信息文件' }, 400);
  }
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return json({ success: false, message: '文件名不合法' }, 400);
  }

  const key = keyFor(recordId, filename);
  const object = await env.BUCKET.head(key);
  if (!object) {
    return json({ success: false, message: '文件不存在' }, 404);
  }
  await env.BUCKET.delete(key);
  return json({ success: true, message: '文件已删除' });
}

async function handleUpdateInfo(request, env) {
  const form = await request.formData();
  const text = (field) => String(form.get(field) ?? '').trim();
  const recordId = safeSegment(text('record_id'));
  const name = text('name');
  const company = safeSegment(text('company'));
  const amount = safeSegment(text('amount'));
  const remark = text('remark');

  if (!recordId || !name || !company || !amount) {
    return json({ success: false, message: '参数不完整' }, 400);
  }
  if (!(await recordExists(env, recordId))) {
    return json({ success: false, message: '记录不存在' }, 404);
  }

  const objects = await listObjects(env, keyFor(recordId, ''));
  const priorUsage = usageFromInfoObject(
    objects.find((object) => object.key === keyFor(recordId, INFO_FILE)),
  );
  const infoText =
    `姓名: ${name}\n` +
    `开票方名称: ${company}\n` +
    `金额: ${amount}\n` +
    (remark ? `备注: ${remark}\n` : '') +
    (priorUsage.used ? '已使用: 是\n' : '') +
    (priorUsage.usageRemark ? `使用备注: ${priorUsage.usageRemark}\n` : '');

  await env.BUCKET.put(keyFor(recordId, INFO_FILE), infoText, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: {
      name,
      company,
      amount,
      remark: remark.slice(0, 1000),
      used: priorUsage.used ? '1' : '0',
      usageRemark: priorUsage.usageRemark.slice(0, 1000),
    },
  });
  return json({ success: true, message: '信息已更新' });
}

async function handleMarkUsed(request, env) {
  const form = await request.formData();
  const recordId = safeSegment(String(form.get('record_id') ?? '').trim());
  const usedFlag = String(form.get('used') ?? '').toLowerCase();
  const used = ['1', 'true', 'on', 'yes', '是'].includes(usedFlag);
  const usageRemark = String(form.get('usage_remark') ?? '').trim();

  if (!recordId) {
    return json({ success: false, message: '参数不完整' }, 400);
  }

  const objects = await listObjects(env, keyFor(recordId, ''));
  const infoObject = objects.find((object) => object.key === keyFor(recordId, INFO_FILE));
  if (!infoObject) {
    return json({ success: false, message: '记录不存在' }, 404);
  }

  let info = infoFromMetadata(infoObject.customMetadata);
  if (!info) {
    const body = await env.BUCKET.get(infoObject.key);
    if (body) info = parseInfo(await body.text());
  }
  info = info || {};

  const name = info.name || '';
  const company = info.company || '';
  const amount = info.amount || '';
  const remark = info.remark || '';
  const infoText =
    `姓名: ${name}\n` +
    `开票方名称: ${company}\n` +
    `金额: ${amount}\n` +
    (remark ? `备注: ${remark}\n` : '') +
    (used ? '已使用: 是\n' : '') +
    (usageRemark ? `使用备注: ${usageRemark}\n` : '');

  await env.BUCKET.put(keyFor(recordId, INFO_FILE), infoText, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: {
      name,
      company,
      amount,
      remark: remark.slice(0, 1000),
      used: used ? '1' : '0',
      usageRemark: usageRemark.slice(0, 1000),
    },
  });

  return json({ success: true, used, usageRemark });
}

async function handleDownloadRecord(env, recordId) {
  const objects = await listObjects(env, keyFor(recordId, ''));
  if (objects.length === 0) {
    return json({ success: false, message: '记录不存在' }, 404);
  }

  const entries = {};
  for (const object of objects) {
    const filename = object.key.slice(keyFor(recordId, '').length);
    const body = await env.BUCKET.get(object.key);
    if (!body || !('body' in body)) continue;
    entries[filename === INFO_FILE ? '信息.txt' : filename] = new Uint8Array(await body.arrayBuffer());
  }

  const zipped = zipSync(entries, { level: 0 });
  const headers = new Headers();
  headers.set('Content-Type', 'application/zip');
  headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${recordId}.zip`)}`);
  headers.set('Content-Length', String(zipped.byteLength));

  return new Response(zipped, { headers });
}

async function handleServeFile(request, env, recordId, filename) {
  const key = keyFor(recordId, filename);
  // If-Range 存在时忽略 Range，避免并发写入导致范围不一致
  const range = request.headers.has('If-Range') ? undefined : request.headers;

  let object;
  try {
    object = await env.BUCKET.get(key, { range });
  } catch (error) {
    if (error instanceof Error && error.message.endsWith('(10039)')) {
      const head = await env.BUCKET.head(key);
      if (!head) return json({ error: 'Not found' }, 404);
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.size}` },
      });
    }
    throw error;
  }

  if (!object || !('body' in object)) {
    return json({ error: 'Not found' }, 404);
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Content-Type', contentType(filename));
  headers.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, max-age=3600');
  headers.set('etag', object.httpEtag);

  const byteRange = object.range;
  if (
    byteRange &&
    'offset' in byteRange &&
    typeof byteRange.offset === 'number' &&
    typeof byteRange.length === 'number' &&
    byteRange.length > 0 &&
    byteRange.length < object.size
  ) {
    const end = byteRange.offset + byteRange.length - 1;
    headers.set('Content-Range', `bytes ${byteRange.offset}-${end}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }

  return new Response(object.body, { headers });
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === '/login' && request.method === 'GET') {
        return handleLoginPage();
      }
      if (path === '/login' && request.method === 'POST') {
        return await handleLogin(request, env);
      }

      if (!(await isAuthorized(request, env))) {
        const acceptsHtml = (request.headers.get('Accept') || '').includes('text/html');
        if (acceptsHtml || path === '/' || path === '/index.html') {
          return new Response(null, { status: 302, headers: { Location: '/login' } });
        }
        return json(
          { success: false, message: `访问密码错误。${ACCESS_PASSWORD_HINT}` },
          401,
          { 'WWW-Authenticate': 'Basic realm="Invoice Collector", charset="UTF-8"' },
        );
      }

      const adminUnlocked = await isAdmin(request, env);

      if (path === '/admin/status' && request.method === 'GET') {
        return json({ admin: adminUnlocked });
      }
      if (path === '/admin/unlock' && request.method === 'POST') {
        return await handleAdminUnlock(request, env);
      }

      if (path === '/records' && request.method === 'GET') {
        return json(await getAllRecords(env));
      }

      const recordMatch = path.match(/^\/record\/([^/]+)$/);
      if (recordMatch && request.method === 'GET') {
        const recordId = safeSegment(decodeURIComponent(recordMatch[1]));
        const records = await getAllRecords(env);
        const record = records.find((item) => item.id === recordId);
        return record ? json(record) : json({ error: 'Record not found' }, 404);
      }

      const downloadMatch = path.match(/^\/download-record\/([^/]+)$/);
      if (downloadMatch && request.method === 'GET') {
        if (!adminUnlocked) {
          return json({ success: false, message: '请输入管理密码以下载整单文件' }, 403);
        }
        const recordId = safeSegment(decodeURIComponent(downloadMatch[1]));
        if (!recordId) return json({ error: 'Invalid record id' }, 400);
        return await handleDownloadRecord(env, recordId);
      }

      const fileMatch = path.match(/^\/file\/([^/]+)\/(.+)$/);
      if (fileMatch && request.method === 'GET') {
        if (!adminUnlocked) {
          return json({ success: false, message: '请输入管理密码以下载文件' }, 403);
        }
        const recordId = safeSegment(decodeURIComponent(fileMatch[1]));
        const filename = decodeURIComponent(fileMatch[2]);
        if (!recordId || !filename || filename.includes('/')) {
          return json({ error: 'Invalid path' }, 400);
        }
        return await handleServeFile(request, env, recordId, filename);
      }

      if (path === '/upload' && request.method === 'POST') {
        return await handleUpload(request, env);
      }
      if (path === '/delete-file' && request.method === 'POST') {
        if (!adminUnlocked) {
          return json({ success: false, message: '请输入管理密码以删除文件' }, 403);
        }
        return await handleDeleteFile(request, env);
      }
      if (path === '/delete-record' && request.method === 'POST') {
        if (!adminUnlocked) {
          return json({ success: false, message: '请输入管理密码以删除记录' }, 403);
        }
        return await handleDeleteRecord(request, env);
      }
      if (path === '/mark-used' && request.method === 'POST') {
        if (!adminUnlocked) {
          return json({ success: false, message: '请输入管理密码以标记使用情况' }, 403);
        }
        return await handleMarkUsed(request, env);
      }
      if (path === '/update-info' && request.method === 'POST') {
        return await handleUpdateInfo(request, env);
      }
      if (path === '/health' && request.method === 'GET') {
        return json({ ok: true });
      }

      return await env.ASSETS.fetch(request);
    } catch (error) {
      return json({ success: false, message: error?.message || 'Internal Server Error' }, 500);
    }
  },
};
