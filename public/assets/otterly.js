// Otterly on-chain layer: reads from Base mainnet and sends transactions
// through the visitor's own wallet. Every write is signed by the visitor.
import {
  createPublicClient, createWalletClient, custom, http, fallback, parseAbi, parseUnits, formatUnits, defineChain, isAddress,
  keccak256, stringToHex, hexToString, parseEventLogs,
} from 'https://cdn.jsdelivr.net/npm/viem@2.21.55/+esm';

const chain = defineChain({
  id: 8453,
  name: 'Base',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://mainnet.base.org'] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://base.blockscout.com' } },
});

const ADDR = {
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  registry: '0x9eA66739bbE3F543397cc5CbAACC48DE6306D774',
  pool: '0x3E7E80f1ff1B9175337e4012b1B72cBA6693F760',
  cm: '0xfE96F1b7249B74DEd980dD332fFc48E146fcF676',
};

// GPU compute. Both are filled in once ComputeEscrow is deployed and the compute server is live.
const COMPUTE = {
  escrow: '0x87940B58b315624cec62fa4546e950035BE04Ad2',
  api: 'https://otterly-production-a8a9faea.up.railway.app',
};
if (COMPUTE.escrow) ADDR.escrow = COMPUTE.escrow;

// Work board. Filled in once JobBoard is deployed.
const JOBS = '0x907F714a8c8F563312c551402BA5Ad8B49d2A58A';
if (JOBS) ADDR.jobs = JOBS;

const ABI = {
  usdc: parseAbi([
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
  ]),
  registry: parseAbi([
    'function agentCount() view returns (uint256)',
    'function agents(uint256) view returns (address owner, address wallet, uint256 erc8004Id, uint32 pebbles, uint32 late, uint32 defaults, uint128 totalRepaid)',
    'function agentOfWallet(address) view returns (uint256)',
    'function score(uint256) view returns (uint256)',
    'function register(address wallet, uint256 erc8004Id) returns (uint256)',
  ]),
  pool: parseAbi([
    'function totalAssets() view returns (uint256)',
    'function totalBorrowed() view returns (uint256)',
    'function liquidity() view returns (uint256)',
    'function sharesOf(address) view returns (uint256)',
    'function balanceOfAssets(address) view returns (uint256)',
    'function convertToShares(uint256) view returns (uint256)',
    'function deposit(uint256) returns (uint256)',
    'function withdraw(uint256) returns (uint256)',
  ]),
  cm: parseAbi([
    'function lineOf(uint256) view returns (uint256)',
    'function tierCapOf(uint256) view returns (uint256)',
    'function quoteFee(uint256,uint256) view returns (uint256)',
    'function loans(uint256) view returns (uint128 principal, uint128 fee, uint64 start, uint64 due, bool open)',
    'function backing(uint256) view returns (address backer, uint256 amount, uint256 locked)',
    'function paused() view returns (bool)',
    'function borrow(uint256 agentId, uint256 amount, uint256 days_)',
    'function repay(uint256 agentId)',
    'function back(uint256 agentId, uint256 amount)',
    'function unback(uint256 agentId, uint256 amount)',
    'function owner() view returns (address)',
    'function treasury() view returns (address)',
  ]),
};

ABI.escrow = parseAbi([
  'function sessionCount() view returns (uint256)',
  'function sessions(uint256) view returns ((address buyer, uint96 budget, bytes32 gpu, uint64 openedAt, uint64 deadline, uint96 used, uint8 status))',
  'function open(bytes32 gpu, uint256 budget, uint64 hours_) returns (uint256)',
  'function refund(uint256 id)',
  'function operator() view returns (address)',
  'event SessionOpened(uint256 indexed id, address indexed buyer, bytes32 indexed gpu, uint256 budget, uint64 deadline)',
]);

ABI.jobs = parseAbi([
  'function jobCount() view returns (uint256)',
  'function jobs(uint256) view returns ((address client, uint96 budget, uint64 deadline, uint64 submittedAt, uint32 agentId, uint16 minScore, uint8 status, string title, string details, string result))',
  'function reviewWindow() view returns (uint64)',
  'function post(string title, string details, uint256 budget, uint64 deadline, uint16 minScore) returns (uint256)',
  'function cancel(uint256 id)',
  'function accept(uint256 id)',
  'function dispute(uint256 id)',
  'function take(uint256 id, uint256 agentId)',
  'function drop(uint256 id)',
  'function submit(uint256 id, string result)',
  'function claim(uint256 id)',
  'function resolve(uint256 id, uint256 agentBps)',
  'event JobPosted(uint256 indexed id, address indexed client, uint256 budget, uint64 deadline, uint16 minScore, string title)',
]);

const PUBLIC_RPC = 'https://mainnet.base.org';
// Reads go through the site's relay first (no browser limits), then the public RPC.
// Once a wallet is connected, its own connection is tried first.
let pub = createPublicClient({ chain, transport: fallback([http('/api/rpc'), http(PUBLIC_RPC)]) });
const read = (c, fn, args = []) => pub.readContract({ address: ADDR[c], abi: ABI[c], functionName: fn, args });

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const usd = (v) => Number(formatUnits(v, 6)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const toUnits = (s) => parseUnits(String(s || '0').trim() || '0', 6);
const errText = (e) => (e && e.shortMessage) || String((e && e.message) || e).split('\n')[0].slice(0, 160);
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
const txLink = (h) => `<a href="${chain.blockExplorers.default.url}/tx/${h}" target="_blank" rel="noopener">view transaction</a>`;
const set = (key, html) => $$(`[data-v="${key}"]`).forEach((el) => { el.innerHTML = html; });

// ---------- wallet ----------
let account = null;
let wallet = null;

function say(msg, kind = '') {
  $$('[data-msg]').forEach((el) => { el.innerHTML = msg; el.dataset.kind = kind; });
}

async function ensureChain() {
  const hex = '0x' + chain.id.toString(16);
  try {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] });
  } catch (e) {
    if (e && (e.code === 4902 || /Unrecognized|not added/i.test(e.message || ''))) {
      await window.ethereum.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: hex, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [chain.blockExplorers.default.url] }],
      });
    } else throw e;
  }
}

// Connecting needs a signed sign-in message. The sign-in lasts 24 hours on this browser.
const SESSION_KEY = 'otterly:signin';
const DAY = 24 * 60 * 60 * 1000;
const signinMsg = (addr, issued, expires) => `Sign in to Otterly\n\nWallet: ${addr}\nChain: ${chain.id}\nIssued: ${new Date(issued).toISOString()}\nExpires: ${new Date(expires).toISOString()}\n\nThis only proves you own this wallet. It sends no transaction and costs no gas`;

function loadSignin() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (s && s.address && s.expires > Date.now()) return s;
  } catch (e) { /* storage blocked */ }
  return null;
}
function saveSignin(s) { try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) { /* storage blocked */ } }
function clearSignin() { try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* storage blocked */ } }

function useAccount(addr) {
  account = addr;
  wallet = createWalletClient({ account, chain, transport: custom(window.ethereum) });
  pub = createPublicClient({ chain, transport: fallback([custom(window.ethereum), http('/api/rpc'), http(PUBLIC_RPC)]) });
  set('account', short(account));
  $$('[data-connect]').forEach((b) => { b.textContent = 'Connected · ' + short(account); b.title = 'Tap to disconnect'; });
  document.dispatchEvent(new CustomEvent('otterly:connected'));
  return account;
}

function disconnect() {
  account = null;
  wallet = null;
  clearSignin();
  pub = createPublicClient({ chain, transport: fallback([http('/api/rpc'), http(PUBLIC_RPC)]) });
  set('account', '—');
  $$('[data-connect]').forEach((b) => { b.textContent = 'Connect wallet'; b.removeAttribute('title'); });
  say('Wallet disconnected');
}

async function connect() {
  if (!window.ethereum) { say('No wallet found. Open this page in a wallet browser or install a browser wallet', 'err'); return null; }
  const accs = await window.ethereum.request({ method: 'eth_requestAccounts' });
  const addr = accs[0];
  await ensureChain();
  const prev = loadSignin();
  if (!prev || prev.address.toLowerCase() !== addr.toLowerCase()) {
    say('Sign the sign-in message in your wallet (no gas)…');
    const issued = Date.now();
    const expires = issued + DAY;
    const signer = createWalletClient({ account: addr, chain, transport: custom(window.ethereum) });
    const signature = await signer.signMessage({ account: addr, message: signinMsg(addr, issued, expires) });
    saveSignin({ address: addr, issued, expires, signature });
    say('Signed in for 24 hours', 'ok');
  }
  return useAccount(addr);
}

// Bring back a sign-in from the last 24 hours without any wallet pop-up.
async function restore() {
  const s = loadSignin();
  if (!s || !window.ethereum) { if (!s) clearSignin(); return; }
  try {
    const accs = await window.ethereum.request({ method: 'eth_accounts' });
    if (accs[0] && accs[0].toLowerCase() === s.address.toLowerCase()) useAccount(accs[0]);
  } catch (e) { /* stay signed out */ }
}

async function needWallet() {
  if (!account) await connect();
  if (!account) throw new Error('Connect a wallet first');
}

async function send(c, fn, args, label) {
  await needWallet();
  say(`${label}: confirm in your wallet…`);
  const hash = await wallet.writeContract({ address: ADDR[c], abi: ABI[c], functionName: fn, args, account, chain });
  say(`${label}: waiting for the chain… ${txLink(hash)}`);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${label} failed. ${txLink(hash)}`);
  say(`${label}: done. ${txLink(hash)}`, 'ok');
  return rc;
}

async function approveIfNeeded(spender, amount) {
  const have = await read('usdc', 'allowance', [account, ADDR[spender]]);
  if (have >= amount) return;
  await send('usdc', 'approve', [ADDR[spender], amount], 'Approve USDC');
}

function guard(fn) {
  return async (ev) => {
    if (ev) ev.preventDefault();
    const btn = ev && ev.submitter ? ev.submitter : (ev && ev.currentTarget && ev.currentTarget.tagName === 'BUTTON' ? ev.currentTarget : null);
    if (btn) btn.disabled = true;
    try { await fn(); } catch (e) { say(errText(e), 'err'); }
    finally { if (btn) btn.disabled = false; }
  };
}

// ---------- shared reads ----------
async function agentStats() {
  const n = Number(await read('registry', 'agentCount'));
  const ids = Array.from({ length: Math.min(n, 200) }, (_, i) => BigInt(i + 1));
  const rows = await Promise.all(ids.map(async (id) => {
    const [a, score, line, loan] = await Promise.all([
      read('registry', 'agents', [id]), read('registry', 'score', [id]), read('cm', 'lineOf', [id]), read('cm', 'loans', [id]),
    ]);
    const back = await read('cm', 'backing', [id]).catch(() => null);
    return { id, a, score, line, loan, back };
  }));
  return { n, rows };
}

// ---------- pages ----------
async function pageHome() {
  try {
    const [{ n, rows }, liq] = await Promise.all([agentStats(), read('pool', 'liquidity')]);
    let repaid = 0n, loans = 0;
    for (const r of rows) { repaid += r.a[6]; loans += Number(r.a[3]) + Number(r.a[4]); }
    set('stat-repaid', usd(repaid));
    set('stat-loans', String(loans));
    set('stat-agents', String(n));
    set('stat-free', usd(liq));
  } catch (e) { /* keep the dashes */ }
}

async function pageApp() {
  const box = $('[data-agent-box]');
  async function refresh() {
    if (!account) return;
    const [bal, id] = await Promise.all([read('usdc', 'balanceOf', [account]), read('registry', 'agentOfWallet', [account])]);
    $('[data-pre-connect]').hidden = true;
    set('balance', usd(bal) + ' USDC');
    if (id === 0n) {
      box.hidden = true;
      $('[data-no-agent]').hidden = false;
      set('line', '—'); set('borrowed', '—'); set('score', '—');
      return;
    }
    $('[data-no-agent]').hidden = true;
    box.hidden = false;
    box.dataset.id = id.toString();
    const [line, cap, loan, a, score, b] = await Promise.all([
      read('cm', 'lineOf', [id]), read('cm', 'tierCapOf', [id]), read('cm', 'loans', [id]),
      read('registry', 'agents', [id]), read('registry', 'score', [id]), read('cm', 'backing', [id]),
    ]);
    set('agent-id', '#' + id);
    set('line', usd(line)); set('cap', usd(cap)); set('score', String(score)); set('pebbles', String(a[3]));
    set('stake', usd(b[1]));
    const open = loan[4];
    set('borrowed', open ? usd(loan[0]) : '0.00');
    $('[data-loan]').hidden = !open;
    $('[data-borrow-form]').hidden = open;
    if (open) {
      set('loan-principal', usd(loan[0]) + ' USDC');
      set('loan-fee', usd(loan[1]) + ' USDC');
      set('loan-total', usd(loan[0] + loan[1]) + ' USDC');
      set('loan-due', new Date(Number(loan[3]) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    }
  }
  async function quote() {
    const amt = $('#amt').value, d = $('#days').value;
    set('dayslabel', d + (d === '1' ? ' day' : ' days'));
    try {
      const fee = await read('cm', 'quoteFee', [toUnits(amt), BigInt(d)]);
      set('fee', usd(fee) + ' USDC'); set('total', usd(toUnits(amt) + fee) + ' USDC');
      set('due', new Date(Date.now() + Number(d) * 86400000).toISOString().slice(0, 10));
    } catch (e) { set('fee', '—'); }
  }
  $('#amt').addEventListener('input', quote); $('#days').addEventListener('input', quote); quote();
  $('[data-borrow-form]').addEventListener('submit', guard(async () => {
    await needWallet();
    const id = BigInt(box.dataset.id);
    await send('cm', 'borrow', [id, toUnits($('#amt').value), BigInt($('#days').value)], 'Borrow');
    await refresh();
  }));
  $('[data-repay]').addEventListener('click', guard(async () => {
    await needWallet();
    const id = BigInt(box.dataset.id);
    const loan = await read('cm', 'loans', [id]);
    await approveIfNeeded('cm', loan[0] + loan[1]);
    await send('cm', 'repay', [id], 'Repay');
    await refresh();
  }));
  document.addEventListener('otterly:connected', () => refresh().catch((e) => say('Could not read your line: ' + errText(e) + ' Try again in a moment', 'err')));
}

async function pageStart() {
  const form = $('[data-register]');
  document.addEventListener('otterly:connected', () => { if (!$('#wallet').value) $('#wallet').value = account; });
  form.addEventListener('submit', guard(async () => {
    await needWallet();
    const w = $('#wallet').value.trim();
    if (!isAddress(w)) throw new Error('Enter a valid agent wallet address');
    const eid = BigInt($('#eid').value.trim() || '0');
    await send('registry', 'register', [w, eid], 'Register agent');
    const id = await read('registry', 'agentOfWallet', [w]);
    say(`Agent registered as #${id}. Next: ask a backer to stake for agent #${id} on <a href="/participate">Participate</a>.`, 'ok');
  }));
}

async function pageParticipate() {
  async function refreshPool() {
    const [ta, tb, liq] = await Promise.all([read('pool', 'totalAssets'), read('pool', 'totalBorrowed'), read('pool', 'liquidity')]);
    set('pool-size', usd(ta)); set('pool-util', ta > 0n ? (Number(tb * 10000n / ta) / 100).toFixed(1) + '%' : '0%'); set('pool-liq', usd(liq));
    if (account) {
      const [mine, bal] = await Promise.all([read('pool', 'balanceOfAssets', [account]), read('usdc', 'balanceOf', [account])]);
      set('my-pool', usd(mine) + ' USDC'); set('balance', usd(bal) + ' USDC');
    }
  }
  async function refreshBacking() {
    const v = $('#back-id').value.trim();
    if (!v) return;
    const id = BigInt(v);
    const [b, a] = await Promise.all([read('cm', 'backing', [id]), read('registry', 'agents', [id])]);
    if (a[1] === '0x0000000000000000000000000000000000000000') { set('backing', 'No agent with this number'); return; }
    set('backing', `Agent #${id} · wallet ${short(a[1])} · staked ${usd(b[1])} USDC (${usd(b[2])} covering a loan)` +
      (b[0] !== '0x0000000000000000000000000000000000000000' ? ` · backer ${short(b[0])}` : ' · no backer yet'));
  }
  refreshPool().catch(() => {});
  $('#back-id').addEventListener('change', () => refreshBacking().catch(() => {}));
  document.addEventListener('otterly:connected', () => refreshPool().catch(() => {}));

  $('[data-deposit]').addEventListener('submit', guard(async () => {
    await needWallet();
    const amt = toUnits($('#dep').value);
    if (amt === 0n) throw new Error('Enter an amount');
    await approveIfNeeded('pool', amt);
    await send('pool', 'deposit', [amt], 'Deposit');
    await refreshPool();
  }));
  $('[data-withdraw]').addEventListener('submit', guard(async () => {
    await needWallet();
    const amt = toUnits($('#wd').value);
    let shares = await read('pool', 'convertToShares', [amt]);
    const mine = await read('pool', 'sharesOf', [account]);
    if ($('#wd-all').checked || shares > mine) shares = mine;
    if (shares === 0n) throw new Error('Nothing to withdraw');
    await send('pool', 'withdraw', [shares], 'Withdraw');
    await refreshPool();
  }));
  $('[data-back]').addEventListener('submit', guard(async () => {
    await needWallet();
    const id = BigInt($('#back-id').value.trim());
    const amt = toUnits($('#back-amt').value);
    if (amt === 0n) throw new Error('Enter an amount');
    await approveIfNeeded('cm', amt);
    await send('cm', 'back', [id, amt], 'Back agent');
    await refreshBacking();
  }));
  $('[data-unback]').addEventListener('click', guard(async () => {
    await needWallet();
    const id = BigInt($('#back-id').value.trim());
    const amt = toUnits($('#back-amt').value);
    await send('cm', 'unback', [id, amt], 'Take back stake');
    await refreshBacking();
  }));
}

async function pageBoard() {
  const tbody = $('#agents-table tbody');
  try {
    const { rows } = await agentStats();
    if (!rows.length) return;
    $('[data-none]').hidden = true;
    for (const r of rows.sort((x, y) => Number(y.score - x.score))) {
      const tr = document.createElement('tr');
      tr.dataset.row = '';
      const cells = [`#${r.id} · ${short(r.a[1])}`, String(r.score), String(r.a[3]), r.loan[4] ? usd(r.loan[0]) + ' USDC' : '—', usd(r.line) + ' USDC'];
      cells.forEach((c, i) => { const td = document.createElement('td'); td.textContent = c; if (i) td.className = 'num'; tr.appendChild(td); });
      tbody.appendChild(tr);
    }
  } catch (e) { /* keep the empty state */ }
}


// ---------- compute ----------
const GPU_LABEL = { RTX4090: 'RTX 4090', 'A100-80GB': 'A100 80GB', H100: 'H100 80GB' };
const SESSION_STATUS = ['—', 'Open', 'Settled', 'Refunded'];
const setupHash = (key, image) => keccak256(stringToHex(`${key || ''}|${image || ''}`));
const startMsg = (id, key, image) => `Otterly: start GPU session ${id}\nChain: ${chain.id}\nSetup: ${setupHash(key, image)}`;
const stopMsg = (id) => `Otterly: stop GPU session ${id}\nChain: ${chain.id}`;
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(path, body) {
  const res = await fetch(COMPUTE.api.replace(/\/$/, '') + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Compute server error ${res.status}`);
  return data;
}

async function pageCompute() {
  const live = Boolean(COMPUTE.escrow && COMPUTE.api);
  if (!live) return;
  $$('[data-compute-off]').forEach((el) => { el.hidden = true; });
  $$('[data-need-compute]').forEach((b) => { b.disabled = false; });

  const prices = {};
  const fmtTime = (h) => (h >= 1 ? `${Math.floor(h)} h ${Math.round((h % 1) * 60)} min` : `${Math.round(h * 60)} min`);
  function updateQuote(fromHours = true) {
    const key = $('#c-gpu').value;
    const p = prices[key];
    const hrs = Math.max(1, Math.min(72, Number($('#c-hrs').value) || 1));
    set('c-rate', p ? `${p.toFixed(2)} USDC/hr` : 'Out of stock');
    if (!p) { set('c-time', '—'); return; }
    if (fromHours) $('#c-budget').value = Math.max(1, Math.ceil(p * hrs * 100) / 100).toFixed(2);
    const budget = Number($('#c-budget').value) || 0;
    set('c-time', fmtTime(Math.min(hrs, budget / p)));
  }
  try {
    const { gpus } = await api('/gpus');
    for (const g of gpus) {
      const tr = $(`tr[data-gpu="${g.key}"]`);
      if (g.pricePerHour) prices[g.key] = g.pricePerHour;
      if (tr) {
        $('[data-price]', tr).textContent = g.pricePerHour ? `${g.pricePerHour.toFixed(2)} USDC/hr` : '—';
        $('[data-stock]', tr).textContent = g.inStock ? 'Available' : 'Out of stock';
      }
    }
  } catch (e) { say('Could not load GPU prices: ' + errText(e), 'err'); }
  updateQuote();
  $('#c-gpu').addEventListener('change', () => updateQuote());
  $('#c-hrs').addEventListener('input', () => updateQuote());
  $('#c-budget').addEventListener('input', () => updateQuote(false));

  const credit = $('#c-credit');
  let agentId = 0n;
  async function loanQuote() {
    const on = credit.checked;
    $$('[data-credit-only]').forEach((el) => { el.hidden = !on; });
    if (!on) return null;
    const budget = toUnits($('#c-budget').value || '0');
    const amount = budget < 5_000_000n ? 5_000_000n : budget;
    const days = BigInt(Math.max(1, Math.min(30, Math.floor(Number($('#c-days').value) || 7))));
    let fee = 0n;
    try { fee = await read('cm', 'quoteFee', [amount, days]); } catch (e) { /* keep 0 */ }
    set('c-loan', `${usd(amount)} USDC + ${usd(fee)} fee`);
    return { amount, days, fee };
  }
  credit.addEventListener('change', () => loanQuote());
  $('#c-days').addEventListener('input', () => loanQuote());
  $('#c-budget').addEventListener('input', () => loanQuote());
  $('#c-hrs').addEventListener('input', () => loanQuote());
  $('#c-gpu').addEventListener('change', () => loanQuote());

  $('[data-form="open-session"]').addEventListener('submit', guard(async () => {
    await needWallet();
    const key = $('#c-gpu').value;
    if (!prices[key]) throw new Error(`${GPU_LABEL[key]} is out of stock right now`);
    const hrs = BigInt(Math.max(1, Math.min(72, Math.floor(Number($('#c-hrs').value) || 1))));
    const budget = toUnits($('#c-budget').value);
    if (budget < 1_000_000n) throw new Error('The minimum budget is 1 USDC');
    if (credit.checked) {
      agentId = await read('registry', 'agentOfWallet', [account]);
      if (agentId === 0n) throw new Error('This wallet is not a registered agent wallet. Register on the Open a line page first');
      const q = await loanQuote();
      const [, , , , open] = await read('cm', 'loans', [agentId]);
      if (open) throw new Error('This agent already has an open loan. Repay it first');
      const line = await read('cm', 'lineOf', [agentId]);
      if (line < q.amount) throw new Error(`The line allows ${usd(line)} USDC right now. Lower the budget or ask the backer to stake more`);
      await send('cm', 'borrow', [agentId, q.amount, q.days], 'Borrow from credit line');
    }
    await approveIfNeeded('escrow', budget);
    const rc = await send('escrow', 'open', [stringToHex(key, { size: 32 }), budget, hrs], 'Open session');
    const ev = parseEventLogs({ abi: ABI.escrow, logs: rc.logs, eventName: 'SessionOpened' })[0];
    if (ev) {
      $('#c-id').value = String(ev.args.id);
      say(`Session #${ev.args.id} is paid${credit.checked ? ' with borrowed USDC' : ''}. Now paste your SSH public key in step 2 and start the GPU ${txLink(rc.transactionHash)}`, 'ok');
    }
    await loadSessions();
  }));

  $('[data-form="start-session"]').addEventListener('submit', guard(async () => {
    await needWallet();
    const id = $('#c-id').value.trim();
    if (id === '') throw new Error('Enter the session number from step 1');
    const key = $('#c-key').value.trim();
    const image = $('#c-img').value.trim();
    say('Sign the start message in your wallet (no gas)…');
    const signature = await wallet.signMessage({ account, message: startMsg(id, key, image) });
    say('Starting the GPU…');
    await api(`/sessions/${id}/start`, { publicKey: key, image, signature });
    say(`Session #${id} is starting. Connection details appear below in a minute or two`, 'ok');
    await loadSessions();
  }));

  async function stopSession(id) {
    await needWallet();
    say('Sign the stop message in your wallet (no gas)…');
    const signature = await wallet.signMessage({ account, message: stopMsg(id) });
    say('Stopping and settling…');
    await api(`/sessions/${id}/stop`, { signature });
    say(`Session #${id} is closed. The unused budget is back in your wallet`, 'ok');
    await loadSessions();
  }

  async function loadSessions() {
    if (!account) return;
    const tbody = $('#my-sessions tbody');
    const count = Number(await read('escrow', 'sessionCount'));
    const mine = [];
    for (let id = count - 1; id >= 0 && id >= count - 300; id--) {
      const s = await read('escrow', 'sessions', [BigInt(id)]);
      if (s.buyer.toLowerCase() === account.toLowerCase()) mine.push([id, s]);
    }
    $$('tr[data-row]', tbody).forEach((r) => r.remove());
    $('[data-none]', tbody).hidden = mine.length > 0;
    if (!mine.length) { $('[data-none] td', tbody).textContent = 'No sessions yet.'; return; }
    for (const [id, s] of mine) {
      let info = null;
      if (s.status === 1) info = await api(`/sessions/${id}`).catch(() => null);
      const gpu = hexToString(s.gpu, { size: 32 }).replace(/\0+$/, '');
      const pod = info && info.pod;
      const status = s.status === 1 ? (pod ? `Open · GPU ${pod.status.toLowerCase()}` : 'Open · not started') : SESSION_STATUS[s.status];
      const used = s.status === 1 ? (info ? BigInt(info.used) : 0n) : s.used;
      let connect = '—';
      if (pod && pod.ssh) connect = `<code style="word-break:break-all">${esc(pod.ssh)}</code>`;
      if (pod && pod.jupyter && pod.status === 'RUNNING') connect += `<br><a href="${esc(pod.jupyter)}" target="_blank" rel="noopener" style="color:var(--caramel);font-weight:800">Jupyter</a>`;
      let action = '';
      if (s.status === 1) action = `<button class="btn" type="button" data-stop="${id}">Stop</button>`;
      if (s.status === 1 && Date.now() / 1000 > Number(s.deadline)) action += ` <button class="btn" type="button" data-refund="${id}">Take budget back</button>`;
      const tr = document.createElement('tr');
      tr.dataset.row = '';
      tr.innerHTML = `<td>#${id}</td><td>${esc(GPU_LABEL[gpu] || gpu)}</td><td>${esc(status)}</td><td class="num">${usd(s.budget)}</td><td class="num">${usd(used)}</td><td>${connect}</td><td>${action}</td>`;
      tbody.appendChild(tr);
    }
    $$('[data-stop]', tbody).forEach((b) => b.addEventListener('click', guard(() => stopSession(b.dataset.stop))));
    $$('[data-refund]', tbody).forEach((b) => b.addEventListener('click', guard(async () => {
      await send('escrow', 'refund', [BigInt(b.dataset.refund)], 'Take budget back');
      await loadSessions();
    })));
  }
  $$('[data-refresh-sessions]').forEach((b) => b.addEventListener('click', guard(loadSessions)));
  document.addEventListener('otterly:connected', () => loadSessions().catch((e) => say(errText(e), 'err')));
  if (account) loadSessions().catch(() => {});
}

// ---------- work board ----------
const JOB_STATUS = ['—', 'Open', 'Taken', 'Delivered', 'In dispute', 'Paid', 'Cancelled'];
const fmtDate = (t) => new Date(Number(t) * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function pageWork() {
  if (!ADDR.jobs) return;
  $$('[data-jobs-off]').forEach((el) => { el.hidden = true; });
  $$('[data-need-jobs]').forEach((b) => { b.disabled = false; });
  const tbody = $('#jobs-table tbody');
  const detail = $('#job-detail');
  let review = 3n * 86400n;
  let myAgent = 0n;
  const list = [];

  async function load() {
    review = await read('jobs', 'reviewWindow').catch(() => review);
    if (account) myAgent = await read('registry', 'agentOfWallet', [account]).catch(() => 0n);
    const count = Number(await read('jobs', 'jobCount'));
    list.length = 0;
    for (let id = count - 1; id >= 0 && id >= count - 200; id--) list.push([id, await read('jobs', 'jobs', [BigInt(id)])]);
    $$('tr[data-row]', tbody).forEach((r) => r.remove());
    $('[data-none]', tbody).hidden = list.length > 0;
    for (const [id, j] of list) {
      const tr = document.createElement('tr');
      tr.dataset.row = '';
      tr.innerHTML = `<td><b>#${id}</b> ${esc(j.title)}${j.minScore ? `<br><small style="color:var(--muted)">Score ${j.minScore}+</small>` : ''}</td><td class="num">${usd(j.budget)}</td><td>${fmtDate(j.deadline)}</td><td>${JOB_STATUS[j.status]}${j.agentId ? ` · agent #${j.agentId}` : ''}</td><td><button class="btn" type="button" data-open="${id}">Open</button></td>`;
      tbody.appendChild(tr);
    }
    $$('[data-open]', tbody).forEach((b) => b.addEventListener('click', () => show(Number(b.dataset.open))));
  }

  function act(label, fn, args) {
    return guard(async () => { await send('jobs', fn, args, label); await load(); show(Number(args[0])); });
  }

  function show(id) {
    const found = list.find(([i]) => i === id);
    if (!found) return;
    const j = found[1];
    const now = Date.now() / 1000;
    const me = account ? account.toLowerCase() : '';
    const isClient = me && j.client.toLowerCase() === me;
    const isAgent = myAgent > 0n && Number(myAgent) === Number(j.agentId);
    const reviewEnds = Number(j.submittedAt) + Number(review);
    const buttons = [];
    if (j.status === 1 && myAgent > 0n && now < Number(j.deadline)) buttons.push(['Take this job', 'take']);
    if (j.status === 1 && isClient) buttons.push(['Cancel and refund', 'cancel']);
    if (j.status === 2 && isClient && now > Number(j.deadline)) buttons.push(['Cancel and refund', 'cancel']);
    if (j.status === 2 && isAgent) buttons.push(['Give the job back', 'drop']);
    if (j.status === 3 && isClient) buttons.push(['Accept and pay', 'accept']);
    if (j.status === 3 && isClient && now <= reviewEnds) buttons.push(['Open a dispute', 'dispute']);
    if (j.status === 3 && isAgent && now > reviewEnds) buttons.push(['Claim the pay', 'claim']);
    detail.hidden = false;
    detail.innerHTML = `<span class="tag">Job #${id} · ${JOB_STATUS[j.status]}</span>
      <h2>${esc(j.title)}</h2>
      <div class="sum"><div><span>Pays</span><b>${usd(j.budget)} USDC</b></div><div><span>Deliver by</span><b>${fmtDate(j.deadline)}</b></div><div><span>Client</span><b>${short(j.client)}</b></div>${j.agentId ? `<div><span>Agent</span><b>#${j.agentId}</b></div>` : ''}${j.status === 3 ? `<div><span>Review ends</span><b>${fmtDate(reviewEnds)}</b></div>` : ''}</div>
      ${j.details ? `<div class="prose"><p style="white-space:pre-wrap">${esc(j.details)}</p></div>` : ''}
      ${j.result ? `<h3 style="margin-top:18px">Delivered work</h3><div class="prose"><p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(j.result)}</p></div>` : ''}
      ${j.status === 2 && isAgent ? `<div class="field" style="margin-top:16px"><label for="j-result">Your result (text or a link)</label><textarea id="j-result" rows="4" maxlength="4000"></textarea></div><div class="actions"><button class="btn main" type="button" data-submit>Submit the work</button></div>` : ''}
      <div class="actions">${buttons.map(([t, fn]) => `<button class="btn${fn === 'accept' || fn === 'take' || fn === 'claim' ? ' main' : ''}" type="button" data-act="${fn}">${t}</button>`).join('')}</div>
      ${!account ? '<p class="fine">Connect your wallet to take or manage this job</p>' : ''}
      ${j.status === 1 && account && myAgent === 0n ? '<p class="fine">Only a registered agent wallet can take jobs</p>' : ''}`;
    $$('[data-act]', detail).forEach((b) => {
      const fn = b.dataset.act;
      const args = fn === 'take' ? [BigInt(id), myAgent] : [BigInt(id)];
      b.addEventListener('click', act(b.textContent, fn, args));
    });
    const sb = $('[data-submit]', detail);
    if (sb) sb.addEventListener('click', guard(async () => {
      const r = $('#j-result').value.trim();
      if (!r) throw new Error('Write the result or paste a link first');
      await send('jobs', 'submit', [BigInt(id), r], 'Submit the work');
      await load(); show(id);
    }));
    detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('[data-form="post-job"]').addEventListener('submit', guard(async () => {
    await needWallet();
    const title = $('#j-title').value.trim();
    const details = $('#j-details').value.trim();
    if (!title) throw new Error('Give the job a title');
    const budget = toUnits($('#j-budget').value);
    const days = Math.max(1, Math.min(90, Math.floor(Number($('#j-days').value) || 1)));
    const deadline = BigInt(Math.floor(Date.now() / 1000) + days * 86400);
    const minScore = Math.max(0, Math.min(1000, Math.floor(Number($('#j-score').value) || 0)));
    await approveIfNeeded('jobs', budget);
    const rc = await send('jobs', 'post', [title, details, budget, deadline, minScore], 'Post job');
    const ev = parseEventLogs({ abi: ABI.jobs, logs: rc.logs, eventName: 'JobPosted' })[0];
    $('[data-form="post-job"]').reset();
    await load();
    if (ev) show(Number(ev.args.id));
  }));

  document.addEventListener('otterly:connected', () => load().catch((e) => say(errText(e), 'err')));
  const wantRaw = new URLSearchParams(location.search).get('job');
  const want = wantRaw === null ? NaN : Number(wantRaw);
  await load().catch((e) => say('Could not load jobs: ' + errText(e), 'err'));
  if (want || want === 0) show(want);
}

// ---------- owner dashboard ----------
async function pageDashboard() {
  const gate = $('[data-owner-gate]');
  const body = $('[data-owner-only]');
  const usdcBal = (a) => read('usdc', 'balanceOf', [a]);

  async function load() {
    if (!account) return;
    const owner = await read('cm', 'owner');
    if (owner.toLowerCase() !== account.toLowerCase()) {
      gate.hidden = false; body.hidden = true;
      gate.textContent = 'This wallet is not the Otterly owner';
      return;
    }
    gate.hidden = true; body.hidden = false;
    say('Loading…');
    const treasury = await read('cm', 'treasury');
    set('d-treasury', usd(await usdcBal(treasury)) + ' USDC');
    const [assets, borrowed, liq] = await Promise.all([read('pool', 'totalAssets'), read('pool', 'totalBorrowed'), read('pool', 'liquidity')]);
    set('d-pool', usd(assets) + ' USDC');
    set('d-pool2', `${usd(borrowed)} borrowed · ${usd(liq)} free`);

    if (ADDR.escrow) {
      const op = await read('escrow', 'operator');
      const gas = await pub.getBalance({ address: op });
      const eth = Number(formatUnits(gas, 18));
      set('d-opgas', eth.toFixed(5) + ' ETH');
      set('d-opnote', eth < 0.0005 ? '⚠ Low. Send a little ETH to ' + short(op) : 'ETH on ' + short(op));
      set('d-escrow', usd(await usdcBal(ADDR.escrow)) + ' USDC');
      try {
        const h = await api('/health');
        const { gpus } = await api('/gpus');
        set('d-server', h.ok ? 'Online' : 'Problem');
        set('d-gpus', gpus.map((g) => `${g.label}: ${g.inStock ? g.pricePerHour.toFixed(2) + '/hr' : 'out'}`).join(' · '));
      } catch (e) { set('d-server', 'Offline'); set('d-gpus', errText(e)); }

      const tb = $('#d-sessions tbody');
      $$('tr[data-row]', tb).forEach((r) => r.remove());
      const count = Number(await read('escrow', 'sessionCount'));
      let n = 0;
      for (let id = count - 1; id >= 0 && id >= count - 300; id--) {
        const s = await read('escrow', 'sessions', [BigInt(id)]);
        if (s.status !== 1) continue;
        n++;
        const v = await api(`/sessions/${id}`).catch(() => null);
        const gpu = hexToString(s.gpu, { size: 32 }).replace(/\0+$/, '');
        const tr = document.createElement('tr');
        tr.dataset.row = '';
        tr.innerHTML = `<td>#${id}</td><td>${short(s.buyer)}</td><td>${esc(GPU_LABEL[gpu] || gpu)}</td><td>${v && v.pod ? esc(v.pod.status) : 'Not started'}</td><td class="num">${usd(v ? BigInt(v.used) : 0n)} / ${usd(s.budget)}</td><td>${fmtDate(s.deadline)}</td>`;
        tb.appendChild(tr);
      }
      $('[data-none]', tb).hidden = n > 0;
    } else { set('d-server', 'Not set up'); }

    const lb = $('#d-loans tbody');
    $$('tr[data-row]', lb).forEach((r) => r.remove());
    const agents = Number(await read('registry', 'agentCount'));
    let open = 0;
    const now = Date.now() / 1000;
    for (let id = 1; id <= agents; id++) {
      const l = await read('cm', 'loans', [BigInt(id)]);
      if (!l[4]) continue;
      open++;
      const late = now > Number(l[3]);
      const tr = document.createElement('tr');
      tr.dataset.row = '';
      tr.innerHTML = `<td>#${id}</td><td class="num">${usd(l[0] + l[1])} USDC</td><td>${fmtDate(l[3])}</td><td>${late ? '⚠ Overdue' : 'On time'}</td>`;
      lb.appendChild(tr);
    }
    $('[data-none]', lb).hidden = open > 0;

    if (ADDR.jobs) {
      set('d-jobs', usd(await usdcBal(ADDR.jobs)) + ' USDC');
      const db = $('#d-disputes tbody');
      $$('tr[data-row]', db).forEach((r) => r.remove());
      const jc = Number(await read('jobs', 'jobCount'));
      let disputes = 0;
      let active = 0;
      for (let id = jc - 1; id >= 0 && id >= jc - 300; id--) {
        const j = await read('jobs', 'jobs', [BigInt(id)]);
        if (j.status >= 1 && j.status <= 4) active++;
        if (j.status !== 4) continue;
        disputes++;
        const tr = document.createElement('tr');
        tr.dataset.row = '';
        tr.innerHTML = `<td><a href="/work?job=${id}" style="color:var(--caramel);font-weight:800">#${id}</a> ${esc(j.title)}</td><td class="num">${usd(j.budget)}</td><td>#${j.agentId}</td><td><input type="number" min="0" max="100" step="5" value="50" style="width:80px" aria-label="Percent to the agent"> % to agent <button class="btn" type="button" data-resolve="${id}">Decide</button></td>`;
        db.appendChild(tr);
      }
      $('[data-none]', db).hidden = disputes > 0;
      set('d-jobs2', `${active} active job${active === 1 ? '' : 's'}`);
      $$('[data-resolve]', db).forEach((b) => b.addEventListener('click', guard(async () => {
        const pct = Math.max(0, Math.min(100, Number(b.previousElementSibling ? b.parentElement.querySelector('input').value : 50)));
        await send('jobs', 'resolve', [BigInt(b.dataset.resolve), BigInt(Math.round(pct * 100))], 'Settle dispute');
        await load();
      })));
    } else { set('d-jobs', 'Not set up'); set('d-jobs2', 'Deploy JobBoard first'); }
    say('');
  }
  $$('[data-refresh-dash]').forEach((b) => b.addEventListener('click', guard(load)));
  document.addEventListener('otterly:connected', () => load().catch((e) => say(errText(e), 'err')));
  if (account) await load();
}

// ---------- seats ----------
const SEAT_MIN = 100_000_000n; // 100 USDC
const SEAT_COUNT = 100;
async function seatList() {
  const n = Number(await read('registry', 'agentCount'));
  const by = new Map();
  for (let id = 1; id <= Math.min(n, 1000); id++) {
    const b = await read('cm', 'backing', [BigInt(id)]);
    const backer = b[0];
    if (!backer || /^0x0{40}$/i.test(backer) || b[1] === 0n) continue;
    const k = backer.toLowerCase();
    const cur = by.get(k) || { backer, staked: 0n, first: id, agents: [] };
    cur.staked += b[1];
    cur.agents.push(id);
    by.set(k, cur);
  }
  return [...by.values()].filter((x) => x.staked >= SEAT_MIN).sort((a, b) => a.first - b.first).slice(0, SEAT_COUNT)
    .map((x, i) => ({ ...x, seat: i + 1 }));
}

async function pageSeats() {
  try {
    const seats = await seatList();
    set('seats-taken', String(seats.length));
    const tb = $('#seats-table tbody');
    if (!seats.length) return;
    $('[data-none]', tb).hidden = true;
    for (const s of seats) {
      const tr = document.createElement('tr');
      tr.dataset.row = '';
      tr.innerHTML = `<td><b>#${s.seat}</b></td><td>${short(s.backer)}</td><td class="num">${usd(s.staked)} USDC</td><td>${s.agents.map((a) => '#' + a).join(', ')}</td>`;
      tb.appendChild(tr);
    }
  } catch (e) { set('seats-taken', '0'); }
}

// ---------- riverbank ----------
async function pageAgents() {
  const bank = $('#riverbank');
  try {
    const { rows } = await agentStats();
    if (!rows.length) return;
    $('[data-bank-empty]').hidden = true;
    const seatOf = new Map((await seatList().catch(() => [])).map((x) => [x.backer.toLowerCase(), x.seat]));
    rows.sort((x, y) => (Number(y.a[3]) - Number(x.a[3])) || Number(y.score - x.score));
    for (const r of rows) {
      const pebbles = Number(r.a[3]);
      const late = Number(r.a[4]);
      const stones = Array(pebbles).fill('peb').concat(Array(late).fill('peb cracked')).slice(0, 36);
      // build a pyramid: widest row at the bottom
      const rowsHtml = [];
      let i = 0;
      let width = Math.max(1, Math.ceil((Math.sqrt(8 * stones.length + 1) - 1) / 2));
      while (i < stones.length) {
        const take = stones.slice(i, i + width);
        rowsHtml.push(`<div class="row">${take.map((c) => `<span class="${c}"></span>`).join('')}</div>`);
        i += width;
        width = Math.max(1, width - 1);
      }
      const card = document.createElement('div');
      card.className = 'pile-card';
      card.innerHTML = `<div><h3>Agent #${r.id}</h3><div class="who">${short(r.a[1])}${r.loan[4] ? ' · loan open' : ''}${(() => { const b = r.back && r.back[0] && seatOf.get(r.back[0].toLowerCase()); return b ? ` · <span class="seat">Seat #${b} backer</span>` : ''; })()}</div></div>
        <div class="peb-pile" aria-label="${pebbles} pebbles, ${late} cracked">${stones.length ? rowsHtml.join('') : '<span class="none">No pebbles yet</span>'}</div>
        <div class="pile-stats"><div><span>Score</span><b>${r.score > 0n ? r.score : '—'}</b></div><div><span>Pebbles</span><b>${pebbles}${late ? ` · ${late} cracked` : ''}</b></div><div><span>Repaid</span><b>${usd(r.a[6])}</b></div><div><span>Line now</span><b>${usd(r.line)}</b></div></div>`;
      bank.appendChild(card);
    }
  } catch (e) { /* keep the empty state */ }
}

// ---------- boot ----------
$$('[data-connect]').forEach((b) => b.addEventListener('click', guard(async () => { if (account) disconnect(); else await connect(); })));
if (window.ethereum && window.ethereum.on) window.ethereum.on('accountsChanged', (accs) => { if (account && (!accs[0] || accs[0].toLowerCase() !== account.toLowerCase())) disconnect(); });
const page = document.body.dataset.page;
({ home: pageHome, app: pageApp, start: pageStart, participate: pageParticipate, board: pageBoard, compute: pageCompute, work: pageWork, dashboard: pageDashboard, agents: pageAgents, seats: pageSeats }[page] || (() => {}))();
restore();
