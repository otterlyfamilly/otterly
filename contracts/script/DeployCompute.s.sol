// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "../src/lib/Base.sol";
import {ComputeEscrow} from "../src/ComputeEscrow.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// @notice Deploys ComputeEscrow on a local or test chain. For Base mainnet use DeployBase.s.sol.
/// Env:
///   PRIVATE_KEY   deployer key (becomes the owner)
///   OPERATOR      address of the compute server's wallet (settles sessions)
///   USDC_ADDRESS  USDC token. A MockUSDC is deployed when empty.
///   TREASURY      receives what buyers pay for GPU time (defaults to the deployer)
///   NEW_OWNER     optional; starts a two-step ownership handover to this address
contract DeployCompute is Script {

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address operator = vm.envAddress("OPERATOR");
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        address treasury = vm.envOr("TREASURY", deployer);
        address newOwner = vm.envOr("NEW_OWNER", address(0));

        require(block.chainid != 8453, "use DeployBase.s.sol on Base mainnet");

        vm.startBroadcast(pk);
        if (usdcAddr == address(0)) usdcAddr = address(new MockUSDC());
        ComputeEscrow esc = new ComputeEscrow(IERC20(usdcAddr), treasury, operator, deployer);
        if (newOwner != address(0)) esc.transferOwnership(newOwner);
        vm.stopBroadcast();

        console2.log("Chain         ", block.chainid);
        console2.log("USDC          ", usdcAddr);
        console2.log("ComputeEscrow ", address(esc));
        console2.log("Operator      ", operator);
        console2.log("Treasury      ", treasury);
        console2.log("Owner         ", deployer);
        if (newOwner != address(0)) console2.log("PendingOwner  ", newOwner);
    }
}
