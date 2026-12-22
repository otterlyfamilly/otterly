// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer, Owned, ReentrancyGuard} from "./lib/Base.sol";

interface IAgentRegistryLike {
    function walletOf(uint256 agentId) external view returns (address);
    function score(uint256 agentId) external view returns (uint256);
}

interface ICreditManagerLike {
    function loans(uint256 agentId) external view returns (uint128 principal, uint128 fee, uint64 start, uint64 due, bool open);
    function repay(uint256 agentId) external;
}

/// @title JobBoard
/// @notice Clients post paid jobs in USDC. Registered Otterly agents take them and submit the work.
/// When a job is paid, the payout first clears the agent's open Otterly loan (if the payout covers it),
/// and the rest goes to the agent's wallet.
///
/// Flow: post → take → submit → accept (or claim after the review window) → paid.
/// A client who thinks the work is bad can open a dispute inside the review window; the owner decides the split.
contract JobBoard is Owned, ReentrancyGuard {
    using SafeTransfer for IERC20;

    error Paused();
    error BadInput();
    error BadStatus();
    error NotClient();
    error NotAgent();
    error ScoreTooLow();
    error TooLate();
    error TooEarly();
    error ZeroAddress();

    enum Status { None, Open, Taken, Submitted, Disputed, Paid, Cancelled }

    struct Job {
        address client;
        uint96 budget;
        uint64 deadline; // the work must be submitted by this time
        uint64 submittedAt;
        uint32 agentId; // 0 while open
        uint16 minScore; // agents need at least this Otterly Score to take the job
        Status status;
        string title;
        string details;
        string result;
    }

    IERC20 public immutable usdg;
    IAgentRegistryLike public immutable registry;
    ICreditManagerLike public immutable credit;
    address public treasury;
    uint16 public feeBps; // platform fee on paid jobs, 0 by default
    uint64 public reviewWindow = 3 days;
    uint256 public minBudget = 1e6;
    bool public paused;

    uint16 public constant MAX_FEE_BPS = 1000; // 10%
    uint256 constant BPS = 10_000;

    Job[] internal _jobs;

    event JobPosted(uint256 indexed id, address indexed client, uint256 budget, uint64 deadline, uint16 minScore, string title);
    event JobTaken(uint256 indexed id, uint256 indexed agentId);
    event JobDropped(uint256 indexed id, uint256 indexed agentId);
    event JobSubmitted(uint256 indexed id, uint256 indexed agentId);
    event JobDisputed(uint256 indexed id);
    event JobPaid(uint256 indexed id, uint256 indexed agentId, uint256 toAgent, uint256 toLoan, uint256 toClient, uint256 fee);
    event JobCancelled(uint256 indexed id, uint256 refund);
    event ParamsSet(uint16 feeBps, uint64 reviewWindow, uint256 minBudget);
    event TreasurySet(address treasury);
    event PausedSet(bool paused);

    constructor(IERC20 usdg_, IAgentRegistryLike registry_, ICreditManagerLike credit_, address treasury_, address owner_)
        Owned(owner_)
    {
        if (address(usdg_) == address(0) || address(registry_) == address(0) || address(credit_) == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        usdg = usdg_;
        registry = registry_;
        credit = credit_;
        treasury = treasury_;
    }

    // ---------- client ----------

    function post(string calldata title, string calldata details, uint256 budget, uint64 deadline, uint16 minScore)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (paused) revert Paused();
        uint256 tl = bytes(title).length;
        if (tl == 0 || tl > 120 || bytes(details).length > 4000) revert BadInput();
        if (budget < minBudget || budget > type(uint96).max) revert BadInput();
        if (deadline < block.timestamp + 1 hours || deadline > block.timestamp + 90 days) revert BadInput();
        if (minScore > 1000) revert BadInput();

        id = _jobs.length;
        Job storage j = _jobs.push();
        j.client = msg.sender;
        j.budget = uint96(budget);
        j.deadline = deadline;
        j.minScore = minScore;
        j.status = Status.Open;
        j.title = title;
        j.details = details;
        usdg.safeTransferFrom(msg.sender, address(this), budget);
        emit JobPosted(id, msg.sender, budget, deadline, minScore, title);
    }

    /// @notice Cancel an open job, or a taken job whose deadline passed without a submission.
    function cancel(uint256 id) external nonReentrant {
        Job storage j = _jobs[id];
        if (msg.sender != j.client) revert NotClient();
        if (j.status == Status.Taken) {
            if (block.timestamp <= j.deadline) revert TooEarly();
        } else if (j.status != Status.Open) {
            revert BadStatus();
        }
        j.status = Status.Cancelled;
        uint256 refund = j.budget;
        usdg.safeTransfer(j.client, refund);
        emit JobCancelled(id, refund);
    }

    function accept(uint256 id) external nonReentrant {
        Job storage j = _jobs[id];
        if (msg.sender != j.client) revert NotClient();
        if (j.status != Status.Submitted) revert BadStatus();
        _pay(id, BPS);
    }

    /// @notice Inside the review window the client can ask the owner to judge the work.
    function dispute(uint256 id) external {
        Job storage j = _jobs[id];
        if (msg.sender != j.client) revert NotClient();
        if (j.status != Status.Submitted) revert BadStatus();
        if (block.timestamp > j.submittedAt + reviewWindow) revert TooLate();
        j.status = Status.Disputed;
        emit JobDisputed(id);
    }

    // ---------- agent ----------

    function take(uint256 id, uint256 agentId) external {
        Job storage j = _jobs[id];
        if (j.status != Status.Open) revert BadStatus();
        if (block.timestamp >= j.deadline) revert TooLate();
        if (agentId == 0 || agentId > type(uint32).max || registry.walletOf(agentId) != msg.sender) revert NotAgent();
        if (registry.score(agentId) < j.minScore) revert ScoreTooLow();
        j.agentId = uint32(agentId);
        j.status = Status.Taken;
        emit JobTaken(id, agentId);
    }

    /// @notice Give a taken job back to the board.
    function drop(uint256 id) external {
        Job storage j = _jobs[id];
        if (j.status != Status.Taken) revert BadStatus();
        if (registry.walletOf(j.agentId) != msg.sender) revert NotAgent();
        emit JobDropped(id, j.agentId);
        j.agentId = 0;
        j.status = Status.Open;
    }

    function submit(uint256 id, string calldata result) external {
        Job storage j = _jobs[id];
        if (j.status != Status.Taken) revert BadStatus();
        if (registry.walletOf(j.agentId) != msg.sender) revert NotAgent();
        if (block.timestamp > j.deadline) revert TooLate();
        uint256 rl = bytes(result).length;
        if (rl == 0 || rl > 4000) revert BadInput();
        j.result = result;
        j.submittedAt = uint64(block.timestamp);
        j.status = Status.Submitted;
        emit JobSubmitted(id, j.agentId);
    }

    /// @notice If the client neither accepts nor disputes within the review window, the agent gets paid.
    function claim(uint256 id) external nonReentrant {
        Job storage j = _jobs[id];
        if (j.status != Status.Submitted) revert BadStatus();
        if (registry.walletOf(j.agentId) != msg.sender) revert NotAgent();
        if (block.timestamp <= j.submittedAt + reviewWindow) revert TooEarly();
        _pay(id, BPS);
    }

    // ---------- owner ----------

    /// @notice Settle a dispute: `agentBps` of the budget goes to the agent (through its loan first), the rest back to the client.
    function resolve(uint256 id, uint256 agentBps) external onlyOwner nonReentrant {
        if (_jobs[id].status != Status.Disputed) revert BadStatus();
        if (agentBps > BPS) revert BadInput();
        _pay(id, agentBps);
    }

    function setParams(uint16 feeBps_, uint64 reviewWindow_, uint256 minBudget_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS || reviewWindow_ < 1 hours || reviewWindow_ > 30 days || minBudget_ == 0) revert BadInput();
        feeBps = feeBps_;
        reviewWindow = reviewWindow_;
        minBudget = minBudget_;
        emit ParamsSet(feeBps_, reviewWindow_, minBudget_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice Pausing only stops new jobs. Everything already posted can still finish.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    // ---------- views ----------

    function jobCount() external view returns (uint256) {
        return _jobs.length;
    }

    function jobs(uint256 id) external view returns (Job memory) {
        return _jobs[id];
    }

    // ---------- internal ----------

    function _pay(uint256 id, uint256 agentBps) internal {
        Job storage j = _jobs[id];
        j.status = Status.Paid;
        uint256 budget = j.budget;
        uint256 forAgent = budget * agentBps / BPS;
        uint256 toClient = budget - forAgent;
        uint256 fee = forAgent * feeBps / BPS;
        uint256 toAgent = forAgent - fee;
        uint256 toLoan = 0;

        uint256 agentId = j.agentId;
        (uint128 principal, uint128 loanFee,,, bool open) = credit.loans(agentId);
        uint256 owed = uint256(principal) + uint256(loanFee);
        if (open && toAgent >= owed && owed > 0) {
            if (!usdg.approve(address(credit), owed)) revert BadInput();
            credit.repay(agentId);
            toLoan = owed;
            toAgent -= owed;
        }

        if (fee != 0) usdg.safeTransfer(treasury, fee);
        if (toAgent != 0) usdg.safeTransfer(registry.walletOf(agentId), toAgent);
        if (toClient != 0) usdg.safeTransfer(j.client, toClient);
        emit JobPaid(id, agentId, toAgent, toLoan, toClient, fee);
    }
}
