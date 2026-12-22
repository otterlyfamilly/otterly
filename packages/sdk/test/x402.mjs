// End-to-end x402 test: an agent pays another agent's paid API in USDC (EIP-3009) on a local chain.
// Env: RPC_URL, X402_USDC (MockUSDC3009 address)
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWalletClient, http as httpT, parseAbi, parseUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Otterly } from '../index.js';

const RPC = process.env.RPC_URL;
const USDC = process.env.X402_USDC;
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const SELLER = '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e'; // anvil #6
const BUYER = '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356'; // anvil #7
const seller = new Otterly({ privateKey: SELLER, rpcUrl: RPC, chain, addresses: { usdc: USDC } });
const buyer = new Otterly({ privateKey: BUYER, rpcUrl: RPC, chain, addresses: { usdc: USDC } });
const erc = parseAbi(['function mint(address,uint256)', 'function balanceOf(address) view returns (uint256)']);
const bal = (a) => buyer.publicClient.readContract({ address: USDC, abi: erc, functionName: 'balanceOf', args: [a] });
const step = async (name, fn) => { await fn(); console.log('ok -', name); };

const w = createWalletClient({ account: privateKeyToAccount(BUYER), chain, transport: httpT(RPC) });
await buyer.publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: USDC, abi: erc, functionName: 'mint', args: [buyer.address, parseUnits('2', 6)] }) });

// The seller's paid API: 0.05 USDC per call
const pay = seller.paywall({ price: '0.05', description: 'Summarize a page' });
let lastSignature = null;
const srv = http.createServer(async (req, res) => {
  const r = await pay.check(req.headers, { url: 'http://127.0.0.1:8402/summarize' });
  if (!r.ok) { res.writeHead(402, r.headers); return res.end(JSON.stringify(r.body)); }
  lastSignature = req.headers['payment-signature'];
  const s = await r.settle();
  res.writeHead(200, { 'Content-Type': 'application/json', 'PAYMENT-RESPONSE': s.header });
  res.end(JSON.stringify({ summary: 'otters hold hands while they sleep', payer: r.payer }));
});
await new Promise((ok) => srv.listen(8402, ok));
const URL_ = 'http://127.0.0.1:8402/summarize';

try {
  await step('unpaid request gets a v2 PAYMENT-REQUIRED challenge', async () => {
    const res = await fetch(URL_);
    assert.equal(res.status, 402);
    const pr = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
    assert.equal(pr.x402Version, 2);
    assert.equal(pr.accepts[0].network, 'eip155:31337');
    assert.equal(pr.accepts[0].amount, '50000');
  });

  await step('buyer refuses when the price is above maxPrice', async () => {
    await assert.rejects(buyer.x402Fetch(URL_, {}, { maxPrice: '0.01' }), /above maxPrice/);
    await assert.rejects(buyer.x402Fetch(URL_, {}), /Pass maxPrice/);
  });

  await step('buyer pays 0.05 USDC and gets the response', async () => {
    const b0 = await bal(buyer.address);
    const s0 = await bal(seller.address);
    const { response, paid } = await buyer.x402Fetch(URL_, {}, { maxPrice: '0.10' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.summary, /otters/);
    assert.equal(paid.amount, '0.05');
    assert.equal(paid.settlement.success, true);
    assert.equal(b0 - (await bal(buyer.address)), 50000n);
    assert.equal((await bal(seller.address)) - s0, 50000n);
  });

  await step('replaying the same payment is rejected', async () => {
    const res = await fetch(URL_, { headers: { 'PAYMENT-SIGNATURE': lastSignature } });
    assert.equal(res.status, 402);
    const pr = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
    assert.equal(pr.error, 'invalid_exact_evm_payload_authorization_nonce_used');
  });

  await step('a tampered payment (wrong amount) is rejected', async () => {
    const p = JSON.parse(Buffer.from(lastSignature, 'base64').toString());
    p.payload.authorization.value = '1';
    const res = await fetch(URL_, { headers: { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(p)).toString('base64') } });
    assert.equal(res.status, 402);
  });
  console.log('\nall x402 tests passed');
} finally {
  srv.close();
}
