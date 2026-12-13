import { DurableObject } from "cloudflare:workers";

const DEMO_PAGE = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Qlyxora - تجربة</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #0f1512; color: #e8f5ee; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .hint { color: #9fb3a8; font-size: 13px; margin: 0 0 16px; }
  label { display: block; font-size: 13px; margin: 12px 0 4px; color: #9fb3a8; }
  input { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 10px; border: 1px solid #2a3a32; background: #16211c; color: #e8f5ee; font-size: 15px; }
  button { padding: 12px 16px; border-radius: 10px; border: 0; background: #35c07a; color: #06120c; font-size: 15px; font-weight: 700; margin-top: 12px; }
  button.secondary { background: #24352c; color: #cfe6da; }
  .task { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 12px; border: 1px solid #2a3a32; border-radius: 10px; margin-top: 10px; background: #16211c; font-size: 14px; }
  .task button { margin: 0; padding: 10px 14px; font-size: 13px; }
  pre { font-family: inherit; white-space: pre-wrap; word-break: break-word; background: #16211c; border: 1px solid #2a3a32; border-radius: 10px; padding: 12px; font-size: 13px; margin-top: 16px; }
</style>
</head>
<body>
<h1>Qlyxora - تجربة الباك اند</h1>
<p class="hint">مهام وهمية ونقاط وهمية. مفيش فلوس حقيقية ومفيش سحب. استخدمي اسم وهمي للتجربة.</p>

<label for="token">التوكن</label>
<input id="token" type="password" autocomplete="off" placeholder="اكتبي رمز التجربة من Cloudflare">
<label for="user">اسم المستخدم التجريبي</label>
<input id="user" value="demo-user" maxlength="64">

<button id="load">اعرضي المهام</button>
<button id="points" class="secondary">الرصيد</button>

<div id="tasks"></div>
<pre id="out">جاهزة</pre>

<script>
(function () {
  var el = function (id) { return document.getElementById(id); };
  function show(text) { el('out').textContent = text; }
  function token() { return el('token').value.trim(); }
  function user() { return el('user').value.trim(); }

  function api(path, options) {
    options = options || {};
    var headers = { 'x-api-token': token() };
    if (options.body) headers['content-type'] = 'application/json';
    return fetch(path, { method: options.method || 'GET', headers: headers, body: options.body })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (data.error || ''));
          return data;
        });
      });
  }

  function loadTasks() {
    if (!token()) return show('اكتبي التوكن الاول');
    show('بجيب المهام...');
    api('/api/tasks').then(function (data) {
      var box = el('tasks');
      box.textContent = '';
      data.tasks.forEach(function (task) {
        var row = document.createElement('div');
        row.className = 'task';
        var title = document.createElement('span');
        title.textContent = task.title + ' (' + task.points + ' نقطة)';
        var btn = document.createElement('button');
        btn.textContent = 'انجز';
        btn.addEventListener('click', function () { complete(task.id); });
        row.appendChild(title);
        row.appendChild(btn);
        box.appendChild(row);
      });
      show('المهام: ' + data.tasks.length);
    }).catch(function (e) { show('مشكلة: ' + e.message); });
  }

  function complete(taskId) {
    var key = crypto.randomUUID();
    show('ببعت الطلب...');
    api('/api/tasks/' + taskId + '/complete', {
      method: 'POST',
      body: JSON.stringify({ userId: user(), idempotencyKey: key })
    }).then(function (data) {
      if (data.duplicate) {
        show('المهمة دي محسوبة قبل كده\\nمفيش نقاط جديدة\\nالرصيد الحالي: ' + data.points);
      } else {
        show('اتحسبت +' + data.credited + ' نقطة\\nالرصيد الحالي: ' + data.points);
      }
    }).catch(function (e) { show('مشكلة: ' + e.message); });
  }

  function showPoints() {
    if (!token()) return show('اكتبي التوكن الاول');
    api('/api/me/' + encodeURIComponent(user())).then(function (data) {
      var done = data.completions ? Object.keys(data.completions).length : 0;
      show('المستخدم: ' + data.userId + '\\nالرصيد: ' + data.points + '\\nمهام محسوبة: ' + done);
    }).catch(function (e) { show('مشكلة: ' + e.message); });
  }

  el('load').addEventListener('click', loadTasks);
  el('points').addEventListener('click', showPoints);
})();
</script>
</body>
</html>`;

// Isolated demo. No external APIs, real rewards, or real accounts.
const TASKS = new Map([
  ['demo-count-objects', { title: 'عد العناصر اللي في الصورة', points: 15 }],
  ['demo-photo-animal', { title: 'صنف الصورة: قطة ولا كلب؟', points: 10 }],
  ['demo-rate-sentence', { title: 'قيّم الجملة من 1 لـ 5', points: 5 }],
]);
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID = /^[a-z0-9-]{1,64}$/;
const RETRY_KEY = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_BYTES = 256;
const encoder = new TextEncoder();
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const json = (data, status = 200) => Response.json(data, { status, headers });
const fail = (error, status) => json({ error }, status);

async function authorized(request, expected) {
  const auth = request.headers.get('authorization') || '';
  const supplied = (auth.startsWith('Bearer ') ? auth.slice(7) : request.headers.get('x-api-token') || '').trim();
  if (!supplied || supplied.length > MAX_TOKEN_BYTES) return false;
  const [a, b] = await Promise.all([supplied, expected].map(t => crypto.subtle.digest('SHA-256', encoder.encode(t))));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readBody(request) {
  if (!request.body) return {};
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new Error('body_too_large');
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('body_too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  let body;
  try { body = JSON.parse(text + decoder.decode()); }
  catch { throw new Error('body_not_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body_not_object');
  return body;
}

export class DemoLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS completion (
      task_id TEXT PRIMARY KEY, points INTEGER NOT NULL, at TEXT NOT NULL, retry_key TEXT NOT NULL
    )`);
  }

  complete(taskId, retryKey) {
    const task = TASKS.get(taskId);
    if (!task) throw new Error('unknown demo task');
    return this.ctx.storage.transactionSync(() => {
      const inserted = this.sql.exec(`INSERT INTO completion (task_id, points, at, retry_key)
        VALUES (?, ?, ?, ?) ON CONFLICT (task_id) DO NOTHING RETURNING points`,
        taskId, task.points, new Date().toISOString(), retryKey).toArray();
      const { total } = this.sql.exec('SELECT COALESCE(SUM(points), 0) AS total FROM completion').one();
      return { duplicate: inserted.length === 0, credited: inserted[0]?.points ?? 0, points: total };
    });
  }

  read() {
    const entries = this.sql.exec('SELECT task_id, points, at, retry_key FROM completion ORDER BY task_id').toArray();
    return {
      points: entries.reduce((total, row) => total + row.points, 0),
      completions: Object.fromEntries(entries.map(row => [row.task_id, {
        points: row.points, at: row.at, idempotencyKey: row.retry_key,
      }])),
    };
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    const method = request.method;
    try {
      if (method === 'GET' && path === '/') {
        return new Response(DEMO_PAGE, { headers: {
          ...headers, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        } });
      }
      // Public readiness only. Authenticated completion and balance requests exercise the ledger.
      const expected = (env.API_TOKEN || '').trim();
      const ready = Boolean(expected && expected.length <= MAX_TOKEN_BYTES && env.LEDGER);
      if (method === 'GET' && path === '/health') {
        return json({ ok: ready, demo: true, store: 'durable-sqlite' }, ready ? 200 : 503);
      }
      if (!path.startsWith('/api/')) return fail('not_found', 404);
      if (!ready) return fail('demo_not_configured', 503);
      if (!(await authorized(request, expected))) return fail('unauthorized', 401);
      if (path === '/api/tasks' && method === 'GET') {
        return json({ tasks: Array.from(TASKS, ([id, task]) => ({ id, ...task })) });
      }
      const done = path.match(/^\/api\/tasks\/([^/]+)\/complete$/);
      if (done && method === 'POST') {
        let taskId;
        try { taskId = decodeURIComponent(done[1]); } catch { return fail('bad_task_id', 400); }
        if (!TASK_ID.test(taskId)) return fail('bad_task_id', 400);
        let body;
        try { body = await readBody(request); }
        catch (error) {
          if (error.message === 'body_too_large') return fail('body_too_large', 413);
          return fail(error.message === 'body_not_object' ? 'body_not_object' : 'body_not_json', 400);
        }
        const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
        const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
        if (!USER_ID.test(userId)) return fail('bad_user_id', 400);
        if (!RETRY_KEY.test(key)) return fail('bad_idempotency_key', 400);
        if (!TASKS.has(taskId)) return fail('task_not_found', 404);
        return json(await env.LEDGER.getByName(userId).complete(taskId, key));
      }
      const me = path.match(/^\/api\/me\/([^/]+)$/);
      if (me && method === 'GET') {
        let userId;
        try { userId = decodeURIComponent(me[1]); } catch { return fail('bad_user_id', 400); }
        if (!USER_ID.test(userId)) return fail('bad_user_id', 400);
        return json({ userId, ...await env.LEDGER.getByName(userId).read() });
      }
      return fail('not_found', 404);
    } catch {
      return fail('server_error', 500);
    }
  },
};
