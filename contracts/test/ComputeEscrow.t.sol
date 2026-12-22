// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20, Owned} from "../src/lib/Base.sol";
import {ComputeEscrow} from "../src/ComputeEscrow.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

contract ComputeEscrowTest is Test {
    uint256 constant U = 1e6;

    MockUSDC usdc;
    ComputeEscrow esc;

    address admin = makeAddr("admin");
    address treasury = makeAddr("treasury");
    address op = makeAddr("operator");
    address buyer = makeAddr("buyer");
    address stranger = makeAddr("stranger");

    function setUp() public {
        usdc = new MockUSDC();
        esc = new ComputeEscrow(IERC20(address(usdc)), treasury, op, admin);
        usdc.mint(buyer, 500 * U);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
    }

    function _open(uint256 budget) internal returns (uint256) {
        vm.prank(buyer);
        return esc.open("RTX4090", budget, 2);
    }

    function test_openLocksBudget() public {
        uint256 id = _open(10 * U);
        assertEq(id, 0);
        assertEq(usdc.balanceOf(address(esc)), 10 * U);
        ComputeEscrow.Session memory s = esc.sessions(id);
        assertEq(s.buyer, buyer);
        assertEq(s.budget, 10 * U);
        assertEq(s.gpu, bytes32("RTX4090"));
        assertEq(s.deadline, block.timestamp + 2 hours + 1 days);
        assertEq(uint8(s.status), uint8(ComputeEscrow.Status.Open));
    }

    function test_settleSplitsUsedAndRefund() public {
        uint256 id = _open(10 * U);
        vm.prank(op);
        esc.settle(id, 3_250_000);
        assertEq(usdc.balanceOf(treasury), 3_250_000);
        assertEq(usdc.balanceOf(buyer), 490 * U + 6_750_000);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(esc.sessions(id).used, 3_250_000);
    }

    function test_settleZeroRefundsAll() public {
        uint256 id = _open(10 * U);
        vm.prank(op);
        esc.settle(id, 0);
        assertEq(usdc.balanceOf(buyer), 500 * U);
    }

    function test_onlyOperatorSettles() public {
        uint256 id = _open(10 * U);
        vm.expectRevert(ComputeEscrow.NotOperator.selector);
        vm.prank(stranger);
        esc.settle(id, 1);
    }

    function test_cannotSettleMoreThanBudgetOrTwice() public {
        uint256 id = _open(10 * U);
        vm.startPrank(op);
        vm.expectRevert(ComputeEscrow.TooMuch.selector);
        esc.settle(id, 10 * U + 1);
        esc.settle(id, 10 * U);
        vm.expectRevert(ComputeEscrow.NotOpen.selector);
        esc.settle(id, 0);
        vm.stopPrank();
    }

    function test_refundOnlyAfterDeadline() public {
        uint256 id = _open(10 * U);
        vm.prank(buyer);
        vm.expectRevert(ComputeEscrow.TooEarly.selector);
        esc.refund(id);

        vm.warp(block.timestamp + 2 hours + 1 days + 1);
        vm.prank(stranger);
        vm.expectRevert(ComputeEscrow.NotBuyer.selector);
        esc.refund(id);

        vm.prank(buyer);
        esc.refund(id);
        assertEq(usdc.balanceOf(buyer), 500 * U);

        vm.prank(op);
        vm.expectRevert(ComputeEscrow.NotOpen.selector);
        esc.settle(id, 1);
    }

    function test_rejectsBadInputs() public {
        vm.startPrank(buyer);
        vm.expectRevert(ComputeEscrow.BadGpu.selector);
        esc.open("TPU", 10 * U, 1);
        vm.expectRevert(ComputeEscrow.BadAmount.selector);
        esc.open("H100", U - 1, 1);
        vm.expectRevert(ComputeEscrow.BadAmount.selector);
        esc.open("H100", 1_000 * U + 1, 1);
        vm.expectRevert(ComputeEscrow.BadDuration.selector);
        esc.open("H100", 10 * U, 0);
        vm.expectRevert(ComputeEscrow.BadDuration.selector);
        esc.open("H100", 10 * U, 73);
        vm.stopPrank();
    }

    function test_pauseBlocksOnlyOpen() public {
        uint256 id = _open(10 * U);
        vm.prank(admin);
        esc.setPaused(true);
        vm.prank(buyer);
        vm.expectRevert(ComputeEscrow.Paused.selector);
        esc.open("H100", 10 * U, 1);
        vm.prank(op);
        esc.settle(id, U);
    }

    function test_ownerControls() public {
        vm.expectRevert(Owned.NotOwner.selector);
        vm.prank(stranger);
        esc.setOperator(stranger);

        vm.startPrank(admin);
        esc.setOperator(stranger);
        esc.setGpu("L40S", true);
        esc.setParams(2 * U, 50 * U, 24, 2 hours);
        vm.stopPrank();
        assertEq(esc.operator(), stranger);
        assertTrue(esc.gpuAllowed("L40S"));
        assertEq(esc.maxBudget(), 50 * U);
    }
}
