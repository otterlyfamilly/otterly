// End-to-end test: anvil chain + ComputeEscrow + fake RunPod + the real server.
// Env from CI: RPC_URL, ESCROW_ADDRESS, USDC_ADDRESS, OPERATOR_PRIVATE_KEY, BUYER_KEY, TREASURY
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, http, parseAbi, stringToHex, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { fakeRunpod } from './fake-runpod.mjs';
import { startMessage, stopMessage, setupHash } from '../messages.js';

const { RPC_URL, ESCROW_ADDRESS, USDC_ADDRESS, OPERATOR_PRIVATE_KEY, BUYER_KEY, TREASURY } = process.env;
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const buyer = privateKeyToAccount(BUYER_KEY);
const stranger = privateKeyToAccount('0x' + '11'.repeat(32));
const wal = createWalletClient({ chain, transport: http(RPC_URL), account: buyer });
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const escAbi = parseAbi(['function open(bytes32,uint256,uint64) returns (uint256)', 'function sessionCount() view returns (uint256)']);
const send = async (address, abi, functionName, args) => {
  const hash = await wal.writeContract({ address, abi, functionName, args });
  const rc = await pub.waitForTransactionReceipt({ hash });
  assert.equal(rc.status, 'success', functionName);
};
const bal = (a) => pub.readContract({ address: USDC_ADDRESS, abi: usdcAbi, functionName: 'balanceOf', args: [a] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const U = 1_000_000n;
const RATE = 830_000; // 0.69 × 1.20 = 0.828 → rounded up to 0.83 USDC/h
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtterlyTestKeyOtterlyTestKeyOtterly agent@otterly';

const { srv, pods } = await fakeRunpod(9999);
const proc = spawn('node', ['index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, RUNPOD_API_KEY: 'test-key', RUNPOD_API: 'http://127.0.0.1:9999/v2', CHAIN_ID: '31337', PORT: '8787', TICK_SECONDS: '2', ALLOWED_ORIGINS: '*', OPERATOR_PRIVATE_KEY, ESCROW_ADDRESS, RPC_URL },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const API = 'http://127.0.0.1:8787';
const get = async (p) => { const r = await fetch(API + p); return [r.status, await r.json()]; };
const post = async (p, b) => { const r = await fetch(API + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
const podFor = (id) => [...pods.values()].find((p) => p.name === `otterly-31337-s${id}`);

let ok = false;
try {
  for (let i = 0; i < 40; i++) { try { const [c] = await get('/health'); if (c === 200) break; } catch {} await sleep(250); }
  const [hc, health] = await get('/health');
  assert.equal(hc, 200);
  assert.equal(health.escrow.toLowerCase(), ESCROW_ADDRESS.toLowerCase());
  console.log('✓ health');

  const [, g] = await get('/gpus');
  const by = Object.fromEntries(g.gpus.map((x) => [x.key, x]));
  assert.equal(by.RTX4090.pricePerHour, 0.83);
  assert.equal(by['A100-80GB'].pricePerHour, 1.97); // cheapest A100 in stock, 1.64 × 1.2 = 1.968 → 1.97
  assert.equal(by.H100.inStock, false);
  console.log('✓ gpu prices with 20% margin, out-of-stock shown');

  await send(USDC_ADDRESS, usdcAbi, 'mint', [buyer.address, 100n * U]);
  await send(USDC_ADDRESS, usdcAbi, 'approve', [ESCROW_ADDRESS, 2n ** 255n]);
  const open = async () => {
    await send(ESCROW_ADDRESS, escAbi, 'open', [stringToHex('RTX4090', { size: 32 }), 10n * U, 1n]);
    return Number(await pub.readContract({ address: ESCROW_ADDRESS, abi: escAbi, functionName: 'sessionCount' })) - 1;
  };
  const startBody = async (id, signer = buyer, signedKey = KEY) => ({
    publicKey: KEY,
    signature: await signer.signMessage({ message: startMessage(id, 31337, setupHash(signedKey, '')) }),
  });

  // --- session A: start, run 10 minutes, buyer stops ---
  const a = await open();
  let [c, r] = await post(`/sessions/${a}/start`, await startBody(a, stranger));
  assert.equal(c, 401);
  [c, r] = await post(`/sessions/${a}/start`, await startBody(a, buyer, 'ssh-ed25519 AAAAdifferentkeyAAAAAAAAAAAA'));
  assert.equal(c, 401, 'signature must cover the SSH key');
  console.log('✓ start rejects wrong signer and swapped key');

  [c, r] = await post(`/sessions/${a}/start`, await startBody(a));
  assert.equal(c, 201, JSON.stringify(r));
  const pa = podFor(a);
  assert.ok(pa, 'pod created');
  assert.equal(pa.body.gpu.id, 'NVIDIA GeForce RTX 4090');
  assert.equal(pa.env.PUBLIC_KEY, KEY);
  assert.equal(Number(pa.env.OTTERLY_RATE), RATE);
  const left = (Date.parse(pa.stopAt) - Date.now()) / 1000;
  assert.ok(left > 3500 && left <= 3610, `stopAt follows the 1h session, got ${left}s`);
  [c] = await post(`/sessions/${a}/start`, await startBody(a));
  assert.equal(c, 200, 'starting twice returns the same pod');
  assert.equal([...pods.values()].length, 1);
  console.log('✓ pod created with buyer key, locked rate and stopAt');

  pa.status = 'RUNNING';
  pa.startedAt = new Date(Date.now() - 600_000).toISOString();
  [, r] = await get(`/sessions/${a}`);
  assert.equal(r.pod.status, 'RUNNING');
  assert.ok(Number(r.used) >= 138_334 && Number(r.used) < 140_000, `used so far ${r.used}`);

  const tBefore = await bal(TREASURY);
  const bBefore = await bal(buyer.address);
  [c, r] = await post(`/sessions/${a}/stop`, { signature: await stranger.signMessage({ message: stopMessage(a, 31337) }) });
  assert.equal(c, 401);
  [c, r] = await post(`/sessions/${a}/stop`, { signature: await buyer.signMessage({ message: stopMessage(a, 31337) }) });
  assert.equal(c, 200, JSON.stringify(r));
  assert.equal(r.status, 'Settled');
  const paid = (await bal(TREASURY)) - tBefore;
  const back = (await bal(buyer.address)) - bBefore;
  assert.ok(paid >= 138_334n && paid < 140_000n, `treasury got ${paid}`);
  assert.equal(paid + back, 10n * U);
  assert.equal(podFor(a), undefined, 'pod terminated');
  console.log(`✓ buyer stop: charged ${paid} micro-USDC for 10 min, refunded ${back}`);

  // --- session B: never started, buyer stops for a full refund ---
  const b = await open();
  const b0 = await bal(buyer.address);
  [c, r] = await post(`/sessions/${b}/stop`, { signature: await buyer.signMessage({ message: stopMessage(b, 31337) }) });
  assert.equal(c, 200);
  assert.equal(r.used, '0');
  assert.equal((await bal(buyer.address)) - b0, 10n * U);
  console.log('✓ unstarted session refunded in full');

  // --- session C: time runs out, the server settles on its own ---
  const cId = await open();
  [c] = await post(`/sessions/${cId}/start`, await startBody(cId));
  assert.equal(c, 201);
  const pc = podFor(cId);
  pc.status = 'RUNNING';
  pc.startedAt = new Date(Date.now() - 120_000).toISOString();
  pc.stopAt = new Date(Date.now() - 10_000).toISOString(); // RunPod stopped it 10 s ago
  const t0 = await bal(TREASURY);
  for (let i = 0; i < 30; i++) { [, r] = await get(`/sessions/${cId}`); if (r.status === 'Settled') break; await sleep(500); }
  assert.equal(r.status, 'Settled', 'server settled by itself');
  const paidC = (await bal(TREASURY)) - t0;
  assert.ok(paidC >= 25_000n && paidC <= 26_000n, `charged up to stopAt only, got ${paidC}`);
  console.log(`✓ auto-settle when time is up: charged ${paidC} for 110 s`);

  [c, r] = await post(`/sessions/${a}/start`, await startBody(a));
  assert.equal(c, 409);
  [c] = await get('/sessions/999');
  assert.equal(c, 404);
  console.log('✓ settled sessions cannot restart; unknown id 404');
  ok = true;
} finally {
  proc.kill();
  srv.close();
}
console.log(ok ? '\nALL COMPUTE SERVER TESTS PASSED' : '\nFAILED');
process.exit(ok ? 0 : 1);
