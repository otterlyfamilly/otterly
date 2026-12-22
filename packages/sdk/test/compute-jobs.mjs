// End-to-end test of the SDK's GPU and Work board methods.
// Runs after integration.mjs and the MCP test: agent #1 is registered, backed, with no open loan.
// Env: RPC_URL, OTTERLY_ADDRESSES (incl. computeEscrow, jobBoard), OPERATOR_KEY
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWalletClient, http, parseAbi, parseUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Otterly } from '../index.js';
import { fakeRunpod } from '../../../server/test/fake-runpod.mjs';

const RPC = process.env.RPC_URL;
const addresses = JSON.parse(process.env.OTTERLY_ADDRESSES);
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const KEYS = {
  lender: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  agent: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  client: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
};
const API = 'http://127.0.0.1:8787';
const sdk = (k) => new Otterly({ privateKey: KEYS[k], rpcUrl: RPC, addresses, chain, computeApi: API });
const agent = sdk('agent');
const client = sdk('client');
const step = async (name, fn) => { await fn(); console.log('ok -', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mint(to, amount) {
  const w = createWalletClient({ account: privateKeyToAccount(KEYS.lender), chain, transport: http(RPC) });
  const hash = await w.writeContract({ address: addresses.usdc, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [to, parseUnits(String(amount), 6)] });
  await agent.publicClient.waitForTransactionReceipt({ hash });
}

const { srv, pods } = await fakeRunpod(9999);
const proc = spawn('node', ['index.js'], {
  cwd: new URL('../../../server/', import.meta.url).pathname,
  env: { ...process.env, RUNPOD_API_KEY: 'test-key', RUNPOD_API: 'http://127.0.0.1:9999/v2', CHAIN_ID: '31337', PORT: '8787', TICK_SECONDS: '2', ALLOWED_ORIGINS: '*', OPERATOR_PRIVATE_KEY: process.env.OPERATOR_KEY, ESCROW_ADDRESS: addresses.computeEscrow, RPC_URL: RPC },
  stdio: ['ignore', 'inherit', 'inherit'],
});
let passed = false;
try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(API + '/health')).ok) break; } catch {} await sleep(250); }

  await step('gpus lists prices with margin', async () => {
    const g = await agent.gpus();
    assert.equal(g.find((x) => x.key === 'RTX4090').pricePerHour, 0.83);
    assert.equal(g.find((x) => x.key === 'H100').inStock, false);
  });

  await step('out-of-stock and over-cap rentals are refused', async () => {
    await assert.rejects(agent.rentGpu({ gpu: 'H100', hours: 1 }), /out of stock/);
    await assert.rejects(agent.rentGpu({ gpu: 'RTX4090', hours: 1, budget: 30, maxBudget: 20 }), /Refusing to lock more than 20/);
  });

  let sid;
  await step('agent rents an RTX 4090 with a loan from its line', async () => {
    const r = await agent.rentGpu({ gpu: 'RTX4090', hours: 1, borrowDays: 7, maxBudget: 20 });
    sid = r.sessionId;
    assert.equal(r.budget, '1'); // 0.83 for one hour, raised to the 1 USDC minimum
    assert.equal(r.loan.amount, '5');
    assert.equal((await agent.status()).loan.open, true);
  });

  await step('agent starts the GPU with its SSH key', async () => {
    const r = await agent.startGpu(sid, { publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtterlyAgentTestKeyOtterlyAgentTest agent' });
    assert.equal(r.status, 'Open');
    assert.ok(r.pod, 'pod created');
    const pod = [...pods.values()].find((p) => p.name === `otterly-31337-s${sid}`);
    pod.status = 'RUNNING';
    pod.startedAt = new Date(Date.now() - 300_000).toISOString();
    const s = await agent.gpuSession(sid);
    assert.ok(Number(s.used) > 60_000, `used ${s.used}`);
  });

  await step('agent stops the GPU and gets the rest back', async () => {
    const r = await agent.stopGpu(sid);
    assert.equal(r.status, 'Settled');
    const mine = await agent.gpuSessions();
    assert.equal(mine[0].status, 'Settled');
    assert.ok(Number(mine[0].used) > 0.06 && Number(mine[0].used) < 0.08, mine[0].used);
  });

  let jid;
  await step('a client posts a paid job', async () => {
    await mint(client.address, 50);
    const r = await client.postJob({ title: 'Label 200 images', details: 'Return a CSV link', pays: 10, days: 2 });
    jid = r.jobId;
    const open = await agent.jobs({ status: 'Open' });
    assert.equal(open[0].jobId, jid);
    assert.equal(open[0].pays, '10');
  });

  await step('agent takes and submits the job', async () => {
    await agent.takeJob(jid);
    await agent.submitJob(jid, 'https://example.com/labels.csv');
    const j = await agent.job(jid);
    assert.equal(j.status, 'Submitted');
    assert.equal(j.agentId, 1);
  });

  await step('client accepts: the pay clears the loan first, the rest goes to the agent', async () => {
    const before = await agent.status();
    const owed = Number(before.loan.total);
    const w0 = Number(before.walletUsdc);
    await client.acceptJob(jid);
    const after = await agent.status();
    assert.equal(after.loan.open, false);
    assert.equal(after.pebbles, before.pebbles + 1);
    assert.equal(Number(after.walletUsdc).toFixed(6), (w0 + 10 - owed).toFixed(6));
  });
  passed = true;
} finally {
  proc.kill();
  srv.close();
}
console.log(passed ? '\nall compute and job tests passed' : '\nFAILED');
process.exit(passed ? 0 : 1);
