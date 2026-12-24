const test = require('node:test');
const assert = require('node:assert/strict');
const { loadProto, types } = require('../dist/utils/proto');
const { _internal } = require('../dist/services/snow-wish-activity');
const { buildActivityGameplayBindings, resolveActivityGameplays } = require('../dist/services/activity-gameplay-registry');

test('ActivityBodyWish protobuf round-trips on ActivityData field 133', async () => {
    await loadProto();
    const payload = {
        activity: {
            activity_id: 2026122201,
            group_id: 2026122200,
            name: '雪乡围炉',
            begin_time: 1798077600,
            end_time: 1799596799,
        },
        wish: {
            total_wish_count: 23,
            special_progress: 3,
            owned_goods: [1001, 1004],
            skip_anim: true,
            settle_shown: false,
            daily_wish_count: 5,
        },
    };
    const encoded = types.GetGroupReply.encode({ group: payload }).finish();
    const decoded = types.GetGroupReply.decode(encoded).group;

    assert.equal(String(decoded.activity.activity_id), '2026122201');
    assert.equal(Number(decoded.wish.total_wish_count), 23);
    assert.equal(Number(decoded.wish.special_progress), 3);
    assert.deepEqual(decoded.wish.owned_goods.map(Number), [1001, 1004]);
    assert.equal(decoded.wish.skip_anim, true);
    assert.equal(Number(decoded.wish.daily_wish_count), 5);
});

test('buildStatusFromGroup extracts wish, shareReward milestones, shop, and claimableCount', () => {
    const nowSec = 1798100000;
    const group = {
        activity: {
            activity_id: 2026122200,
            group_id: 2026122200,
            name: '雪乡围炉',
            begin_time: 1798077600,
            end_time: 1799596799,
        },
        children: [
            {
                activity: {
                    activity_id: 2026122201,
                    group_id: 2026122200,
                    name: '雪乡围炉',
                    begin_time: 1798077600,
                    end_time: 1799596799,
                },
                wish: {
                    total_wish_count: 14,
                    special_progress: 4,
                    owned_goods: [1002],
                    daily_wish_count: 2,
                },
            },
            {
                activity: {
                    activity_id: 2026122202,
                    group_id: 2026122200,
                    name: '有福同享',
                    begin_time: 1798077600,
                    end_time: 1799596799,
                },
                share_reward: {
                    summary: {
                        current_score: 12,
                        score_item_id: 1059,
                        daily_reward: 1,
                        daily: {
                            daily_reward_claimed: false,
                            claimed_count: 1,
                            claim_limit: 3,
                        },
                        my_pool: {
                            claimed_count: 4,
                            claim_limit: 5,
                        },
                        milestones: [
                            { tier_id: 1, threshold: 5, state: 3, rewards: [{ id: 1056, count: 2 }] },
                            { tier_id: 2, threshold: 10, state: 2, rewards: [{ id: 1056, count: 5 }] },
                            { tier_id: 3, threshold: 20, state: 1, rewards: [{ id: 1056, count: 10 }] },
                        ],
                    },
                },
            },
        ],
    };

    const status = _internal.buildStatusFromGroup(
        group,
        null,
        { wishTickets: 18, stardust: 42, sharePacks: 2, seedPacks: 6 },
        nowSec,
        true,
    );

    assert.equal(status.found, true);
    assert.equal(status.active, true);
    assert.equal(status.inExchangeExtension, false);
    assert.equal(status.balances.wishTickets, 18);
    assert.equal(status.balances.stardust, 42);
    assert.equal(status.wish.totalWishCount, 14);
    assert.equal(status.wish.specialProgress, 4);
    assert.equal(status.wish.poolItems.find(item => item.goodsId === 1002).owned, true);
    assert.equal(status.wish.poolItems.find(item => item.goodsId === 1001).owned, false);
    assert.equal(status.shareReward.activityId, '2026122202');
    assert.equal(status.shareReward.score, 12);
    assert.equal(status.shareReward.canClaimMilestones, true);
    assert.equal(status.shareReward.canClaimDaily, true);
    assert.equal(status.claimableCount, 2);
});

test('activity-gameplay-registry maps 2026122200/2026122201 to snow gameplay', () => {
    const bindings = buildActivityGameplayBindings({});
    const resolved = resolveActivityGameplays(['2026122200', '2026122201'], bindings);
    assert.equal(resolved.gameplayKey, 'snow');
    assert.equal(resolved.detailTarget, 'snow');
});
