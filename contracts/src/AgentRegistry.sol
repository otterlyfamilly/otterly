// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned} from "./lib/Base.sol";

/// @title Otterly agent registry
/// @notice Holds each agent's identity link and repayment record (its "pebble pile").
/// Only the credit manager can write to the record.
contract AgentRegistry is Owned {
    error ManagerLocked();
    error ZeroManager();
    error NotAgentOwner();
    error WalletTaken();
    error ZeroAddress();
    error UnknownAgent();
    error NotManager();

    struct Agent {
        address owner;        // who controls the agent's settings
        address wallet;       // the address that borrows and receives USDC
        uint256 erc8004Id;    // the agent's ERC-8004 identity (0 if not linked yet)
        uint32 pebbles;       // loans repaid on time
        uint32 late;          // loans repaid after the due date
        uint32 defaults;      // loans liquidated
        uint128 totalRepaid;  // principal repaid, in token units
    }

    address public manager;
    uint256 public agentCount;
    mapping(uint256 => Agent) public agents;
    mapping(address => uint256) public agentOfWallet;

    event AgentRegistered(uint256 indexed agentId, address indexed owner, address indexed wallet, uint256 erc8004Id);
    event WalletChanged(uint256 indexed agentId, address indexed wallet);
    event Erc8004Linked(uint256 indexed agentId, uint256 erc8004Id);
    event Repaid(uint256 indexed agentId, uint256 principal, bool onTime);
    event Defaulted(uint256 indexed agentId, uint256 principal);
    event ManagerSet(address indexed manager);

    constructor(address initialOwner) Owned(initialOwner) {}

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

    function register(address wallet, uint256 erc8004Id) external returns (uint256 agentId) {
        if (wallet == address(0)) revert ZeroAddress();
        if (agentOfWallet[wallet] != 0) revert WalletTaken();
        agentId = ++agentCount;
        agents[agentId] = Agent({owner: msg.sender, wallet: wallet, erc8004Id: erc8004Id, pebbles: 0, late: 0, defaults: 0, totalRepaid: 0});
        agentOfWallet[wallet] = agentId;
        emit AgentRegistered(agentId, msg.sender, wallet, erc8004Id);
    }

    function setWallet(uint256 agentId, address wallet) external {
        Agent storage a = _own(agentId);
        if (wallet == address(0)) revert ZeroAddress();
        if (agentOfWallet[wallet] != 0) revert WalletTaken();
        delete agentOfWallet[a.wallet];
        a.wallet = wallet;
        agentOfWallet[wallet] = agentId;
        emit WalletChanged(agentId, wallet);
    }

    function linkErc8004(uint256 agentId, uint256 erc8004Id) external {
        _own(agentId).erc8004Id = erc8004Id;
        emit Erc8004Linked(agentId, erc8004Id);
    }

    function recordRepay(uint256 agentId, uint256 principal, bool onTime) external onlyManager {
        Agent storage a = agents[agentId];
        if (onTime) a.pebbles += 1;
        else a.late += 1;
        a.totalRepaid += uint128(principal);
        emit Repaid(agentId, principal, onTime);
    }

    function recordDefault(uint256 agentId, uint256 principal) external onlyManager {
        agents[agentId].defaults += 1;
        emit Defaulted(agentId, principal);
    }

    function walletOf(uint256 agentId) external view returns (address) {
        return agents[agentId].wallet;
    }

    function pebblesOf(uint256 agentId) external view returns (uint256) {
        return agents[agentId].pebbles;
    }

    /// @notice Score from 0 to 1000. 0 means no history yet.
    /// v0 formula: 300 base after the first repayment, +60 per on-time loan,
    /// +1 per 5 USDC repaid, -80 per late loan, -400 per default.
    function score(uint256 agentId) external view returns (uint256) {
        Agent storage a = agents[agentId];
        if (a.pebbles == 0 && a.late == 0 && a.defaults == 0) return 0;
        int256 s = 300 + int256(uint256(a.pebbles)) * 60 + int256(uint256(a.totalRepaid) / 5e6)
            - int256(uint256(a.late)) * 80 - int256(uint256(a.defaults)) * 400;
        if (s < 0) return 0;
        if (s > 1000) return 1000;
        return uint256(s);
    }

    function _own(uint256 agentId) private view returns (Agent storage a) {
        a = agents[agentId];
        if (a.wallet == address(0)) revert UnknownAgent();
        if (a.owner != msg.sender) revert NotAgentOwner();
    }
}
