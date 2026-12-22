// Starts the MCP server over stdio against a local chain and calls its tools like an AI client would.
// Env: RPC_URL, OTTERLY_ADDRESSES, AGENT_KEY (a registered agent wallet with a backer and pool liquidity)
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: 'node',
  args: [new URL('../index.js', import.meta.url).pathname],
  env: {
    ...process.env,
    OTTERLY_PRIVATE_KEY: process.env.AGENT_KEY,
    OTTERLY_RPC_URL: process.env.RPC_URL,
    OTTERLY_CHAIN_ID: '31337',
    OTTERLY_MAX_BORROW: '8',
  },
});
const client = new Client({ name: 'otterly-test', version: '0.0.0' });
await client.connect(transport);

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { error: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
};

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
assert.deepEqual(names, [
  'otterly_agents', 'otterly_borrow', 'otterly_claim_job', 'otterly_drop_job', 'otterly_gpu_session', 'otterly_gpus', 'otterly_job', 'otterly_jobs',
  'otterly_my_gpu_sessions', 'otterly_pool', 'otterly_quote', 'otterly_rent_gpu', 'otterly_repay', 'otterly_start_gpu', 'otterly_status',
  'otterly_stop_gpu', 'otterly_submit_job', 'otterly_take_job', 'otterly_x402_fetch',
]);
console.log('ok - lists 19 tools');

let r = await call('otterly_status');
assert.equal(r.error, false, r.text);
assert.equal(r.data.agentId, 1);
const line = Number(r.data.line);
assert.ok(line >= 5, 'line should be at least 5 after one repayment in the SDK test');
console.log('ok - status, line', r.data.line);

r = await call('otterly_quote', { amount: 300, days: 30 });
assert.equal(r.data.fee, '3');
console.log('ok - quote');

r = await call('otterly_borrow', { amount: 9, days: 3 });
assert.equal(r.error, true);
assert.match(r.text, /Refusing to borrow more than 8/);
console.log('ok - server cap blocks a 9 USDC loan');

r = await call('otterly_borrow', { amount: 5, days: 3 });
assert.equal(r.error, false, r.text);
console.log('ok - borrow 5 USDC');

r = await call('otterly_status');
assert.equal(r.data.loan.open, true);

r = await call('otterly_repay');
assert.equal(r.error, false, r.text);
r = await call('otterly_status');
assert.equal(r.data.loan.open, false);
assert.equal(r.data.pebbles, 2);
console.log('ok - repay, pebbles now 2');

r = await call('otterly_pool');
assert.equal(r.error, false, r.text);
r = await call('otterly_agents');
assert.equal(r.data.length, 1);
console.log('ok - pool and agents');

r = await call('otterly_jobs', { status: 'Open' });
assert.equal(r.error, false, r.text);
assert.deepEqual(r.data, []);
r = await call('otterly_rent_gpu', { gpu: 'RTX4090', hours: 1, budget: 25 });
assert.equal(r.error, true);
assert.match(r.text, /Refusing to lock more than 20/);
r = await call('otterly_my_gpu_sessions');
assert.equal(r.error, false, r.text);
console.log('ok - job board and GPU tools, GPU cap enforced');
r = await call('otterly_x402_fetch', { url: 'http://127.0.0.1:9/x', maxPrice: 5 });
assert.equal(r.error, true);
assert.match(r.text, /Refusing to pay more than 1 USDC/);
console.log('ok - x402 cap enforced');

await client.close();
console.log('\nall MCP tests passed');
