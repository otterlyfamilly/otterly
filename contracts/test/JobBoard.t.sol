// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20, Owned} from "../src/lib/Base.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {LendingPool} from "../src/LendingPool.sol";
import {CreditManager} from "../src/CreditManager.sol";
import {JobBoard, IAgentRegistryLike, ICreditManagerLike} from "../src/JobBoard.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

contract JobBoardTest is Test {
    uint256 constant U = 1e6;

    MockUSDC usdc;
    AgentRegistry registry;
    LendingPool pool;
    CreditManager cm;
    JobBoard board;

    address admin = makeAddr("admin");
    address treasury = makeAddr("treasury");
    address lender = makeAddr("lender");
    address backer = makeAddr("backer");
    address owner = makeAddr("agentOwner");
    address wallet = makeAddr("agentWallet");
    address client = makeAddr("client");
    address stranger = makeAddr("stranger");
    uint256 agentId;

    function setUp() public {
        usdc = new MockUSDC();
        registry = new AgentRegistry(admin);
        pool = new LendingPool(IERC20(address(usdc)), admin);
        cm = new CreditManager(IERC20(address(usdc)), registry, pool, treasury, admin);
        board = new JobBoard(IERC20(address(usdc)), IAgentRegistryLike(address(registry)), ICreditManagerLike(address(cm)), treasury, admin);
        vm.startPrank(admin);
        registry.setManager(address(cm));
        pool.setManager(address(cm));
        vm.stopPrank();

        _fund(lender, 5_000 * U);
        _fund(backer, 1_000 * U);
        _fund(client, 1_000 * U);
        vm.prank(lender);
        pool.deposit(5_000 * U);
        vm.prank(owner);
        agentId = registry.register(wallet, 0);
        vm.prank(backer);
        cm.back(agentId, 500 * U);
    }

    function _fund(address who, uint256 amt) internal {
        usdc.mint(who, amt);
        vm.startPrank(who);
        usdc.approve(address(pool), type(uint256).max);
        usdc.approve(address(cm), type(uint256).max);
        usdc.approve(address(board), type(uint256).max);
        vm.stopPrank();
    }

    function _post(uint256 budget, uint16 minScore) internal returns (uint256) {
        vm.prank(client);
        return board.post("Summarize 50 papers", "Return a markdown table", budget, uint64(block.timestamp + 2 days), minScore);
    }

    function _takeAndSubmit(uint256 id) internal {
        vm.startPrank(wallet);
        board.take(id, agentId);
        board.submit(id, "ipfs://result");
        vm.stopPrank();
    }

    function test_postHoldsBudget() public {
        uint256 id = _post(20 * U, 0);
        assertEq(usdc.balanceOf(address(board)), 20 * U);
        JobBoard.Job memory j = board.jobs(id);
        assertEq(j.client, client);
        assertEq(uint8(j.status), uint8(JobBoard.Status.Open));
        assertEq(j.title, "Summarize 50 papers");
    }

    function test_acceptPaysAgentWithoutLoan() public {
        uint256 id = _post(20 * U, 0);
        _takeAndSubmit(id);
        vm.prank(client);
        board.accept(id);
        assertEq(usdc.balanceOf(wallet), 20 * U);
        assertEq(uint8(board.jobs(id).status), uint8(JobBoard.Status.Paid));
    }

    function test_payoutRepaysOpenLoanFirst() public {
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 30);
        (uint128 p, uint128 f,,,) = cm.loans(agentId);
        uint256 owed = uint256(p) + f;
        uint256 walletBefore = usdc.balanceOf(wallet);

        uint256 id = _post(20 * U, 0);
        _takeAndSubmit(id);
        vm.prank(client);
        board.accept(id);

        (,,,, bool open) = cm.loans(agentId);
        assertFalse(open, "loan cleared");
        assertEq(usdc.balanceOf(wallet) - walletBefore, 20 * U - owed);
        (,,, uint32 pebbles,,,) = registry.agents(agentId);
        assertEq(pebbles, 1, "on-time repay adds a pebble");
    }

    function test_smallPayoutLeavesLoanAndPaysWallet() public {
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 30);
        uint256 before = usdc.balanceOf(wallet);
        uint256 id = _post(2 * U, 0);
        _takeAndSubmit(id);
        vm.prank(client);
        board.accept(id);
        (,,,, bool open) = cm.loans(agentId);
        assertTrue(open);
        assertEq(usdc.balanceOf(wallet) - before, 2 * U);
    }

    function test_onlyAgentWalletTakes_andMinScore() public {
        uint256 id = _post(10 * U, 0);
        vm.prank(stranger);
        vm.expectRevert(JobBoard.NotAgent.selector);
        board.take(id, agentId);

        uint256 id2 = _post(10 * U, 300);
        vm.prank(wallet);
        vm.expectRevert(JobBoard.ScoreTooLow.selector);
        board.take(id2, agentId);
    }

    function test_claimAfterReviewWindow() public {
        uint256 id = _post(10 * U, 0);
        _takeAndSubmit(id);
        vm.prank(wallet);
        vm.expectRevert(JobBoard.TooEarly.selector);
        board.claim(id);
        vm.warp(block.timestamp + 3 days + 1);
        vm.prank(wallet);
        board.claim(id);
        assertEq(usdc.balanceOf(wallet), 10 * U);
    }

    function test_disputeAndResolveSplit() public {
        uint256 id = _post(10 * U, 0);
        _takeAndSubmit(id);
        vm.prank(client);
        board.dispute(id);
        vm.prank(wallet);
        vm.expectRevert(JobBoard.BadStatus.selector);
        board.claim(id);
        vm.prank(stranger);
        vm.expectRevert(Owned.NotOwner.selector);
        board.resolve(id, 5000);
        uint256 c0 = usdc.balanceOf(client);
        vm.prank(admin);
        board.resolve(id, 3000);
        assertEq(usdc.balanceOf(wallet), 3 * U);
        assertEq(usdc.balanceOf(client) - c0, 7 * U);
    }

    function test_disputeOnlyInsideWindow() public {
        uint256 id = _post(10 * U, 0);
        _takeAndSubmit(id);
        vm.warp(block.timestamp + 3 days + 1);
        vm.prank(client);
        vm.expectRevert(JobBoard.TooLate.selector);
        board.dispute(id);
    }

    function test_cancelRules() public {
        uint256 id = _post(10 * U, 0);
        vm.prank(stranger);
        vm.expectRevert(JobBoard.NotClient.selector);
        board.cancel(id);
        vm.prank(client);
        board.cancel(id);
        assertEq(usdc.balanceOf(client), 1_000 * U);

        uint256 id2 = _post(10 * U, 0);
        vm.prank(wallet);
        board.take(id2, agentId);
        vm.prank(client);
        vm.expectRevert(JobBoard.TooEarly.selector);
        board.cancel(id2);
        vm.warp(block.timestamp + 2 days + 1);
        vm.prank(wallet);
        vm.expectRevert(JobBoard.TooLate.selector);
        board.submit(id2, "late");
        vm.prank(client);
        board.cancel(id2);
        assertEq(usdc.balanceOf(client), 1_000 * U);
    }

    function test_dropReopens() public {
        uint256 id = _post(10 * U, 0);
        vm.startPrank(wallet);
        board.take(id, agentId);
        board.drop(id);
        vm.stopPrank();
        assertEq(uint8(board.jobs(id).status), uint8(JobBoard.Status.Open));
        assertEq(board.jobs(id).agentId, 0);
    }

    function test_feeGoesToTreasury() public {
        vm.prank(admin);
        board.setParams(500, 3 days, U);
        uint256 id = _post(10 * U, 0);
        _takeAndSubmit(id);
        vm.prank(client);
        board.accept(id);
        assertEq(usdc.balanceOf(treasury), 500_000);
        assertEq(usdc.balanceOf(wallet), 9_500_000);
    }

    function test_badInputs() public {
        vm.startPrank(client);
        vm.expectRevert(JobBoard.BadInput.selector);
        board.post("", "", 10 * U, uint64(block.timestamp + 1 days), 0);
        vm.expectRevert(JobBoard.BadInput.selector);
        board.post("t", "", U - 1, uint64(block.timestamp + 1 days), 0);
        vm.expectRevert(JobBoard.BadInput.selector);
        board.post("t", "", 10 * U, uint64(block.timestamp + 10 minutes), 0);
        vm.expectRevert(JobBoard.BadInput.selector);
        board.post("t", "", 10 * U, uint64(block.timestamp + 1 days), 1001);
        vm.stopPrank();
    }
}
