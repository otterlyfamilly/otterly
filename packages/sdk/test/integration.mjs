// End-to-end test against a local chain (anvil) with the Otterly contracts deployed.
// Env: RPC_URL, OTTERLY_ADDRESSES (JSON: usdc, registry, pool, creditManager)
import assert from 'node:assert/strict';
import { createWalletClient, http, parseAbi, parseUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Otterly } from '../index.js';

const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const addresses = JSON.parse(process.env.OTTERLY_ADDRESSES);
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

const KEYS = {
  lender: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  owner: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  agent: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  backer: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
};
const sdk = (k) => new Otterly({ privateKey: KEYS[k], rpcUrl: RPC, addresses, chain });

async function mint(to, amount) {
  const w = createWalletClient({ account: privateKeyToAccount(KEYS.lender), chain, transport: http(RPC) });
  const hash = await w.writeContract({ address: addresses.usdc, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [to, parseUnits(String(amount), 6)] });
  await sdk('lender').publicClient.waitForTransactionReceipt({ hash });
}

const step = async (name, fn) => { await fn(); console.log('ok -', name); };

const lender = sdk('lender'), owner = sdk('owner'), agent = sdk('agent'), backer = sdk('backer');
const reader = new Otterly({ rpcUrl: RPC, addresses, chain });

await step('agent is not registered yet', async () => {
  assert.equal(await agent.agentId(), 0);
  await assert.rejects(agent.status(), /not a registered Otterly agent/);
});

let id;
await step('owner registers the agent wallet', async () => {
  const r = await owner.register(agent.address, 7);
  id = r.agentId;
  assert.equal(id, 1);
  assert.equal(await agent.agentId(), 1);
});

await step('lender deposits into the pool', async () => {
  await lender.deposit(1000);
  const p = await reader.pool();
  assert.equal(p.totalAssets, '1000');
});

await step('no backer means no line', async () => {
  assert.equal((await reader.status(id)).line, '0');
});

await step('backer stakes for the agent', async () => {
  await mint(backer.address, 100);
  await backer.back(id, 50);
  const s = await reader.status(id);
  assert.equal(s.backing.staked, '50');
  assert.equal(s.line, '5');
});

await step('quote matches 1% per 30 days', async () => {
  const q = await reader.quote(300, 30);
  assert.equal(q.fee, '3');
});

await step('agent cannot borrow above its line or a safety cap', async () => {
  await assert.rejects(agent.borrow(10, 7), /Line is 5/);
  await assert.rejects(agent.borrow(5, 7, { maxAmount: 1 }), /Refusing/);
});

await step('agent borrows 5 USDC for 7 days', async () => {
  const r = await agent.borrow(5, 7);
  assert.equal(r.amount, '5');
  const s = await agent.status();
  assert.equal(s.loan.open, true);
  assert.equal(s.loan.principal, '5');
  assert.equal(s.walletUsdc, '5');
});

await step('agent repays and its line grows', async () => {
  await mint(agent.address, 1); // cover the fee
  const r = await agent.repay();
  assert.ok(Number(r.paid) > 5);
  const s = await agent.status();
  assert.equal(s.loan.open, false);
  assert.equal(s.pebbles, 1);
  assert.equal(s.tierCap, '10');
  assert.ok(s.score > 0);
});

await step('board lists the agent', async () => {
  const rows = await reader.agents();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pebbles, 1);
});

await step('lender earned yield and can withdraw part', async () => {
  const before = Number((await lender.pool()).myDeposit);
  assert.ok(before > 1000);
  await lender.withdraw(100);
  const after = Number((await lender.pool()).myDeposit);
  assert.ok(before - after > 99.99 && before - after < 100.01, `withdrew ${before - after}`);
});

console.log('\nall SDK integration tests passed');
