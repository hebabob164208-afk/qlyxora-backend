'use strict';

/**
 * Qlyxora demo backend - step 1.
 *
 * Demo only: synthetic tasks, fake points, no real money, no payouts,
 * no offerwall, no CAPTCHA service, no third-party platform.
 *
 * Runs with zero npm dependencies in demo mode (data in memory).
 * If Firebase credentials are present it stores data in Realtime Database.
 *
 * Environment variables:
 *   API_TOKEN                       required: the shared token the page sends
 *   FIREBASE_DATABASE_URL           optional: https://<project>-default-rtdb.firebaseio.com
 *   FIREBASE_SERVICE_ACCOUNT_JSON   optional: service account JSON as one string
 *   FIREBASE_SERVICE_ACCOUNT_FILE   optional: path to service account JSON
 *   PORT                            set by the host
 */

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 10000);
const API_TOKEN = String(process.env.API_TOKEN || '').trim();
const RATE_LIMIT_PER_MIN = 120;
const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_SA_FILE = '/etc/secrets/firebase-service-account.json';

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_RE = /^[a-z0-9-]{1,64}$/;
const IDEM_RE = /^[A-Za-z0-9_-]{8,100}$/;

const SEED_TASKS = {
  'demo-photo-animal': { title: 'صنف الصورة: قطة ولا كلب؟', points: 10, active: true },
  'demo-count-objects': { title: 'عد العناصر اللي في الصورة', points: 15, active: true },
  'demo-rate-sentence': { title: 'قيّم الجملة من 1 لـ 5', points: 5, active: true },
};

function log(...args) {
  console.log('[qlyxora]', ...args);
}

/* ------------------------------------------------------------------ */
/* storage                                                             */
/* ------------------------------------------------------------------ */

function pathParts(p) {
  return String(p).split('/').filter(Boolean);
}

function getIn(node, keys) {
  let cur = node;
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = cur[k];
  }
  return cur === undefined ? null : cur;
}

function setIn(node, keys, value) {
  if (keys.length === 0) return value;
  const [head, ...rest] = keys;
  const base = node && typeof node === 'object' && !Array.isArray(node) ? node : {};
  base[head] = setIn(base[head], rest, value);
  return base;
}

function createMemoryStore() {
  let db = {};
  let chain = Promise.resolve();
  return {
    name: 'memory',
    async read(p) {
      return structuredClone(getIn(db, pathParts(p)));
    },
    async set(p, value) {
      db = setIn(db, pathParts(p), structuredClone(value));
    },
    async close() {},
    transaction(p, fn) {
      const run = chain.then(() => {
        const keys = pathParts(p);
        const current = getIn(db, keys);
        const next = fn(structuredClone(current));
        if (next === undefined) return { committed: false, value: current };
        db = setIn(db, keys, structuredClone(next));
        return { committed: true, value: next };
      });
      chain = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

function createFirebaseStore({ databaseURL, serviceAccount, projectId }) {
  const admin = require('firebase-admin');
  const options = { databaseURL };
  if (serviceAccount) {
    options.credential = admin.credential.cert(serviceAccount);
    options.projectId = serviceAccount.project_id;
  } else if (projectId) {
    options.projectId = projectId;
  }
  const app = admin.apps.length ? admin.app() : admin.initializeApp(options);
  const db = app.database();
  return {
    name: 'firebase',
    async read(p) {
      const snap = await db.ref(p).get();
      return snap.val();
    },
    async set(p, value) {
      await db.ref(p).set(value);
    },
    async transaction(p, fn) {
      const result = await db.ref(p).transaction((current) => {
        const next = fn(current);
        // returning undefined aborts the write: used for "already credited"
        return next === undefined ? undefined : next;
      });
      return {
        committed: result.committed,
        value: result.snapshot ? result.snapshot.val() : null,
      };
    },
    async close() {
      await app.delete();
    },
  };
}

async function buildStore(env = process.env) {
  const emulatorHost = env.FIREBASE_DATABASE_EMULATOR_HOST;
  const databaseURL = env.FIREBASE_DATABASE_URL;
  const saFile = env.FIREBASE_SERVICE_ACCOUNT_FILE || DEFAULT_SA_FILE;
  let serviceAccount = null;

  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } catch {
      log('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON, ignoring it');
    }
  } else if (fs.existsSync(saFile)) {
    try {
      serviceAccount = JSON.parse(fs.readFileSync(saFile, 'utf8'));
      log('service account read from', saFile);
    } catch {
      log('could not parse the service account file at', saFile);
    }
  }

  // tests only: real transactions against the local Firebase emulator
  if (emulatorHost) {
    const projectId = env.FIREBASE_PROJECT_ID || (serviceAccount && serviceAccount.project_id) || 'demo-qlyxora';
    return createFirebaseStore({
      databaseURL: `http://${emulatorHost}?ns=${projectId}`,
      serviceAccount,
      projectId,
    });
  }

  if (serviceAccount && databaseURL) {
    try {
      const store = createFirebaseStore({ databaseURL, serviceAccount });
      log('using Firebase Realtime Database');
      return store;
    } catch (err) {
      log('Firebase setup failed (' + (err && err.message) + '): staying on memory storage');
      return createMemoryStore();
    }
  }

  if (serviceAccount && !databaseURL) {
    log('service account found but FIREBASE_DATABASE_URL is missing: staying on memory storage');
  } else if (!serviceAccount) {
    log('no Firebase credentials found: using memory storage (data resets on restart)');
  }
  return createMemoryStore();
}

async function seedTasks(store) {
  const existing = await store.read('tasks');
  if (existing && typeof existing === 'object') return;
  await store.set('tasks', SEED_TASKS);
  log('seeded demo tasks');
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const buckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - (now % 60000);
  const key = `${ip}|${windowStart}`;
  const count = (buckets.get(key) || 0) + 1;
  buckets.set(key, count);
  if (buckets.size > 5000) buckets.clear();
  return count > RATE_LIMIT_PER_MIN;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('body_not_object'));
        }
        resolve(parsed);
      } catch {
        reject(new Error('body_not_json'));
      }
    });
    req.on('error', reject);
  });
}

function tokenOk(req, expected) {
  const header = String(req.headers.authorization || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const given = bearer || String(req.headers['x-api-token'] || '').trim();
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* demo page                                                           */
/* ------------------------------------------------------------------ */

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
  pre { white-space: pre-wrap; word-break: break-word; background: #16211c; border: 1px solid #2a3a32; border-radius: 10px; padding: 12px; font-size: 13px; margin-top: 16px; }
</style>
</head>
<body>
<h1>Qlyxora - تجربة الباك اند</h1>
<p class="hint">مهام وهمية ونقاط وهمية. مفيش فلوس حقيقية ومفيش سحب.</p>

<label for="token">التوكن</label>
<input id="token" autocomplete="off" placeholder="اكتبي التوكن اللي حطيتيه في Render">
<label for="user">اسم المستخدم التجريبي</label>
<input id="user" value="heba-demo">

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
    var key = 'tap-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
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

/* ------------------------------------------------------------------ */
/* app                                                                 */
/* ------------------------------------------------------------------ */

async function createApp({ store, apiToken = API_TOKEN, rateLimit = true }) {
  if (!store) throw new Error('store is required');
  try {
    await seedTasks(store);
  } catch (err) {
    log('could not seed demo tasks (' + (err && err.message) + '): check the storage settings');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/+$/, '') || '/';

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, x-api-token, authorization');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    try {
      if (route === '/health') {
        let storageOk = true;
        try {
          await store.read('tasks');
        } catch (err) {
          storageOk = false;
          log('storage check failed:', err && err.message);
        }
        return sendJson(res, 200, { ok: true, store: store.name, storage_ok: storageOk, demo: true });
      }

      if (route === '/' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(DEMO_PAGE);
      }

      if (!route.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'not_found' });
      }

      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (rateLimit && rateLimited(ip)) {
        return sendJson(res, 429, { error: 'too_many_requests' });
      }

      if (!apiToken) {
        return sendJson(res, 500, { error: 'server_missing_api_token' });
      }
      if (!tokenOk(req, apiToken)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }

      if (route === '/api/tasks' && req.method === 'GET') {
        const tasks = (await store.read('tasks')) || {};
        const list = Object.keys(tasks)
          .filter((id) => tasks[id] && tasks[id].active !== false)
          .sort()
          .map((id) => ({ id, title: tasks[id].title, points: Number(tasks[id].points) || 0 }));
        return sendJson(res, 200, { tasks: list });
      }

      const completeMatch = route.match(/^\/api\/tasks\/([^/]+)\/complete$/);
      if (completeMatch && req.method === 'POST') {
        const taskId = decodeURIComponent(completeMatch[1]);
        if (!TASK_ID_RE.test(taskId)) {
          return sendJson(res, 400, { error: 'bad_task_id' });
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
        const userId = String(body.userId || '').trim();
        const idempotencyKey = String(body.idempotencyKey || '').trim();
        if (!USER_ID_RE.test(userId)) return sendJson(res, 400, { error: 'bad_user_id' });
        if (!IDEM_RE.test(idempotencyKey)) return sendJson(res, 400, { error: 'bad_idempotency_key' });

        const task = await store.read(`tasks/${taskId}`);
        if (!task) return sendJson(res, 404, { error: 'task_not_found' });
        if (task.active === false) return sendJson(res, 409, { error: 'task_inactive' });
        const points = Number(task.points) || 0;

        const result = await store.transaction(`users/${userId}`, (current) => {
          const user = current && typeof current === 'object' ? current : {};
          const completions = user.completions && typeof user.completions === 'object' ? user.completions : {};
          if (completions[taskId]) return undefined; // already credited: abort the write
          const nextCompletions = Object.assign({}, completions);
          nextCompletions[taskId] = {
            points,
            at: new Date().toISOString(),
            idempotencyKey,
          };
          return {
            points: (Number(user.points) || 0) + points,
            completions: nextCompletions,
          };
        });

        if (!result.committed) {
          const user = (await store.read(`users/${userId}`)) || {};
          return sendJson(res, 200, {
            duplicate: true,
            credited: 0,
            points: Number(user.points) || 0,
          });
        }

        return sendJson(res, 200, {
          duplicate: false,
          credited: points,
          points: Number(result.value.points) || 0,
        });
      }

      const meMatch = route.match(/^\/api\/me\/([^/]+)$/);
      if (meMatch && req.method === 'GET') {
        const userId = decodeURIComponent(meMatch[1]);
        if (!USER_ID_RE.test(userId)) return sendJson(res, 400, { error: 'bad_user_id' });
        const user = (await store.read(`users/${userId}`)) || {};
        return sendJson(res, 200, {
          userId,
          points: Number(user.points) || 0,
          completions: user.completions && typeof user.completions === 'object' ? user.completions : {},
        });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      log('request failed:', err && err.message);
      return sendJson(res, 500, { error: 'server_error' });
    }
  });

  return server;
}

async function boot() {
  if (!API_TOKEN) {
    log('WARNING: API_TOKEN is empty, every /api/ call will be refused. Set API_TOKEN in the host dashboard.');
  }
  const store = await buildStore();
  const server = await createApp({ store });
  server.listen(PORT, () => {
    log(`listening on ${PORT}, storage: ${store.name}`);
  });
}

if (require.main === module) {
  boot().catch((err) => {
    log('failed to start:', err && err.message);
    process.exit(1);
  });
}

module.exports = { createApp, buildStore, createMemoryStore, createFirebaseStore, SEED_TASKS };
