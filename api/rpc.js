// Read-only JSON-RPC relay to Base mainnet.
// Browsers can't always call the public RPC directly, so the site reads through here.
// Only read methods are forwarded; anything that would send a transaction is refused.
const UPSTREAM = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

const ALLOWED = new Set([
  'eth_chainId', 'eth_blockNumber', 'eth_call', 'eth_getBalance', 'eth_getCode',
  'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockByNumber',
  'eth_getLogs', 'eth_gasPrice', 'eth_estimateGas', 'net_version',
]);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'bad json' }); }
  }
  const calls = Array.isArray(body) ? body : [body];
  if (!calls.length || calls.length > 50) return res.status(400).json({ error: 'bad batch' });
  for (const c of calls) {
    if (!c || !ALLOWED.has(c.method)) {
      return res.status(403).json({ jsonrpc: '2.0', id: c && c.id, error: { code: -32601, message: 'method not allowed' } });
    }
  }

  try {
    const r = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    return res.status(r.status).send(text);
  } catch (e) {
    return res.status(502).json({ error: 'upstream unreachable' });
  }
};
