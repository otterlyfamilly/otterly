// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "../src/lib/Base.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {LendingPool} from "../src/LendingPool.sol";
import {CreditManager} from "../src/CreditManager.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

contract OtterlyTest is Test {
    uint256 constant U = 1e6; // 1 USDC

    MockUSDC usdc;
    AgentRegistry registry;
    LendingPool pool;
    CreditManager cm;

    address admin = makeAddr("admin");
    address treasury = makeAddr("treasury");
    address lender = makeAddr("lender");
    address backer = makeAddr("backer");
    address owner = makeAddr("agentOwner");
    address wallet = makeAddr("agentWallet");
    address stranger = makeAddr("stranger");

    uint256 agentId;

    function setUp() public {
        usdc = new MockUSDC();
        registry = new AgentRegistry(admin);
        pool = new LendingPool(IERC20(address(usdc)), admin);
        cm = new CreditManager(IERC20(address(usdc)), registry, pool, treasury, admin);
        vm.startPrank(admin);
        registry.setManager(address(cm));
        pool.setManager(address(cm));
        vm.stopPrank();

        _fund(lender, 10_000 * U);
        _fund(backer, 2_000 * U);
        _fund(wallet, 100 * U); // to pay fees
        _fund(stranger, 1_000 * U);

        vm.prank(lender);
        pool.deposit(5_000 * U);

        vm.prank(owner);
        agentId = registry.register(wallet, 42);
    }

    function _fund(address who, uint256 amt) internal {
        usdc.mint(who, amt);
        vm.startPrank(who);
        usdc.approve(address(pool), type(uint256).max);
        usdc.approve(address(cm), type(uint256).max);
        vm.stopPrank();
    }

    function _back(uint256 amt) internal {
        vm.prank(backer);
        cm.back(agentId, amt);
    }

    // ---------- registry ----------

    function test_register_and_wallet_taken() public {
        (address o, address w, uint256 id,,,,) = registry.agents(agentId);
        assertEq(o, owner);
        assertEq(w, wallet);
        assertEq(id, 42);
        vm.prank(stranger);
        vm.expectRevert(AgentRegistry.WalletTaken.selector);
        registry.register(wallet, 1);
    }

    function test_manager_is_locked_after_setup() public {
        vm.startPrank(admin);
        vm.expectRevert(LendingPool.ManagerLocked.selector);
        pool.setManager(admin);
        vm.expectRevert(AgentRegistry.ManagerLocked.selector);
        registry.setManager(admin);
        vm.stopPrank();
    }

    function test_only_manager_writes_record() public {
        vm.expectRevert(AgentRegistry.NotManager.selector);
        registry.recordRepay(agentId, 5 * U, true);
    }

    // ---------- line limits ----------

    function test_new_agent_line_is_first_tier() public {
        _back(1_000 * U);
        assertEq(cm.lineOf(agentId), 5 * U);
    }

    function test_line_capped_by_stake() public {
        _back(3 * U);
        assertEq(cm.lineOf(agentId), 3 * U);
        vm.prank(wallet);
        vm.expectRevert(CreditManager.BadAmount.selector); // under the 5 USDC minimum
        cm.borrow(agentId, 3 * U, 7);
    }

    function test_cannot_borrow_without_backer() public {
        vm.prank(wallet);
        vm.expectRevert(CreditManager.OverLimit.selector);
        cm.borrow(agentId, 5 * U, 7);
    }

    function test_borrow_over_tier_reverts() public {
        _back(1_000 * U);
        vm.prank(wallet);
        vm.expectRevert(CreditManager.OverLimit.selector);
        cm.borrow(agentId, 10 * U, 7);
    }

    function test_only_agent_wallet_borrows() public {
        _back(100 * U);
        vm.prank(stranger);
        vm.expectRevert(CreditManager.NotAgentWallet.selector);
        cm.borrow(agentId, 5 * U, 7);
    }

    function test_term_bounds() public {
        _back(100 * U);
        vm.startPrank(wallet);
        vm.expectRevert(CreditManager.BadTerm.selector);
        cm.borrow(agentId, 5 * U, 0);
        vm.expectRevert(CreditManager.BadTerm.selector);
        cm.borrow(agentId, 5 * U, 31);
        vm.stopPrank();
    }

    // ---------- borrow and repay ----------

    function test_fee_math() public view {
        assertEq(cm.quoteFee(300 * U, 30), 3 * U);          // 1% for 30 days
        assertEq(cm.quoteFee(300 * U, 15), 15 * U / 10);    // half
        assertEq(cm.quoteFee(5 * U, 1), 1_667);             // 5 * 1% / 30, rounded up
    }

    function test_borrow_then_repay_on_time() public {
        _back(100 * U);
        uint256 walletBefore = usdc.balanceOf(wallet);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 30);
        assertEq(usdc.balanceOf(wallet), walletBefore + 5 * U);
        assertEq(pool.totalBorrowed(), 5 * U);

        // second loan while one is open is refused
        vm.prank(wallet);
        vm.expectRevert(CreditManager.LoanOpen.selector);
        cm.borrow(agentId, 5 * U, 30);

        // stake covering the loan can't be pulled
        vm.prank(backer);
        vm.expectRevert(CreditManager.StakeLocked.selector);
        cm.unback(agentId, 100 * U);

        uint256 fee = cm.quoteFee(5 * U, 30); // 0.05 USDC
        uint256 backerBefore = usdc.balanceOf(backer);
        uint256 poolAssetsBefore = pool.totalAssets();

        vm.warp(block.timestamp + 10 days);
        vm.prank(wallet);
        cm.repay(agentId);

        assertEq(pool.totalBorrowed(), 0);
        assertEq(usdc.balanceOf(backer) - backerBefore, fee * 2_000 / 10_000);
        assertEq(usdc.balanceOf(treasury), fee * 1_000 / 10_000);
        assertEq(pool.totalAssets() - poolAssetsBefore, fee - fee * 2_000 / 10_000 - fee * 1_000 / 10_000);

        (,,, uint32 pebbles, uint32 late,,) = registry.agents(agentId);
        assertEq(pebbles, 1);
        assertEq(late, 0);
        assertEq(cm.tierCapOf(agentId), 10 * U); // line grew
        assertGt(registry.score(agentId), 0);
    }

    function test_line_grows_through_tiers() public {
        _back(1_000 * U);
        uint256[8] memory caps = [uint256(5), 10, 25, 50, 100, 200, 350, 500];
        for (uint256 i; i < 8; ++i) {
            assertEq(cm.tierCapOf(agentId), caps[i] * U);
            vm.prank(wallet);
            cm.borrow(agentId, caps[i] * U, 1);
            usdc.mint(wallet, 10 * U); // cover the fee
            vm.prank(wallet);
            cm.repay(agentId);
        }
        assertEq(cm.tierCapOf(agentId), 500 * U); // stays at the top tier
        assertEq(registry.pebblesOf(agentId), 8);
    }

    function test_someone_else_can_repay() public {
        _back(100 * U);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 7);
        vm.prank(stranger);
        cm.repay(agentId);
        assertEq(registry.pebblesOf(agentId), 1);
    }

    function test_late_repay_counts_as_late() public {
        _back(100 * U);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 7);
        vm.warp(block.timestamp + 8 days);
        vm.prank(wallet);
        cm.repay(agentId);
        (,,, uint32 pebbles, uint32 late,,) = registry.agents(agentId);
        assertEq(pebbles, 0);
        assertEq(late, 1);
    }

    // ---------- default ----------

    function test_liquidate_uses_backer_stake() public {
        _back(100 * U);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 7);

        uint256 poolAssets = pool.totalAssets();

        vm.warp(block.timestamp + 7 days + 1 days); // inside grace
        vm.expectRevert(CreditManager.NotOverdue.selector);
        cm.liquidate(agentId);

        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        cm.liquidate(agentId);

        assertEq(pool.totalBorrowed(), 0);
        assertEq(pool.totalAssets(), poolAssets); // lenders lost nothing
        (, uint256 staked, uint256 locked) = cm.backing(agentId);
        assertEq(staked, 95 * U);
        assertEq(locked, 0);
        (,,,,, uint32 defaults,) = registry.agents(agentId);
        assertEq(defaults, 1);
    }

    // ---------- pool ----------

    function test_lender_earns_yield() public {
        _back(100 * U);
        uint256 before = pool.balanceOfAssets(lender);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 30);
        vm.prank(wallet);
        cm.repay(agentId);
        assertGt(pool.balanceOfAssets(lender), before);

        uint256 shares = pool.sharesOf(lender);
        vm.prank(lender);
        uint256 out = pool.withdraw(shares);
        assertGt(out, 5_000 * U);
    }

    function test_withdraw_limited_by_liquidity() public {
        // a second lender, and the first one tries to pull more than what's left
        _back(1_000 * U);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 7);
        uint256 shares = pool.sharesOf(lender);
        vm.prank(lender);
        vm.expectRevert(LendingPool.NotEnoughLiquidity.selector);
        pool.withdraw(shares);
    }

    // ---------- admin ----------

    function test_pause_blocks_borrow_only() public {
        _back(100 * U);
        vm.prank(wallet);
        cm.borrow(agentId, 5 * U, 7);
        vm.prank(admin);
        cm.setPaused(true);
        vm.prank(wallet);
        cm.repay(agentId); // still works
        vm.prank(wallet);
        vm.expectRevert(CreditManager.Paused.selector);
        cm.borrow(agentId, 5 * U, 7);
    }

    function test_fee_split_must_sum() public {
        vm.prank(admin);
        vm.expectRevert(CreditManager.BadSplit.selector);
        cm.setFeeSplit(5_000, 5_000, 1);
    }

    function test_only_owner_admin() public {
        vm.prank(stranger);
        vm.expectRevert();
        cm.setPaused(true);
    }
}
