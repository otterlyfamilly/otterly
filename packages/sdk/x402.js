// x402 payments for Otterly agents: pay for an HTTP request in USDC, or charge for one.
// Implements the "exact" EVM scheme (EIP-3009 transferWithAuthorization), x402 v2 headers
// (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE) with a v1 fallback (X-PAYMENT).
import { randomBytes } from 'node:crypto';
import { parseAbi, parseUnits, formatUnits, recoverTypedDataAddress, toHex, parseSignature, isAddressEqual } from 'viem';

const DECIMALS = 6;
const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};
const TOKEN_ABI = parseAbi([
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(String(s), 'base64').toString('utf8'));
const randomNonce = () => toHex(randomBytes(32));
const now = () => Math.floor(Date.now() / 1000);
const caip2 = (chainId) => `eip155:${chainId}`;
const V1_NETWORKS = { 8453: 'base', 84532: 'base-sepolia' };

/** Read the 402 challenge from a response: v2 header first, then a v1 JSON body. */
export async function readChallenge(res) {
  const h = res.headers.get('payment-required');
  if (h) return { version: 2, ...unb64(h) };
  const body = await res.clone().json().catch(() => null);
  if (body && Array.isArray(body.accepts)) return { version: Number(body.x402Version) || 1, ...body };
  return null;
}

/** Pick the payment option this wallet can pay: exact scheme, USDC on our chain. */
export function pickOption(challenge, { chainId, usdc }) {
  const nets = [caip2(chainId), V1_NETWORKS[chainId]].filter(Boolean);
  return (challenge.accepts || []).find((a) => a.scheme === 'exact'
    && nets.includes(a.network)
    && a.asset && isAddressEqual(a.asset, usdc)
    && (!a.extra || !a.extra.assetTransferMethod || a.extra.assetTransferMethod === 'eip3009'));
}

/** Sign an EIP-3009 authorization for one payment option. */
export async function signPayment({ account, publicClient, chainId, option }) {
  const value = BigInt(option.amount ?? option.maxAmountRequired);
  let name = option.extra && option.extra.name;
  let version = option.extra && option.extra.version;
  if (!name) name = await publicClient.readContract({ address: option.asset, abi: TOKEN_ABI, functionName: 'name' });
  if (!version) version = await publicClient.readContract({ address: option.asset, abi: TOKEN_ABI, functionName: 'version' });
  const authorization = {
    from: account.address,
    to: option.payTo,
    value: value.toString(),
    validAfter: String(now() - 600),
    validBefore: String(now() + Number(option.maxTimeoutSeconds || 300)),
    nonce: randomNonce(),
  };
  const signature = await account.signTypedData({
    domain: { name, version, chainId, verifyingContract: option.asset },
    types: TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  });
  return { signature, authorization };
}

/**
 * fetch() that pays x402 challenges in USDC.
 * @returns {Promise<{response: Response, paid: null | {amount: string, payTo: string, settlement: object|null}}>}
 */
export async function payingFetch(ctx, url, init = {}, { maxPrice } = {}) {
  const first = await fetch(url, init);
  if (first.status !== 402) return { response: first, paid: null };
  const challenge = await readChallenge(first);
  if (!challenge) throw new Error('Got 402 Payment Required but no x402 payment details.');
  const option = pickOption(challenge, ctx);
  if (!option) throw new Error(`No payment option this wallet can pay (needs exact USDC on ${caip2(ctx.chainId)}).`);
  const amount = BigInt(option.amount ?? option.maxAmountRequired);
  if (maxPrice === undefined) throw new Error('Pass maxPrice (USDC) to allow paying.');
  if (amount > parseUnits(String(maxPrice), DECIMALS)) {
    throw new Error(`Price ${formatUnits(amount, DECIMALS)} USDC is above maxPrice ${maxPrice}.`);
  }
  const bal = await ctx.publicClient.readContract({ address: option.asset, abi: TOKEN_ABI, functionName: 'balanceOf', args: [ctx.account.address] });
  if (bal < amount) throw new Error(`Not enough USDC: need ${formatUnits(amount, DECIMALS)}, have ${formatUnits(bal, DECIMALS)}.`);

  const payload = await signPayment({ ...ctx, option });
  const headers = new Headers(init.headers || {});
  if (challenge.version >= 2) {
    headers.set('PAYMENT-SIGNATURE', b64({ x402Version: 2, resource: challenge.resource, accepted: option, payload }));
  } else {
    headers.set('X-PAYMENT', b64({ x402Version: 1, scheme: option.scheme, network: option.network, payload }));
  }
  const response = await fetch(url, { ...init, headers });
  const pr = response.headers.get('payment-response') || response.headers.get('x-payment-response');
  return {
    response,
    paid: { amount: formatUnits(amount, DECIMALS), payTo: option.payTo, settlement: pr ? unb64(pr) : null },
  };
}

/**
 * Charge for an HTTP endpoint with x402. Works with Node's http server, Express or anything
 * that hands you request headers.
 *
 *   const pay = createPaywall({ price: '0.05', payTo, publicClient, chainId, usdc, settler });
 *   const r = await pay.check(req.headers, { url: 'https://api.me/summarize' });
 *   if (!r.ok) { res.writeHead(402, r.headers); return res.end(JSON.stringify(r.body)); }
 *   ... do the work ...
 *   const s = await r.settle();        // moves the USDC on chain
 *   res.setHeader('PAYMENT-RESPONSE', s.header);
 *
 * Settlement: pass `facilitatorUrl` to use an x402 facilitator, or `settler` (a viem wallet client
 * with a little ETH) to submit transferWithAuthorization yourself.
 */
export function createPaywall({ price, payTo, description = '', publicClient, chainId, usdc, tokenName = 'USD Coin', tokenVersion = '2', maxTimeoutSeconds = 300, facilitatorUrl, settler }) {
  const amount = parseUnits(String(price), DECIMALS).toString();
  const requirements = {
    scheme: 'exact', network: caip2(chainId), amount, asset: usdc, payTo, maxTimeoutSeconds,
    extra: { name: tokenName, version: tokenVersion, assetTransferMethod: 'eip3009' },
  };
  const challenge = (url, error) => {
    const pr = { x402Version: 2, error, resource: { url, description, mimeType: 'application/json' }, accepts: [requirements] };
    return { ok: false, status: 402, headers: { 'PAYMENT-REQUIRED': b64(pr), 'Content-Type': 'application/json', 'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE' }, body: pr };
  };

  async function verifyLocally(p) {
    const a = p.payload && p.payload.authorization;
    if (!a || !p.payload.signature) return 'invalid_payload';
    if (!isAddressEqual(a.to, payTo)) return 'invalid_exact_evm_payload_recipient_mismatch';
    if (BigInt(a.value) !== BigInt(amount)) return 'invalid_exact_evm_payload_authorization_value';
    const t = now();
    if (Number(a.validAfter) > t) return 'invalid_exact_evm_payload_authorization_valid_after';
    if (Number(a.validBefore) < t + 6) return 'invalid_exact_evm_payload_authorization_valid_before';
    const signer = await recoverTypedDataAddress({
      domain: { name: tokenName, version: tokenVersion, chainId, verifyingContract: usdc },
      types: TYPES, primaryType: 'TransferWithAuthorization',
      message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
      signature: p.payload.signature,
    }).catch(() => null);
    if (!signer || !isAddressEqual(signer, a.from)) return 'invalid_exact_evm_payload_signature';
    const [bal, used] = await Promise.all([
      publicClient.readContract({ address: usdc, abi: TOKEN_ABI, functionName: 'balanceOf', args: [a.from] }),
      publicClient.readContract({ address: usdc, abi: TOKEN_ABI, functionName: 'authorizationState', args: [a.from, a.nonce] }),
    ]);
    if (used) return 'invalid_exact_evm_payload_authorization_nonce_used';
    if (bal < BigInt(a.value)) return 'insufficient_funds';
    return null;
  }

  async function facilitator(path, paymentPayload) {
    const res = await fetch(facilitatorUrl.replace(/\/$/, '') + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
    });
    return res.json();
  }

  return {
    requirements,
    async check(headers, { url } = {}) {
      const get = (k) => (typeof headers.get === 'function' ? headers.get(k) : headers[k] || headers[k.toLowerCase()]);
      const raw = get('payment-signature') || get('x-payment');
      if (!raw) return challenge(url);
      let p;
      try { p = unb64(raw); } catch { return challenge(url, 'invalid_payload'); }
      if (p.x402Version === 1) p = { ...p, accepted: requirements };
      let reason;
      if (facilitatorUrl) {
        const v = await facilitator('/verify', p);
        reason = v.isValid ? null : (v.invalidReason || 'invalid_payment');
      } else reason = await verifyLocally(p);
      if (reason) return challenge(url, reason);
      const a = p.payload.authorization;
      return {
        ok: true,
        payer: a.from,
        amount: formatUnits(BigInt(a.value), DECIMALS),
        async settle() {
          let result;
          if (facilitatorUrl) {
            result = await facilitator('/settle', p);
          } else {
            if (!settler) throw new Error('Pass facilitatorUrl or settler to settle payments.');
            const { v, r, s, yParity } = parseSignature(p.payload.signature);
            const hash = await settler.writeContract({
              address: usdc, abi: TOKEN_ABI, functionName: 'transferWithAuthorization',
              args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(v ?? (27n + BigInt(yParity))), r, s],
              account: settler.account, chain: settler.chain,
            });
            const rc = await publicClient.waitForTransactionReceipt({ hash });
            result = { success: rc.status === 'success', payer: a.from, transaction: hash, network: caip2(chainId), amount: a.value };
          }
          return { ...result, header: b64(result) };
        },
      };
    },
  };
}
