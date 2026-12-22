// Otterly compute server.
// Rents GPUs from RunPod for sessions that buyers paid for in USDC on Base,
// bills them by the second and settles each session on the ComputeEscrow contract.
//
// Env (set these in Railway → Variables):
//   RUNPOD_API_KEY        RunPod API key (pods read/write, catalog read)
//   OPERATOR_PRIVATE_KEY  key of the operator wallet set in ComputeEscrow (only settles sessions; needs a little ETH for gas)
//   ESCROW_ADDRESS        ComputeEscrow contract address
//   RPC_URL               default https://mainnet.base.org
//   CHAIN_ID              default 8453
//   MARGIN_PCT            added on top of RunPod's price, default 20
//   CLOUD                 SECURE or COMMUNITY, default SECURE
//   DEFAULT_IMAGE         container image when the buyer gives none
//   START_WINDOW_MIN      minutes a buyer has to start a paid session before it is refunded, default 60
//   ALLOWED_ORIGINS       comma-separated origins for the browser, default https://otterly.family,https://www.otterly.family
//   RUNPOD_API            default https://api.runpod.io/v2
//   PORT                  set by Railway
import http from 'node:http';
import {
  createPublicClient, createWalletClient, http as httpTransport, defineChain, parseAbi,
  recoverMessageAddress, hexToString,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startMessage, stopMessage, setupHash } from './messages.js';

const env = process.env;
const must = (k) => { if (!env[k]) { console.error(`Missing ${k}`); process.exit(1); } return env[k]; };

export const CFG = {
  runpodKey: must('RUNPOD_API_KEY'),
  operatorKey: must('OPERATOR_PRIVATE_KEY'),
  escrow: must('ESCROW_ADDRESS'),
  rpc: env.RPC_URL || 'https://mainnet.base.org',
  chainId: Number(env.CHAIN_ID || 8453),
  margin: Number(env.MARGIN_PCT ?? 20),
  cloud: (env.CLOUD || 'SECURE').toUpperCase(),
  image: env.DEFAULT_IMAGE || 'runpod/pytorch:2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04',
  startWindow: Number(env.START_WINDOW_MIN || 60) * 60,
  origins: (env.ALLOWED_ORIGINS || 'https://otterly.family,https://www.otterly.family').split(',').map((s) => s.trim()).filter(Boolean),
  runpod: (env.RUNPOD_API || 'https://api.runpod.io/v2').replace(/\/$/, ''),
  port: Number(env.PORT || 8080),
  tick: Number(env.TICK_SECONDS || 30) * 1000,
};

// The GPUs Otterly sells. `match` picks the RunPod GPU types that count as this product.
export const GPUS = [
  { key: 'RTX4090', label: 'RTX 4090', vram: 24, match: (g) => /RTX 4090/i.test(g.name || g.id) },
  { key: 'A100-80GB', label: 'A100 80GB', vram: 80, match: (g) => /A100/i.test(g.id) && Number(g.memory) >= 80 },
  { key: 'H100', label: 'H100 80GB', vram: 80, match: (g) => /H100/i.test(g.id) && Number(g.memory) >= 80 },
];

const chain = defineChain({
  id: CFG.chainId, name: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [CFG.rpc] } },
});
const ABI = parseAbi([
  'function sessionCount() view returns (uint256)',
  'function sessions(uint256) view returns ((address buyer, uint96 budget, bytes32 gpu, uint64 openedAt, uint64 deadline, uint96 used, uint8 status))',
  'function grace() view returns (uint64)',
  'function operator() view returns (address)',
  'function settle(uint256 id, uint256 used)',
]);
const operator = privateKeyToAccount(CFG.operatorKey.startsWith('0x') ? CFG.operatorKey : `0x${CFG.operatorKey}`);
const pub = createPublicClient({ chain, transport: httpTransport(CFG.rpc) });
const wal = createWalletClient({ chain, transport: httpTransport(CFG.rpc), account: operator });

const STATUS = ['None', 'Open', 'Settled', 'Refunded'];
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const gpuKeyOf = (b32) => hexToString(b32, { size: 32 }).replace(/\0+$/, '');
const podName = (id) => `otterly-${CFG.chainId}-s${id}`;

// ---------- RunPod ----------
async function rp(method, path, body) {
  const res = await fetch(`${CFG.runpod}${path}`, {
    method,
    headers: { Authorization: `Bearer ${CFG.runpodKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`RunPod ${method} ${path} → ${res.status} ${(data && (data.message || data.error)) || text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let catalog = { at: 0, gpus: [] };
async function getCatalog() {
  if (Date.now() - catalog.at < 60_000) return catalog.gpus;
  const d = await rp('GET', `/catalog/gpus?include=AVAILABILITY&product=POD&cloud=${CFG.cloud}`);
  catalog = { at: Date.now(), gpus: (d && d.gpus) || [] };
  return catalog.gpus;
}

// RunPod price per GPU-hour in USD for our cloud, or null.
const basePrice = (g) => {
  const p = g.price && g.price[CFG.cloud.toLowerCase()];
  return typeof p === 'number' && p > 0 ? p : null;
};
// Our price in micro-USDC per hour (USDC has 6 decimals), margin included, rounded up to the cent.
const sellRate = (usd) => Math.ceil(usd * (1 + CFG.margin / 100) * 100) * 10_000;

// Candidates for a product, cheapest first, only the ones in stock.
async function candidates(key) {
  const prod = GPUS.find((p) => p.key === key);
  if (!prod) return [];
  const gpus = await getCatalog();
  return gpus
    .filter((g) => prod.match(g) && basePrice(g) && g.availability && g.availability !== 'NONE')
    .sort((a, b) => basePrice(a) - basePrice(b));
}

async function listOurPods() {
  const out = new Map();
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const d = await rp('GET', `/pods?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const p of (d && d.pods) || []) {
      const m = /^otterly-(\d+)-s(\d+)$/.exec(p.name || '');
      if (m && Number(m[1]) === CFG.chainId && p.status !== 'TERMINATED') out.set(Number(m[2]), p);
    }
    if (!d || !d.pagination || !d.pagination.hasNextPage) break;
    cursor = d.pagination.nextCursor;
  }
  return out;
}

// ---------- billing ----------
const rateOf = (pod) => Number((pod.env && pod.env.OTTERLY_RATE) || 0); // micro-USDC per hour
function usedSoFar(pod, budget, endAt = now()) {
  if (!pod || !pod.startedAt) return 0n;
  const start = Math.floor(Date.parse(pod.startedAt) / 1000);
  let end = endAt;
  if (pod.stopAt) end = Math.min(end, Math.floor(Date.parse(pod.stopAt) / 1000));
  const secs = Math.max(60, end - start); // one-minute minimum once a GPU has started
  const used = BigInt(Math.ceil((secs * rateOf(pod)) / 3600));
  return used > budget ? budget : used;
}

// ---------- chain ----------
async function session(id) {
  const s = await pub.readContract({ address: CFG.escrow, abi: ABI, functionName: 'sessions', args: [BigInt(id)] });
  return { ...s, status: STATUS[s.status] || 'None', gpuKey: gpuKeyOf(s.gpu) };
}

const settling = new Set();
const ended = new Map(); // id → end time we observed, survives until the session is settled
async function finish(id, reason) {
  if (settling.has(id)) return;
  settling.add(id);
  try {
    const s = await session(id);
    const pods = await listOurPods();
    const pod = pods.get(id);
    if (s.status !== 'Open') {
      if (pod) await rp('POST', `/pods/${pod.id}/action`, { action: 'terminate' }).catch(() => {});
      return;
    }
    if (!ended.has(id)) ended.set(id, now());
    const used = usedSoFar(pod, s.budget, ended.get(id));
    if (pod && pod.status !== 'EXITED') await rp('POST', `/pods/${pod.id}/action`, { action: 'stop' }).catch((e) => log('stop failed', id, e.message));
    const hash = await wal.writeContract({ address: CFG.escrow, abi: ABI, functionName: 'settle', args: [BigInt(id), used] });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`settle reverted ${hash}`);
    log(`settled #${id} used=${used} reason=${reason} tx=${hash}`);
    ended.delete(id);
    if (pod) await rp('POST', `/pods/${pod.id}/action`, { action: 'terminate' }).catch((e) => log('terminate failed', id, e.message));
  } catch (e) {
    log('finish failed', id, e.message);
  } finally {
    settling.delete(id);
  }
}

let scanFrom = 0; // first id that might still be open
async function tick() {
  const count = Number(await pub.readContract({ address: CFG.escrow, abi: ABI, functionName: 'sessionCount' }));
  if (count === 0) return;
  const pods = await listOurPods();
  const t = now();
  let firstOpen = null;
  for (let id = scanFrom; id < count; id++) {
    const s = await session(id);
    if (s.status !== 'Open') {
      const stray = pods.get(id);
      if (stray) rp('POST', `/pods/${stray.id}/action`, { action: 'terminate' }).catch(() => {});
      continue;
    }
    if (firstOpen === null) firstOpen = id;
    const pod = pods.get(id);
    const deadline = Number(s.deadline);
    if (!pod) {
      if (t - Number(s.openedAt) > CFG.startWindow || t > deadline - 3600) await finish(id, 'never started');
      continue;
    }
    const stopAt = pod.stopAt ? Math.floor(Date.parse(pod.stopAt) / 1000) : Infinity;
    if (['EXITED', 'ERROR'].includes(pod.status)) await finish(id, `pod ${pod.status}`);
    else if (t >= stopAt) await finish(id, 'time or budget used up');
    else if (t > deadline - 3600) await finish(id, 'deadline');
  }
  scanFrom = firstOpen === null ? count : firstOpen;
}

// ---------- start / stop ----------

const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/]{0,200}(:[A-Za-z0-9._-]{1,128})?(@sha256:[a-f0-9]{64})?$/;
const KEY_RE = /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]{20,8000}( [^\n\r]{0,200})?$/;

async function startSession(id, body) {
  const publicKey = String(body.publicKey || '').trim();
  const image = String(body.image || '').trim();
  if (!KEY_RE.test(publicKey)) return [400, { error: 'publicKey must be one SSH public key line (ssh-ed25519 …)' }];
  if (image && !IMAGE_RE.test(image)) return [400, { error: 'image is not a valid container image name' }];
  const s = await session(id);
  if (s.status !== 'Open') return [409, { error: `session is ${s.status}` }];
  const msg = startMessage(id, CFG.chainId, setupHash(publicKey, image));
  const signer = await recoverMessageAddress({ message: msg, signature: body.signature }).catch(() => null);
  if (!signer || signer.toLowerCase() !== s.buyer.toLowerCase()) return [401, { error: 'signature is not from the buyer of this session', message: msg }];

  const pods = await listOurPods();
  if (pods.has(id)) return [200, await view(id)];

  const t = now();
  const hoursLeft = Number(s.deadline) - Number(await pub.readContract({ address: CFG.escrow, abi: ABI, functionName: 'grace' })) - t;
  if (hoursLeft < 300) return [409, { error: 'too little time left on this session' }];
  const list = await candidates(s.gpuKey);
  if (!list.length) return [503, { error: `no ${s.gpuKey} in stock right now; try again later or stop the session for a full refund` }];

  let lastErr = null;
  for (const g of list.slice(0, 4)) {
    const rate = sellRate(basePrice(g));
    const budgetSecs = Math.floor((Number(s.budget) * 3600) / rate);
    const secs = Math.min(budgetSecs, hoursLeft);
    if (secs < 300) { lastErr = new Error('budget buys less than 5 minutes on this GPU'); continue; }
    const stopAt = new Date((t + secs) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    try {
      const pod = await rp('POST', '/pods', {
        name: podName(id),
        image: image || CFG.image,
        cloud: CFG.cloud,
        gpu: { id: g.id, count: 1 },
        disk: 50,
        ports: ['22/tcp', '8888/http'],
        startSsh: true,
        env: { PUBLIC_KEY: publicKey, OTTERLY_SESSION: String(id), OTTERLY_RATE: String(rate) },
        stopAt,
        restarts: { policy: 'ON_FAILURE', max: 3 },
      });
      log(`started #${id} on ${g.id} rate=${rate}/h until ${stopAt} pod=${pod && pod.id}`);
      return [201, await view(id)];
    } catch (e) {
      lastErr = e;
      log('create failed', id, g.id, e.message);
    }
  }
  return [503, { error: `could not start a GPU: ${lastErr ? lastErr.message : 'unknown'}. Try again, or stop the session for a full refund.` }];
}

async function stopSession(id, body) {
  const s = await session(id);
  if (s.status !== 'Open') return [409, { error: `session is ${s.status}` }];
  const msg = stopMessage(id, CFG.chainId);
  const signer = await recoverMessageAddress({ message: msg, signature: body.signature }).catch(() => null);
  if (!signer || signer.toLowerCase() !== s.buyer.toLowerCase()) return [401, { error: 'signature is not from the buyer of this session', message: msg }];
  if (!ended.has(id)) ended.set(id, now());
  await finish(id, 'buyer stopped');
  return [200, await view(id)];
}

async function view(id) {
  const s = await session(id);
  const pod = s.status === 'Open' ? (await listOurPods()).get(id) : null;
  const out = {
    id, status: s.status, buyer: s.buyer, gpu: s.gpuKey,
    budget: s.budget.toString(), used: s.status === 'Open' ? usedSoFar(pod, s.budget).toString() : s.used.toString(),
    openedAt: Number(s.openedAt), deadline: Number(s.deadline),
  };
  if (pod) {
    out.pod = {
      status: pod.status, gpu: pod.gpu && pod.gpu.id, ratePerHour: rateOf(pod),
      startedAt: pod.startedAt || null, stopAt: pod.stopAt || null,
      ssh: pod.ssh && (pod.ssh.direct || pod.ssh.proxy) ? (pod.ssh.direct || pod.ssh.proxy).command : null,
      jupyter: pod.id ? `https://${pod.id}-8888.proxy.runpod.net` : null,
    };
  }
  return out;
}

async function gpuList() {
  const out = [];
  for (const p of GPUS) {
    const list = await candidates(p.key);
    out.push({
      key: p.key, label: p.label, vram: p.vram,
      inStock: list.length > 0,
      pricePerHour: list.length ? sellRate(basePrice(list[0])) / 1e6 : null,
    });
  }
  return out;
}

// ---------- HTTP ----------
function cors(req, res) {
  const o = req.headers.origin;
  if (o && (CFG.origins.includes('*') || CFG.origins.includes(o))) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
async function readJson(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 20_000) throw Object.assign(new Error('body too large'), { status: 413 }); }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

export const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, chainId: CFG.chainId, escrow: CFG.escrow, operator: operator.address, margin: CFG.margin, cloud: CFG.cloud });
    }
    if (req.method === 'GET' && url.pathname === '/gpus') return send(res, 200, { gpus: await gpuList(), margin: CFG.margin });
    if (req.method === 'GET' && url.pathname === '/messages') {
      const id = Number(url.searchParams.get('id'));
      return send(res, 200, {
        start: startMessage(id, CFG.chainId, setupHash(url.searchParams.get('publicKey') || '', url.searchParams.get('image') || '')),
        stop: stopMessage(id, CFG.chainId),
      });
    }
    const m = /^\/sessions\/(\d+)(\/(start|stop))?$/.exec(url.pathname);
    if (m) {
      const id = Number(m[1]);
      const count = Number(await pub.readContract({ address: CFG.escrow, abi: ABI, functionName: 'sessionCount' }));
      if (id >= count) return send(res, 404, { error: 'no such session' });
      if (req.method === 'GET' && !m[3]) return send(res, 200, await view(id));
      if (req.method === 'POST' && m[3]) {
        const body = await readJson(req);
        const [code, obj] = m[3] === 'start' ? await startSession(id, body) : await stopSession(id, body);
        return send(res, code, obj);
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('request failed', req.method, url.pathname, e.message);
    send(res, e.status && e.status < 500 ? e.status : 500, { error: e.status && e.status < 500 ? e.message : 'server error' });
  }
});

async function loop() {
  try { await tick(); } catch (e) { log('tick failed', e.message); }
  setTimeout(loop, CFG.tick);
}

if (env.NO_LISTEN !== '1') {
  const opOnChain = await pub.readContract({ address: CFG.escrow, abi: ABI, functionName: 'operator' }).catch(() => null);
  if (opOnChain && opOnChain.toLowerCase() !== operator.address.toLowerCase()) {
    log(`WARNING: OPERATOR_PRIVATE_KEY is ${operator.address} but the contract operator is ${opOnChain}; sessions cannot be settled`);
  }
  server.listen(CFG.port, () => log(`Otterly compute on :${CFG.port} chain=${CFG.chainId} escrow=${CFG.escrow} operator=${operator.address}`));
  loop();
}

