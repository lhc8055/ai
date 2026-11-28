globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const { default: worker } = await import('/root/Documents/deepseek-harness/default-workspace/awu-integration/worker.js');
const env = {
  ALLOW_ORIGIN: 'https://yourname.github.io',
  AGNES_KEYS: [
    'sk-j0E2j5pCCnpZIwgISuUNaS5lBIh6hgfNtlNixh7ffPFBgiVx',
    'sk-HdNCJNX9q95ra049XGDAUf9R55B3s2r5jqayPHpL6AxIWDEI',
    'sk-JtiXCl6EW3HKdxJ7DNij5aR6RNohWWsSpxvpYZFFz5mCN3uj',
  ].join(','),
};
const call = (path, init = {}) => worker.fetch(new Request('https://api.example.com' + path, init), env);

// 1) 路由表
let r = await call('/');
console.log('[/] ', r.status, (await r.text()).slice(0, 120));

// 2) 预检
r = await call('/api/agnes', { method: 'OPTIONS', headers: { Origin: 'https://yourname.github.io' } });
console.log('[OPTIONS]', r.status, 'ACAO=', r.headers.get('access-control-allow-origin'), 'ACAH=', r.headers.get('access-control-allow-headers'));

// 3) OVO
r = await call('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://yourname.github.io' },
  body: JSON.stringify({ messages: [{ role: 'user', content: '回四个字：Worker通' }], stream: false }) });
console.log('[/api/chat]', r.status, r.headers.get('access-control-allow-origin'), (await r.text()).slice(0, 220));

// 4) agnes
r = await call('/api/agnes', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ messages: [{ role: 'user', content: '回四个字：后端通' }], stream: false }) });
console.log('[/api/agnes]', r.status, 'keyIdx=', r.headers.get('x-key-index'), (await r.text()).slice(0, 220));

// 5) notrack
r = await call('/api/notrack', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ user_input: '一句话：代理通', persona: 'concise' }) });
const t = await r.text();
console.log('[/api/notrack]', r.status, 'uid=', r.headers.get('x-awu-uid'), '|', t.slice(0, 160).replace(/\n/g, ' '));

// 6) image
r = await call('/api/image?q=a%20cat&w=256&h=256&seed=2024');
const buf = await r.arrayBuffer();
console.log('[/api/image]', r.status, r.headers.get('content-type'), 'bytes=', buf.byteLength, 'model=', r.headers.get('x-model-used'));
