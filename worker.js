// Cloudflare Worker 版本：API + 静态页面 + R2 对象存储
// R2 key 布局：archive/<recordId>/<文件名>，archive/<recordId>/info.txt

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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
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

function isAuthorized(request, env) {
  if (!env.ACCESS_PASSWORD) return true;
  return request.headers.get('Authorization') === basicCredential('invoice', env.ACCESS_PASSWORD);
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

  const infoText =
    `姓名: ${name}\n` +
    `开票方名称: ${company}\n` +
    `金额: ${amount}\n` +
    (remark ? `备注: ${remark}\n` : '');

  await env.BUCKET.put(keyFor(recordId, INFO_FILE), infoText, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: { name, company, amount, remark: remark.slice(0, 1000) },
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

  const infoText =
    `姓名: ${name}\n` +
    `开票方名称: ${company}\n` +
    `金额: ${amount}\n` +
    (remark ? `备注: ${remark}\n` : '');

  await env.BUCKET.put(keyFor(recordId, INFO_FILE), infoText, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: { name, company, amount, remark: remark.slice(0, 1000) },
  });
  return json({ success: true, message: '信息已更新' });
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
      if (!isAuthorized(request, env)) {
        return new Response('Unauthorized', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="Invoice Collector", charset="UTF-8"' },
        });
      }

      const url = new URL(request.url);
      const path = url.pathname;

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

      const fileMatch = path.match(/^\/file\/([^/]+)\/(.+)$/);
      if (fileMatch && request.method === 'GET') {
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
        return await handleDeleteFile(request, env);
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
