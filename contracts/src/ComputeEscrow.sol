// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer, Owned, ReentrancyGuard} from "./lib/Base.sol";

/// @title ComputeEscrow
/// @notice Holds USDC for GPU sessions. A buyer opens a session and locks a budget.
/// The Otterly compute server runs the GPU and, when the session ends, settles it:
/// the used part goes to the treasury and the rest goes back to the buyer.
/// If the server never settles, the buyer takes the whole budget back after the deadline.
contract ComputeEscrow is Owned, ReentrancyGuard {
    using SafeTransfer for IERC20;

    error Paused();
    error BadAmount();
    error BadGpu();
    error BadDuration();
    error NotOperator();
    error NotBuyer();
    error NotOpen();
    error TooEarly();
    error TooMuch();
    error ZeroAddress();

    enum Status { None, Open, Settled, Refunded }

    struct Session {
        address buyer;
        uint96 budget; // USDC, 6 decimals
        bytes32 gpu; // e.g. "RTX4090", "A100-80GB", "H100"
        uint64 openedAt;
        uint64 deadline; // the server must settle by this time
        uint96 used; // set when settled
        Status status;
    }

    IERC20 public immutable usdg;
    address public treasury;
    address public operator;
    bool public paused;

    uint256 public minBudget = 1e6; // 1 USDC
    uint256 public maxBudget = 1_000e6; // 1,000 USDC
    uint64 public maxHours = 72; // longest session a buyer can ask for
    uint64 public grace = 1 days; // time after the session for the server to settle

    mapping(bytes32 => bool) public gpuAllowed;
    Session[] internal _sessions;

    event SessionOpened(uint256 indexed id, address indexed buyer, bytes32 indexed gpu, uint256 budget, uint64 deadline);
    event SessionSettled(uint256 indexed id, uint256 used, uint256 refunded);
    event SessionRefunded(uint256 indexed id, uint256 amount);
    event OperatorSet(address operator);
    event TreasurySet(address treasury);
    event GpuSet(bytes32 gpu, bool allowed);
    event ParamsSet(uint256 minBudget, uint256 maxBudget, uint64 maxHours, uint64 grace);
    event PausedSet(bool paused);

    constructor(IERC20 usdg_, address treasury_, address operator_, address owner_) Owned(owner_) {
        if (address(usdg_) == address(0) || treasury_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        usdg = usdg_;
        treasury = treasury_;
        operator = operator_;
        _setGpu("RTX4090", true);
        _setGpu("A100-80GB", true);
        _setGpu("H100", true);
    }

    // ---------- buyer ----------

    /// @notice Lock `budget` USDC for a GPU session of up to `hours_` hours.
    /// The server stops the GPU when the budget or the hours run out, whichever comes first.
    function open(bytes32 gpu, uint256 budget, uint64 hours_) external nonReentrant returns (uint256 id) {
        if (paused) revert Paused();
        if (!gpuAllowed[gpu]) revert BadGpu();
        if (budget < minBudget || budget > maxBudget) revert BadAmount();
        if (hours_ == 0 || hours_ > maxHours) revert BadDuration();

        uint64 deadline = uint64(block.timestamp) + hours_ * 1 hours + grace;
        id = _sessions.length;
        _sessions.push(Session({
            buyer: msg.sender,
            budget: uint96(budget),
            gpu: gpu,
            openedAt: uint64(block.timestamp),
            deadline: deadline,
            used: 0,
            status: Status.Open
        }));
        usdg.safeTransferFrom(msg.sender, address(this), budget);
        emit SessionOpened(id, msg.sender, gpu, budget, deadline);
    }

    /// @notice Take the whole budget back if the server has not settled by the deadline.
    function refund(uint256 id) external nonReentrant {
        Session storage s = _sessions[id];
        if (s.status != Status.Open) revert NotOpen();
        if (msg.sender != s.buyer) revert NotBuyer();
        if (block.timestamp <= s.deadline) revert TooEarly();
        s.status = Status.Refunded;
        uint256 amount = s.budget;
        usdg.safeTransfer(s.buyer, amount);
        emit SessionRefunded(id, amount);
    }

    // ---------- server ----------

    /// @notice Close a session: `used` USDC goes to the treasury, the rest back to the buyer.
    function settle(uint256 id, uint256 used) external nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        Session storage s = _sessions[id];
        if (s.status != Status.Open) revert NotOpen();
        if (used > s.budget) revert TooMuch();
        s.status = Status.Settled;
        s.used = uint96(used);
        uint256 back = s.budget - used;
        if (used > 0) usdg.safeTransfer(treasury, used);
        if (back > 0) usdg.safeTransfer(s.buyer, back);
        emit SessionSettled(id, used, back);
    }

    // ---------- views ----------

    function sessionCount() external view returns (uint256) {
        return _sessions.length;
    }

    function sessions(uint256 id) external view returns (Session memory) {
        return _sessions[id];
    }

    // ---------- owner ----------

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function setGpu(bytes32 gpu, bool allowed) external onlyOwner {
        _setGpu(gpu, allowed);
    }

    function setParams(uint256 minBudget_, uint256 maxBudget_, uint64 maxHours_, uint64 grace_) external onlyOwner {
        if (minBudget_ == 0 || minBudget_ > maxBudget_ || maxBudget_ > type(uint96).max) revert BadAmount();
        if (maxHours_ == 0 || grace_ < 1 hours) revert BadDuration();
        minBudget = minBudget_;
        maxBudget = maxBudget_;
        maxHours = maxHours_;
        grace = grace_;
        emit ParamsSet(minBudget_, maxBudget_, maxHours_, grace_);
    }

    /// @notice Pausing only stops new sessions. Settling and refunds always work.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    function _setGpu(bytes32 gpu, bool allowed) internal {
        if (gpu == bytes32(0)) revert BadGpu();
        gpuAllowed[gpu] = allowed;
        emit GpuSet(gpu, allowed);
    }
}
