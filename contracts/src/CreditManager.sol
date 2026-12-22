// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer, Owned, ReentrancyGuard} from "./lib/Base.sol";
import {AgentRegistry} from "./AgentRegistry.sol";
import {LendingPool} from "./LendingPool.sol";

/// @title Otterly credit manager
/// @notice Backers stake USDC behind an agent. The agent borrows from the pool up to the
/// smaller of its free backer stake and its tier cap. If the agent defaults, the backer's
/// stake repays the pool, so lenders are covered first by the backer.
contract CreditManager is Owned, ReentrancyGuard {
    using SafeTransfer for IERC20;

    // ---------- errors ----------
    error NotAgentWallet();
    error NotBacker();
    error BackedByOther();
    error LoanOpen();
    error NoLoan();
    error BadAmount();
    error BadTerm();
    error OverLimit();
    error NotOverdue();
    error StakeLocked();
    error BadSplit();
    error BadTiers();
    error Paused();
    error ZeroAddress();

    // ---------- constants ----------
    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_DAYS = 1;
    uint256 public constant MAX_DAYS = 30;

    // ---------- config ----------
    IERC20 public immutable asset;
    AgentRegistry public immutable registry;
    LendingPool public immutable pool;

    uint256 public minBorrow;            // 5 USDC
    uint256 public maxBorrow;            // 500 USDC
    uint256 public feeBpsPer30Days = 100; // 1% per 30 days
    uint256 public gracePeriod = 1 days;
    uint256 public lenderShareBps = 7_000;
    uint256 public backerShareBps = 2_000;
    uint256 public creatorShareBps = 1_000;
    address public treasury;
    bool public paused;

    /// @notice Line cap by number of on-time repayments (pebbles). Last entry applies beyond.
    uint256[] public tierCaps;

    // ---------- state ----------
    struct Backing {
        address backer;
        uint256 amount; // total staked
        uint256 locked; // part of the stake covering the open loan
    }

    struct Loan {
        uint128 principal;
        uint128 fee;
        uint64 start;
        uint64 due;
        bool open;
    }

    mapping(uint256 => Backing) public backing;
    mapping(uint256 => Loan) public loans;
    uint256 public totalStaked;

    // ---------- events ----------
    event Backed(uint256 indexed agentId, address indexed backer, uint256 amount);
    event Unbacked(uint256 indexed agentId, address indexed backer, uint256 amount);
    event Borrowed(uint256 indexed agentId, address indexed wallet, uint256 principal, uint256 fee, uint256 due);
    event Repaid(uint256 indexed agentId, address indexed payer, uint256 principal, uint256 fee, bool onTime);
    event Liquidated(uint256 indexed agentId, uint256 principal, uint256 seized);
    event FeeSplitSet(uint256 lender, uint256 backer, uint256 creator);
    event TiersSet(uint256[] caps);
    event ParamsSet(uint256 minBorrow, uint256 maxBorrow, uint256 feeBpsPer30Days, uint256 gracePeriod);
    event TreasurySet(address treasury);
    event PausedSet(bool paused);

    constructor(IERC20 asset_, AgentRegistry registry_, LendingPool pool_, address treasury_, address initialOwner)
        Owned(initialOwner)
    {
        if (treasury_ == address(0)) revert ZeroAddress();
        asset = asset_;
        registry = registry_;
        pool = pool_;
        treasury = treasury_;
        uint256 unit = 10 ** asset_.decimals();
        minBorrow = 5 * unit;
        maxBorrow = 500 * unit;
        uint256[8] memory caps = [uint256(5), 10, 25, 50, 100, 200, 350, 500];
        for (uint256 i; i < caps.length; ++i) tierCaps.push(caps[i] * unit);
    }

    // ---------- backers ----------

    /// @notice Stake USDC behind an agent. One backer per agent.
    function back(uint256 agentId, uint256 amount) external nonReentrant {
        if (amount == 0) revert BadAmount();
        if (registry.walletOf(agentId) == address(0)) revert NotAgentWallet();
        Backing storage b = backing[agentId];
        if (b.backer == address(0)) b.backer = msg.sender;
        else if (b.backer != msg.sender) revert BackedByOther();
        b.amount += amount;
        totalStaked += amount;
        asset.safeTransferFrom(msg.sender, address(this), amount);
        emit Backed(agentId, msg.sender, amount);
    }

    /// @notice Take back stake that isn't covering an open loan.
    function unback(uint256 agentId, uint256 amount) external nonReentrant {
        Backing storage b = backing[agentId];
        if (b.backer != msg.sender) revert NotBacker();
        if (amount == 0 || amount > b.amount - b.locked) revert StakeLocked();
        b.amount -= amount;
        totalStaked -= amount;
        if (b.amount == 0) b.backer = address(0);
        asset.safeTransfer(msg.sender, amount);
        emit Unbacked(agentId, msg.sender, amount);
    }

    // ---------- agents ----------

    function tierCapOf(uint256 agentId) public view returns (uint256) {
        uint256 p = registry.pebblesOf(agentId);
        uint256 last = tierCaps.length - 1;
        return tierCaps[p < last ? p : last];
    }

    /// @notice What the agent can borrow right now.
    function lineOf(uint256 agentId) public view returns (uint256) {
        if (loans[agentId].open) return 0;
        Backing storage b = backing[agentId];
        uint256 free = b.amount - b.locked;
        uint256 cap = tierCapOf(agentId);
        uint256 line = free < cap ? free : cap;
        if (line > maxBorrow) line = maxBorrow;
        uint256 liq = pool.liquidity();
        return line < liq ? line : liq;
    }

    function quoteFee(uint256 amount, uint256 days_) public view returns (uint256) {
        // rounded up so the pool never loses dust
        return (amount * feeBpsPer30Days * days_ + (30 * BPS) - 1) / (30 * BPS);
    }

    function borrow(uint256 agentId, uint256 amount, uint256 days_) external nonReentrant {
        if (paused) revert Paused();
        address wallet = registry.walletOf(agentId);
        if (msg.sender != wallet) revert NotAgentWallet();
        if (loans[agentId].open) revert LoanOpen();
        if (amount < minBorrow || amount > maxBorrow) revert BadAmount();
        if (days_ < MIN_DAYS || days_ > MAX_DAYS) revert BadTerm();
        if (amount > lineOf(agentId)) revert OverLimit();

        uint256 fee = quoteFee(amount, days_);
        uint256 due = block.timestamp + days_ * 1 days;
        loans[agentId] = Loan({principal: uint128(amount), fee: uint128(fee), start: uint64(block.timestamp), due: uint64(due), open: true});
        backing[agentId].locked += amount;

        pool.lend(wallet, amount);
        emit Borrowed(agentId, wallet, amount, fee, due);
    }

    /// @notice Anyone can repay an agent's loan (for example a client paying on its behalf).
    function repay(uint256 agentId) external nonReentrant {
        Loan memory l = loans[agentId];
        if (!l.open) revert NoLoan();
        bool onTime = block.timestamp <= l.due;

        uint256 principal = l.principal;
        uint256 fee = l.fee;
        uint256 toBacker = fee * backerShareBps / BPS;
        uint256 toCreator = fee * creatorShareBps / BPS;
        uint256 toLenders = fee - toBacker - toCreator;

        delete loans[agentId];
        Backing storage b = backing[agentId];
        b.locked -= principal;

        asset.safeTransferFrom(msg.sender, address(pool), principal + toLenders);
        if (toBacker != 0) asset.safeTransferFrom(msg.sender, b.backer, toBacker);
        if (toCreator != 0) asset.safeTransferFrom(msg.sender, treasury, toCreator);

        pool.onReturn(principal, toLenders);
        registry.recordRepay(agentId, principal, onTime);
        emit Repaid(agentId, msg.sender, principal, fee, onTime);
    }

    /// @notice After the due date plus the grace period, anyone can make the backer's stake repay the pool.
    function liquidate(uint256 agentId) external nonReentrant {
        Loan memory l = loans[agentId];
        if (!l.open) revert NoLoan();
        if (block.timestamp <= uint256(l.due) + gracePeriod) revert NotOverdue();

        uint256 principal = l.principal;
        Backing storage b = backing[agentId];
        uint256 seized = principal <= b.amount ? principal : b.amount;

        delete loans[agentId];
        b.locked -= (principal <= b.locked ? principal : b.locked);
        b.amount -= seized;
        totalStaked -= seized;
        if (b.amount == 0) b.backer = address(0);

        asset.safeTransfer(address(pool), seized);
        if (seized == principal) pool.onReturn(principal, 0);
        else pool.writeOff(principal, seized);
        registry.recordDefault(agentId, principal);
        emit Liquidated(agentId, principal, seized);
    }

    // ---------- owner ----------

    function setFeeSplit(uint256 lender, uint256 backer_, uint256 creator) external onlyOwner {
        if (lender + backer_ + creator != BPS) revert BadSplit();
        lenderShareBps = lender;
        backerShareBps = backer_;
        creatorShareBps = creator;
        emit FeeSplitSet(lender, backer_, creator);
    }

    function setTiers(uint256[] calldata caps) external onlyOwner {
        if (caps.length == 0) revert BadTiers();
        for (uint256 i = 1; i < caps.length; ++i) if (caps[i] < caps[i - 1]) revert BadTiers();
        delete tierCaps;
        for (uint256 i; i < caps.length; ++i) tierCaps.push(caps[i]);
        emit TiersSet(caps);
    }

    function setParams(uint256 minBorrow_, uint256 maxBorrow_, uint256 feeBpsPer30Days_, uint256 gracePeriod_) external onlyOwner {
        if (minBorrow_ == 0 || minBorrow_ > maxBorrow_ || feeBpsPer30Days_ > 1_000 || gracePeriod_ > 7 days) revert BadAmount();
        minBorrow = minBorrow_;
        maxBorrow = maxBorrow_;
        feeBpsPer30Days = feeBpsPer30Days_;
        gracePeriod = gracePeriod_;
        emit ParamsSet(minBorrow_, maxBorrow_, feeBpsPer30Days_, gracePeriod_);
    }

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert ZeroAddress();
        treasury = t;
        emit TreasurySet(t);
    }

    /// @notice Pausing only stops new loans. Repaying, liquidating and unbacking always work.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    function tierCount() external view returns (uint256) {
        return tierCaps.length;
    }
}
