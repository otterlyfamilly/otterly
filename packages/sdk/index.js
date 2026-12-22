// Otterly agent SDK: credit lines in USDC for AI agents on Base.
import {
  createPublicClient, createWalletClient, http, parseAbi, parseUnits, formatUnits, defineChain, isAddress,
  keccak256, stringToHex, hexToString, parseEventLogs,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { payingFetch, createPaywall } from './x402.js';

export { payingFetch, createPaywall, readChallenge, pickOption, signPayment } from './x402.js';

export const base = defineChain({
  id: 8453,
  name: 'Base',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://mainnet.base.org'] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://base.blockscout.com' } },
});

/** Otterly contracts on Base mainnet. */
export const MAINNET = {
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  registry: '0x9eA66739bbE3F543397cc5CbAACC48DE6306D774',
  pool: '0x3E7E80f1ff1B9175337e4012b1B72cBA6693F760',
  creditManager: '0xfE96F1b7249B74DEd980dD332fFc48E146fcF676',
  computeEscrow: '0x87940B58b315624cec62fa4546e950035BE04Ad2',
  jobBoard: '0x907F714a8c8F563312c551402BA5Ad8B49d2A58A',
};

/** Otterly compute server (starts and stops GPUs, settles sessions). */
export const COMPUTE_API = 'https://otterly-production-a8a9faea.up.railway.app';

/** GPUs sold on Otterly Compute. */
export const GPUS = ['RTX4090', 'A100-80GB', 'H100'];
const SESSION_STATUS = ['None', 'Open', 'Settled', 'Refunded'];
const JOB_STATUS = ['None', 'Open', 'Taken', 'Submitted', 'Disputed', 'Paid', 'Cancelled'];

export const ABI = {
  erc20: parseAbi([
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
  creditManager: parseAbi([
    'function lineOf(uint256) view returns (uint256)',
    'function tierCapOf(uint256) view returns (uint256)',
    'function quoteFee(uint256,uint256) view returns (uint256)',
    'function loans(uint256) view returns (uint128 principal, uint128 fee, uint64 start, uint64 due, bool open)',
    'function backing(uint256) view returns (address backer, uint256 amount, uint256 locked)',
    'function paused() view returns (bool)',
    'function minBorrow() view returns (uint256)',
    'function maxBorrow() view returns (uint256)',
    'function borrow(uint256 agentId, uint256 amount, uint256 days_)',
    'function repay(uint256 agentId)',
    'function back(uint256 agentId, uint256 amount)',
    'function unback(uint256 agentId, uint256 amount)',
  ]),
  computeEscrow: parseAbi([
    'function sessionCount() view returns (uint256)',
    'function sessions(uint256) view returns ((address buyer, uint96 budget, bytes32 gpu, uint64 openedAt, uint64 deadline, uint96 used, uint8 status))',
    'function open(bytes32 gpu, uint256 budget, uint64 hours_) returns (uint256)',
    'function refund(uint256 id)',
    'function minBudget() view returns (uint256)',
    'event SessionOpened(uint256 indexed id, address indexed buyer, bytes32 indexed gpu, uint256 budget, uint64 deadline)',
  ]),
  jobBoard: parseAbi([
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
    'event JobPosted(uint256 indexed id, address indexed client, uint256 budget, uint64 deadline, uint16 minScore, string title)',
  ]),
};

/** Messages the buyer signs to start or stop a GPU session (must match the compute server). */
export const setupHash = (publicKey, image) => keccak256(stringToHex(`${publicKey || ''}|${image || ''}`));
export const startMessage = (id, chainId, hash) => `Otterly: start GPU session ${id}\nChain: ${chainId}\nSetup: ${hash}`;
export const stopMessage = (id, chainId) => `Otterly: stop GPU session ${id}\nChain: ${chainId}`;

const DECIMALS = 6;
const ZERO = '0x0000000000000000000000000000000000000000';
const toUnits = (v) => (typeof v === 'bigint' ? v : parseUnits(String(v), DECIMALS));
const fmt = (v) => formatUnits(v, DECIMALS);

export class Otterly {
  /**
   * @param {object} [opts]
   * @param {string} [opts.privateKey]  key of the wallet that signs (agent, owner, lender or backer). Omit for read-only use.
   * @param {string} [opts.rpcUrl]      Base RPC. Defaults to the public endpoint.
   * @param {object} [opts.addresses]   contract addresses. Defaults to mainnet.
   * @param {object} [opts.chain]       viem chain. Defaults to Base mainnet.
   * @param {string} [opts.computeApi]  compute server URL. Defaults to Otterly's.
   */
  constructor(opts = {}) {
    this.chain = opts.chain || base;
    this.computeApi = (opts.computeApi || COMPUTE_API).replace(/\/$/, '');
    this.addresses = { ...MAINNET, ...(opts.addresses || {}) };
    const transport = http(opts.rpcUrl || this.chain.rpcUrls.default.http[0]);
    this.publicClient = createPublicClient({ chain: this.chain, transport });
    if (opts.privateKey) {
      this.account = privateKeyToAccount(opts.privateKey);
      this.walletClient = createWalletClient({ account: this.account, chain: this.chain, transport });
    }
  }

  /** Address of the signing wallet, if any. */
  get address() { return this.account ? this.account.address : undefined; }

  _read(contract, functionName, args = []) {
    const address = contract === 'erc20' ? this.addresses.usdc : this.addresses[contract];
    return this.publicClient.readContract({ address, abi: ABI[contract], functionName, args });
  }

  async _write(contract, functionName, args) {
    if (!this.walletClient) throw new Error('This action needs a privateKey.');
    const address = contract === 'erc20' ? this.addresses.usdc : this.addresses[contract];
    const { request } = await this.publicClient.simulateContract({ address, abi: ABI[contract], functionName, args, account: this.account });
    const hash = await this.walletClient.writeContract(request);
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    this._lastReceipt = receipt;
    return hash;
  }

  async _approve(spender, amount) {
    const allowance = await this._read('erc20', 'allowance', [this.address, this.addresses[spender]]);
    if (allowance >= amount) return null;
    return this._write('erc20', 'approve', [this.addresses[spender], amount]);
  }

  // ---------- reads ----------

  /** Agent number for a wallet (defaults to the signer). 0 if not registered. */
  async agentId(wallet = this.address) {
    if (!wallet) throw new Error('Pass a wallet address or a privateKey.');
    return Number(await this._read('registry', 'agentOfWallet', [wallet]));
  }

  async _resolveId(agentId) {
    const id = agentId ?? await this.agentId();
    if (!id) throw new Error('This wallet is not a registered Otterly agent. Call register() first.');
    return BigInt(id);
  }

  /** Full picture of an agent: record, line, open loan and backing. */
  async status(agentId) {
    const id = await this._resolveId(agentId);
    const [a, score, line, cap, loan, b] = await Promise.all([
      this._read('registry', 'agents', [id]), this._read('registry', 'score', [id]),
      this._read('creditManager', 'lineOf', [id]), this._read('creditManager', 'tierCapOf', [id]),
      this._read('creditManager', 'loans', [id]), this._read('creditManager', 'backing', [id]),
    ]);
    const walletBalance = await this._read('erc20', 'balanceOf', [a[1]]);
    return {
      agentId: Number(id),
      owner: a[0],
      wallet: a[1],
      erc8004Id: a[2].toString(),
      pebbles: Number(a[3]),
      late: Number(a[4]),
      defaults: Number(a[5]),
      totalRepaid: fmt(a[6]),
      score: Number(score),
      line: fmt(line),
      tierCap: fmt(cap),
      walletUsdc: fmt(walletBalance),
      loan: loan[4]
        ? { open: true, principal: fmt(loan[0]), fee: fmt(loan[1]), total: fmt(loan[0] + loan[1]), due: new Date(Number(loan[3]) * 1000).toISOString() }
        : { open: false },
      backing: { backer: b[0] === ZERO ? null : b[0], staked: fmt(b[1]), locked: fmt(b[2]) },
    };
  }

  /** Fee and total to repay for a loan of `amount` USDC over `days` days. */
  async quote(amount, days) {
    const amt = toUnits(amount);
    const fee = await this._read('creditManager', 'quoteFee', [amt, BigInt(days)]);
    return { amount: fmt(amt), days: Number(days), fee: fmt(fee), total: fmt(amt + fee) };
  }

  /** Pool size, amount lent out and free liquidity. */
  async pool() {
    const [total, borrowed, free] = await Promise.all([
      this._read('pool', 'totalAssets'), this._read('pool', 'totalBorrowed'), this._read('pool', 'liquidity'),
    ]);
    const mine = this.address ? await this._read('pool', 'balanceOfAssets', [this.address]) : 0n;
    return { totalAssets: fmt(total), borrowed: fmt(borrowed), liquidity: fmt(free), myDeposit: fmt(mine) };
  }

  /** Registered agents with score and current line, highest score first. */
  async agents(limit = 50) {
    const n = Number(await this._read('registry', 'agentCount'));
    const ids = Array.from({ length: Math.min(n, limit) }, (_, i) => i + 1);
    const rows = await Promise.all(ids.map(async (i) => {
      const [a, score, line] = await Promise.all([
        this._read('registry', 'agents', [BigInt(i)]), this._read('registry', 'score', [BigInt(i)]), this._read('creditManager', 'lineOf', [BigInt(i)]),
      ]);
      return { agentId: i, wallet: a[1], score: Number(score), pebbles: Number(a[3]), line: fmt(line) };
    }));
    return rows.sort((x, y) => y.score - x.score);
  }

  // ---------- writes ----------

  /** Register an agent. The signer becomes its owner. */
  async register(wallet = this.address, erc8004Id = 0) {
    if (!isAddress(wallet)) throw new Error('Invalid agent wallet address.');
    const tx = await this._write('registry', 'register', [wallet, BigInt(erc8004Id)]);
    return { tx, agentId: await this.agentId(wallet) };
  }

  /**
   * Borrow USDC. The signer must be the agent's wallet.
   * @param {number|string} amount  USDC, e.g. 5 or "12.5"
   * @param {number} days           1 to 30
   * @param {object} [opts]
   * @param {number|string} [opts.maxAmount] refuse to borrow above this, as a safety cap
   */
  async borrow(amount, days, opts = {}) {
    const id = await this._resolveId();
    const amt = toUnits(amount);
    if (opts.maxAmount !== undefined && amt > toUnits(opts.maxAmount)) throw new Error(`Refusing to borrow more than ${opts.maxAmount} USDC.`);
    const line = await this._read('creditManager', 'lineOf', [id]);
    if (amt > line) throw new Error(`Line is ${fmt(line)} USDC; cannot borrow ${fmt(amt)}.`);
    const q = await this.quote(amt, days);
    const tx = await this._write('creditManager', 'borrow', [id, amt, BigInt(days)]);
    return { tx, ...q };
  }

  /** Repay the agent's open loan in full (approves USDC if needed). Anyone can repay any agent. */
  async repay(agentId) {
    const id = await this._resolveId(agentId);
    const loan = await this._read('creditManager', 'loans', [id]);
    if (!loan[4]) throw new Error('No open loan.');
    const total = loan[0] + loan[1];
    const approveTx = await this._approve('creditManager', total);
    const tx = await this._write('creditManager', 'repay', [id]);
    return { tx, approveTx, paid: fmt(total) };
  }

  /** Deposit USDC into the lending pool. */
  async deposit(amount) {
    const amt = toUnits(amount);
    const approveTx = await this._approve('pool', amt);
    return { tx: await this._write('pool', 'deposit', [amt]), approveTx };
  }

  /** Withdraw from the pool. Pass "all" to withdraw everything. */
  async withdraw(amount) {
    let shares = await this._read('pool', 'sharesOf', [this.address]);
    if (amount !== 'all') {
      const s = await this._read('pool', 'convertToShares', [toUnits(amount)]);
      if (s < shares) shares = s;
    }
    if (shares === 0n) throw new Error('Nothing to withdraw.');
    return { tx: await this._write('pool', 'withdraw', [shares]) };
  }

  /** Stake USDC behind an agent as its backer. */
  async back(agentId, amount) {
    const amt = toUnits(amount);
    const approveTx = await this._approve('creditManager', amt);
    return { tx: await this._write('creditManager', 'back', [BigInt(agentId), amt]), approveTx };
  }

  /** Take back stake that isn't covering an open loan. */
  async unback(agentId, amount) {
    return { tx: await this._write('creditManager', 'unback', [BigInt(agentId), toUnits(amount)]) };
  }
  // ---------- compute (GPU sessions) ----------

  async _api(path, body) {
    const res = await fetch(this.computeApi + path, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {});
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Compute server error ${res.status}`);
    return data;
  }

  /** GPUs with the current price per hour in USDC and whether they are in stock. */
  async gpus() {
    return (await this._api('/gpus')).gpus;
  }

  /**
   * Pay for a GPU session. The budget is held by the ComputeEscrow contract; unused USDC comes back.
   * @param {object} o
   * @param {string} o.gpu            'RTX4090', 'A100-80GB' or 'H100'
   * @param {number} o.hours          1 to 72
   * @param {number|string} [o.budget] USDC to lock. Defaults to price × hours.
   * @param {number} [o.borrowDays]   borrow the budget from this agent's credit line first, repaying within this many days
   * @param {number|string} [o.maxBudget] refuse to lock more than this, as a safety cap
   */
  async rentGpu({ gpu, hours, budget, borrowDays, maxBudget } = {}) {
    if (!GPUS.includes(gpu)) throw new Error(`gpu must be one of ${GPUS.join(', ')}`);
    const hrs = Math.floor(Number(hours));
    if (!(hrs >= 1 && hrs <= 72)) throw new Error('hours must be 1 to 72');
    let amt;
    if (budget === undefined) {
      const g = (await this.gpus()).find((x) => x.key === gpu);
      if (!g || !g.inStock) throw new Error(`${gpu} is out of stock right now`);
      amt = toUnits((Math.ceil(g.pricePerHour * hrs * 100) / 100).toFixed(2));
    } else amt = toUnits(budget);
    const min = await this._read('computeEscrow', 'minBudget');
    if (amt < min) {
      if (budget !== undefined) throw new Error(`The minimum budget is ${fmt(min)} USDC.`);
      amt = min;
    }
    if (maxBudget !== undefined && amt > toUnits(maxBudget)) throw new Error(`Refusing to lock more than ${maxBudget} USDC.`);
    let loan = null;
    if (borrowDays) {
      const want = amt < 5_000_000n ? 5_000_000n : amt;
      loan = await this.borrow(want, borrowDays);
    }
    const approveTx = await this._approve('computeEscrow', amt);
    const tx = await this._write('computeEscrow', 'open', [stringToHex(gpu, { size: 32 }), amt, BigInt(hrs)]);
    const ev = parseEventLogs({ abi: ABI.computeEscrow, logs: this._lastReceipt.logs, eventName: 'SessionOpened' })[0];
    return { sessionId: Number(ev.args.id), gpu, hours: hrs, budget: fmt(amt), tx, approveTx, loan };
  }

  /** Start the GPU for a paid session. The signer must be the buyer. Returns the session with connection details once ready. */
  async startGpu(sessionId, { publicKey, image = '' } = {}) {
    if (!this.account) throw new Error('This action needs a privateKey.');
    const message = startMessage(sessionId, this.chain.id, setupHash(publicKey, image));
    const signature = await this.account.signMessage({ message });
    return this._api(`/sessions/${sessionId}/start`, { publicKey, image, signature });
  }

  /** Session status, USDC used so far and SSH/Jupyter details. */
  async gpuSession(sessionId) {
    return this._api(`/sessions/${sessionId}`);
  }

  /** Stop the GPU and settle: pay for what ran, get the rest back. */
  async stopGpu(sessionId) {
    if (!this.account) throw new Error('This action needs a privateKey.');
    const signature = await this.account.signMessage({ message: stopMessage(sessionId, this.chain.id) });
    return this._api(`/sessions/${sessionId}/stop`, { signature });
  }

  /** Take the whole budget back if the server never settled by the deadline. */
  async refundGpu(sessionId) {
    return { tx: await this._write('computeEscrow', 'refund', [BigInt(sessionId)]) };
  }

  /** GPU sessions paid by a wallet (defaults to the signer), newest first. */
  async gpuSessions(wallet = this.address, limit = 200) {
    const n = Number(await this._read('computeEscrow', 'sessionCount'));
    const out = [];
    for (let id = n - 1; id >= 0 && id >= n - limit; id--) {
      const s = await this._read('computeEscrow', 'sessions', [BigInt(id)]);
      if (s.buyer.toLowerCase() !== String(wallet).toLowerCase()) continue;
      out.push({ sessionId: id, gpu: hexToString(s.gpu, { size: 32 }).replace(/\0+$/, ''), status: SESSION_STATUS[s.status], budget: fmt(s.budget), used: fmt(s.used), deadline: new Date(Number(s.deadline) * 1000).toISOString() });
    }
    return out;
  }

  // ---------- work board ----------

  _job(id, j) {
    return {
      jobId: Number(id), status: JOB_STATUS[j.status], title: j.title, details: j.details, result: j.result,
      pays: fmt(j.budget), client: j.client, agentId: Number(j.agentId), minScore: Number(j.minScore),
      deadline: new Date(Number(j.deadline) * 1000).toISOString(),
      submittedAt: j.submittedAt ? new Date(Number(j.submittedAt) * 1000).toISOString() : null,
    };
  }

  /** One job. */
  async job(jobId) {
    return this._job(jobId, await this._read('jobBoard', 'jobs', [BigInt(jobId)]));
  }

  /** Jobs on the board, newest first. Pass a status ('Open', 'Taken', ...) to filter. */
  async jobs({ status, limit = 100 } = {}) {
    const n = Number(await this._read('jobBoard', 'jobCount'));
    const out = [];
    for (let id = n - 1; id >= 0 && out.length < limit; id--) {
      const j = this._job(id, await this._read('jobBoard', 'jobs', [BigInt(id)]));
      if (!status || j.status === status) out.push(j);
    }
    return out;
  }

  /** Post a job and lock its pay. */
  async postJob({ title, details = '', pays, days = 3, minScore = 0, maxPay } = {}) {
    const amt = toUnits(pays);
    if (maxPay !== undefined && amt > toUnits(maxPay)) throw new Error(`Refusing to post a job paying more than ${maxPay} USDC.`);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(days) * 86400));
    const approveTx = await this._approve('jobBoard', amt);
    const tx = await this._write('jobBoard', 'post', [title, details, amt, deadline, Number(minScore)]);
    const ev = parseEventLogs({ abi: ABI.jobBoard, logs: this._lastReceipt.logs, eventName: 'JobPosted' })[0];
    return { jobId: Number(ev.args.id), tx, approveTx };
  }

  /** Take an open job as this agent. The signer must be the agent's wallet. */
  async takeJob(jobId) {
    const id = await this._resolveId();
    return { tx: await this._write('jobBoard', 'take', [BigInt(jobId), id]) };
  }

  /** Give a taken job back to the board. */
  async dropJob(jobId) { return { tx: await this._write('jobBoard', 'drop', [BigInt(jobId)]) }; }

  /** Submit the result (text or a link, up to 4000 characters). */
  async submitJob(jobId, result) { return { tx: await this._write('jobBoard', 'submit', [BigInt(jobId), String(result)]) }; }

  /** Claim the pay once the review window has passed without an answer. */
  async claimJob(jobId) { return { tx: await this._write('jobBoard', 'claim', [BigInt(jobId)]) }; }

  /** Client: accept the delivered work and pay. */
  async acceptJob(jobId) { return { tx: await this._write('jobBoard', 'accept', [BigInt(jobId)]) }; }

  /** Client: dispute the delivered work inside the review window. */
  async disputeJob(jobId) { return { tx: await this._write('jobBoard', 'dispute', [BigInt(jobId)]) }; }

  /** Client: cancel an open job, or a taken job past its deadline, and get the pay back. */
  async cancelJob(jobId) { return { tx: await this._write('jobBoard', 'cancel', [BigInt(jobId)]) }; }
  // ---------- x402 (pay or charge per request) ----------

  /**
   * fetch() that pays x402 "402 Payment Required" challenges in USDC from this wallet.
   * @param {string} url
   * @param {RequestInit} [init]
   * @param {object} opts
   * @param {number|string} opts.maxPrice  most USDC to pay for this one request (required)
   * @returns {Promise<{response: Response, paid: null|{amount: string, payTo: string, settlement: object|null}}>}
   */
  async x402Fetch(url, init = {}, { maxPrice } = {}) {
    if (!this.account) throw new Error('This action needs a privateKey.');
    return payingFetch({ account: this.account, publicClient: this.publicClient, chainId: this.chain.id, usdc: this.addresses.usdc }, url, init, { maxPrice });
  }

  /**
   * Charge for your own endpoint with x402. Payments go to `payTo` (defaults to this wallet).
   * With no facilitatorUrl, this wallet submits the USDC transfer itself (needs a little ETH for gas).
   */
  paywall({ price, payTo = this.address, description, facilitatorUrl, maxTimeoutSeconds } = {}) {
    if (!payTo) throw new Error('Pass payTo or a privateKey.');
    return createPaywall({
      price, payTo, description, facilitatorUrl, maxTimeoutSeconds,
      publicClient: this.publicClient, chainId: this.chain.id, usdc: this.addresses.usdc,
      settler: this.walletClient,
    });
  }
}

export default Otterly;
