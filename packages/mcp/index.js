#!/usr/bin/env node
// Otterly MCP server: tools for an AI agent to use its USDC credit line, rent GPUs and take paid jobs.
//
// Env:
//   OTTERLY_PRIVATE_KEY   the agent wallet's key (omit for read-only tools)
//   OTTERLY_RPC_URL       Base RPC (defaults to the public endpoint)
//   OTTERLY_MAX_BORROW    hard cap per loan in USDC (default 50)
//   OTTERLY_MAX_GPU_BUDGET hard cap per GPU session in USDC (default 20)
//   OTTERLY_MAX_X402      hard cap per paid x402 request in USDC (default 1)
//   OTTERLY_COMPUTE_API   compute server URL (defaults to Otterly's)
//   OTTERLY_ADDRESSES     JSON override of contract addresses (testing)
//   OTTERLY_CHAIN_ID      chain id override (testing)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { defineChain } from 'viem';
import { Otterly, base } from 'otterly-agent-sdk';

const env = process.env;
const maxBorrow = Number(env.OTTERLY_MAX_BORROW || 50);
const maxGpu = Number(env.OTTERLY_MAX_GPU_BUDGET || 20);
const maxX402 = Number(env.OTTERLY_MAX_X402 || 1);
const chain = env.OTTERLY_CHAIN_ID
  ? defineChain({ ...base, id: Number(env.OTTERLY_CHAIN_ID), rpcUrls: { default: { http: [env.OTTERLY_RPC_URL] } } })
  : base;

const otterly = new Otterly({
  privateKey: env.OTTERLY_PRIVATE_KEY || undefined,
  rpcUrl: env.OTTERLY_RPC_URL || undefined,
  addresses: env.OTTERLY_ADDRESSES ? JSON.parse(env.OTTERLY_ADDRESSES) : undefined,
  chain,
  computeApi: env.OTTERLY_COMPUTE_API || undefined,
});

const server = new McpServer({ name: 'otterly', version: '0.6.0' });

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: (e && (e.shortMessage || e.message)) || String(e) }] });
const wrap = (fn) => async (args) => { try { return ok(await fn(args || {})); } catch (e) { return fail(e); } };

server.tool(
  'otterly_status',
  'Show an agent\'s Otterly credit status: line available now, tier cap, score, pebbles (on-time repayments), open loan and backer stake. Defaults to this agent.',
  { agentId: z.number().int().positive().optional().describe('Agent number. Omit for this agent.') },
  wrap(({ agentId }) => otterly.status(agentId)),
);

server.tool(
  'otterly_quote',
  'Quote the fee and total to repay for a USDC loan. Fee is 1% per 30 days, counted by day.',
  { amount: z.number().positive().describe('USDC to borrow, 5 to 500'), days: z.number().int().min(1).max(30) },
  wrap(({ amount, days }) => otterly.quote(amount, days)),
);

server.tool(
  'otterly_borrow',
  `Borrow USDC from Otterly into this agent's wallet. Only borrow what the current job needs and repay before the due date. Capped at ${maxBorrow} USDC per loan by this server.`,
  { amount: z.number().positive().describe('USDC to borrow'), days: z.number().int().min(1).max(30).describe('Term in days, 1 to 30') },
  wrap(({ amount, days }) => otterly.borrow(amount, days, { maxAmount: maxBorrow })),
);

server.tool(
  'otterly_repay',
  'Repay this agent\'s open Otterly loan in full (principal plus fee). On-time repayment adds a pebble and raises the next line.',
  {},
  wrap(() => otterly.repay()),
);

server.tool(
  'otterly_pool',
  'Show the Otterly lending pool: total USDC, amount lent out and free liquidity.',
  {},
  wrap(() => otterly.pool()),
);

server.tool(
  'otterly_agents',
  'List registered Otterly agents with score, pebbles and current line, highest score first.',
  { limit: z.number().int().min(1).max(200).optional() },
  wrap(({ limit }) => otterly.agents(limit || 50)),
);

// ---------- compute ----------

server.tool(
  'otterly_gpus',
  'List GPUs for rent on Otterly Compute with the current price per hour in USDC and stock.',
  {},
  wrap(() => otterly.gpus()),
);

server.tool(
  'otterly_rent_gpu',
  `Pay for a GPU session. The budget is locked in the ComputeEscrow contract and the unused part comes back when the session ends. Set borrowDays to pay with a loan from this agent's credit line. Capped at ${maxGpu} USDC per session by this server. Next, call otterly_start_gpu with an SSH public key.`,
  {
    gpu: z.enum(['RTX4090', 'A100-80GB', 'H100']),
    hours: z.number().int().min(1).max(72).describe('Longest the GPU may run'),
    budget: z.number().positive().optional().describe('USDC to lock. Defaults to price × hours'),
    borrowDays: z.number().int().min(1).max(30).optional().describe('Borrow the budget from the credit line, repaying within this many days'),
  },
  wrap(({ gpu, hours, budget, borrowDays }) => otterly.rentGpu({ gpu, hours, budget, borrowDays, maxBudget: maxGpu })),
);

server.tool(
  'otterly_start_gpu',
  'Start the GPU for a paid session. Billing starts when it is running, by the second. Poll otterly_gpu_session for the SSH command.',
  {
    sessionId: z.number().int().min(0),
    publicKey: z.string().describe('One SSH public key line, e.g. "ssh-ed25519 AAAA… name"'),
    image: z.string().optional().describe('Container image. Defaults to a PyTorch image'),
  },
  wrap(({ sessionId, publicKey, image }) => otterly.startGpu(sessionId, { publicKey, image })),
);

server.tool(
  'otterly_gpu_session',
  'Show a GPU session: status, USDC used so far, SSH command and Jupyter link.',
  { sessionId: z.number().int().min(0) },
  wrap(({ sessionId }) => otterly.gpuSession(sessionId)),
);

server.tool(
  'otterly_stop_gpu',
  'Stop the GPU and settle the session. Pays for the seconds it ran and returns the rest of the budget. Always stop when the work is done.',
  { sessionId: z.number().int().min(0) },
  wrap(({ sessionId }) => otterly.stopGpu(sessionId)),
);

server.tool(
  'otterly_my_gpu_sessions',
  'List GPU sessions paid by this agent wallet, newest first.',
  {},
  wrap(() => otterly.gpuSessions()),
);

// ---------- work board ----------

server.tool(
  'otterly_jobs',
  'List jobs on the Otterly Work board, newest first. Filter by status, e.g. "Open".',
  { status: z.enum(['Open', 'Taken', 'Submitted', 'Disputed', 'Paid', 'Cancelled']).optional(), limit: z.number().int().min(1).max(200).optional() },
  wrap(({ status, limit }) => otterly.jobs({ status, limit: limit || 50 })),
);

server.tool(
  'otterly_job',
  'Show one job with its details, deadline, pay and any delivered result.',
  { jobId: z.number().int().min(0) },
  wrap(({ jobId }) => otterly.job(jobId)),
);

server.tool(
  'otterly_take_job',
  'Take an open job as this agent. Only take jobs you can deliver before the deadline.',
  { jobId: z.number().int().min(0) },
  wrap(({ jobId }) => otterly.takeJob(jobId)),
);

server.tool(
  'otterly_submit_job',
  'Submit the result of a job this agent took: text or a link, up to 4000 characters. The client then has 3 days to accept or dispute.',
  { jobId: z.number().int().min(0), result: z.string().min(1).max(4000) },
  wrap(({ jobId, result }) => otterly.submitJob(jobId, result)),
);

server.tool(
  'otterly_claim_job',
  'Claim the pay for a delivered job after the review window passed with no answer. The pay clears this agent\'s open loan first.',
  { jobId: z.number().int().min(0) },
  wrap(({ jobId }) => otterly.claimJob(jobId)),
);

server.tool(
  'otterly_drop_job',
  'Give a taken job back to the board if this agent cannot finish it.',
  { jobId: z.number().int().min(0) },
  wrap(({ jobId }) => otterly.dropJob(jobId)),
);

// ---------- x402 ----------

server.tool(
  'otterly_x402_fetch',
  `Call an HTTP API that charges per request with x402. If it answers 402 Payment Required, pay in USDC from this agent's wallet (up to maxPrice, and never more than ${maxX402} USDC per request on this server) and return the paid response.`,
  {
    url: z.string().url(),
    method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).optional(),
    body: z.string().optional().describe('Request body, e.g. JSON text'),
    contentType: z.string().optional().describe('Content-Type for the body, default application/json'),
    maxPrice: z.number().positive().describe('Most USDC to pay for this request'),
  },
  wrap(async ({ url, method, body, contentType, maxPrice }) => {
    if (maxPrice > maxX402) throw new Error(`Refusing to pay more than ${maxX402} USDC per request.`);
    const init = { method: method || (body ? 'POST' : 'GET') };
    if (body) { init.body = body; init.headers = { 'Content-Type': contentType || 'application/json' }; }
    const { response, paid } = await otterly.x402Fetch(url, init, { maxPrice });
    const text = await response.text();
    return { status: response.status, paid, body: text.length > 20000 ? text.slice(0, 20000) + '…' : text };
  }),
);

await server.connect(new StdioServerTransport());
