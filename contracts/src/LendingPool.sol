// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer, Owned, ReentrancyGuard} from "./lib/Base.sol";

/// @title Otterly lending pool
/// @notice Lenders deposit USDC for shares. The credit manager borrows from the pool
/// and pays back principal plus the lenders' cut of each fee, which raises the share price.
contract LendingPool is Owned, ReentrancyGuard {
    using SafeTransfer for IERC20;

    error ManagerLocked();

    error ZeroManager();

    error NotManager();
    error ZeroAmount();
    error NotEnoughLiquidity();

    /// @dev Virtual shares and assets stop the first-depositor share inflation trick.
    uint256 private constant VIRTUAL_SHARES = 1e6;
    uint256 private constant VIRTUAL_ASSETS = 1;

    IERC20 public immutable asset;
    address public manager;

    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    uint256 public totalBorrowed;

    event Deposit(address indexed lender, uint256 assets, uint256 shares);
    event Withdraw(address indexed lender, uint256 assets, uint256 shares);
    event Lent(address indexed to, uint256 amount);
    event Returned(uint256 principal, uint256 earned);
    event WrittenOff(uint256 principal, uint256 recovered);
    event ManagerSet(address indexed manager);

    constructor(IERC20 asset_, address initialOwner) Owned(initialOwner) {
        asset = asset_;
    }

    modifier onlyManager() {
        if (msg.sender != manager) revert NotManager();
        _;
    }

    /// @notice Set once, at deployment. After that nobody, not even the owner, can point the manager elsewhere.
    function setManager(address m) external onlyOwner {
        if (manager != address(0)) revert ManagerLocked();
        if (m == address(0)) revert ZeroManager();
        manager = m;
        emit ManagerSet(m);
    }

    // ---------- views ----------

    function totalAssets() public view returns (uint256) {
        return asset.balanceOf(address(this)) + totalBorrowed;
    }

    function liquidity() public view returns (uint256) {
        return asset.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return assets * (totalShares + VIRTUAL_SHARES) / (totalAssets() + VIRTUAL_ASSETS);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return shares * (totalAssets() + VIRTUAL_ASSETS) / (totalShares + VIRTUAL_SHARES);
    }

    function balanceOfAssets(address lender) external view returns (uint256) {
        return convertToAssets(sharesOf[lender]);
    }

    // ---------- lenders ----------

    function deposit(uint256 assets) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = convertToShares(assets);
        if (shares == 0) revert ZeroAmount();
        sharesOf[msg.sender] += shares;
        totalShares += shares;
        asset.safeTransferFrom(msg.sender, address(this), assets);
        emit Deposit(msg.sender, assets, shares);
    }

    function withdraw(uint256 shares) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        assets = convertToAssets(shares);
        if (assets > liquidity()) revert NotEnoughLiquidity();
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        asset.safeTransfer(msg.sender, assets);
        emit Withdraw(msg.sender, assets, shares);
    }

    // ---------- credit manager ----------

    function lend(address to, uint256 amount) external onlyManager nonReentrant {
        if (amount > liquidity()) revert NotEnoughLiquidity();
        totalBorrowed += amount;
        asset.safeTransfer(to, amount);
        emit Lent(to, amount);
    }

    /// @notice Called after the manager has sent `principal + earned` to this pool.
    function onReturn(uint256 principal, uint256 earned) external onlyManager {
        totalBorrowed -= principal;
        emit Returned(principal, earned);
    }

    /// @notice A loan that could not be fully recovered. `recovered` has already been sent here.
    function writeOff(uint256 principal, uint256 recovered) external onlyManager {
        totalBorrowed -= principal;
        emit WrittenOff(principal, recovered);
    }
}
