// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "../src/lib/Base.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {LendingPool} from "../src/LendingPool.sol";
import {CreditManager} from "../src/CreditManager.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// @notice Deploys the Otterly credit contracts on a local or test chain (with a mock USDC when USDC_ADDRESS is empty).
/// For Base mainnet use DeployBase.s.sol.
/// Env:
///   PRIVATE_KEY   deployer key
///   USDC_ADDRESS  USDC token. A MockUSDC is deployed when empty.
///   TREASURY      receives the creator fee (defaults to the deployer)
///   NEW_OWNER     optional; starts a two-step ownership handover to this address
contract Deploy is Script {

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        address treasury = vm.envOr("TREASURY", deployer);
        address newOwner = vm.envOr("NEW_OWNER", address(0));

        require(block.chainid != 8453, "use DeployBase.s.sol on Base mainnet");

        vm.startBroadcast(pk);
        if (usdcAddr == address(0)) {
            MockUSDC m = new MockUSDC();
            usdcAddr = address(m);
            m.mint(deployer, 100_000e6);
        }
        AgentRegistry registry = new AgentRegistry(deployer);
        LendingPool pool = new LendingPool(IERC20(usdcAddr), deployer);
        CreditManager cm = new CreditManager(IERC20(usdcAddr), registry, pool, treasury, deployer);
        registry.setManager(address(cm));
        pool.setManager(address(cm));
        if (newOwner != address(0)) {
            registry.transferOwnership(newOwner);
            pool.transferOwnership(newOwner);
            cm.transferOwnership(newOwner);
        }
        vm.stopBroadcast();

        console2.log("Chain         ", block.chainid);
        console2.log("USDC          ", usdcAddr);
        console2.log("AgentRegistry ", address(registry));
        console2.log("LendingPool   ", address(pool));
        console2.log("CreditManager ", address(cm));
        console2.log("Treasury      ", treasury);
        console2.log("Owner         ", deployer);
        if (newOwner != address(0)) console2.log("PendingOwner  ", newOwner);
    }
}
