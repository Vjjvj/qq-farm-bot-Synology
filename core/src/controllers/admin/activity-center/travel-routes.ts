import type { ActivityRouteContext } from './types';

/** 川蜀纪行详情页（只读状态） */
export function mountTravelActivityRoutes({ app, ctx, withAccount, mountGet }: ActivityRouteContext): void {
    mountGet('/api/activity-center/chuanshu', 'getTravelActivityStatus');
    // 宠物旅行手动出发：body { foodId, gearId, petId? }（gearId 0 = 不带玩具；petId 省略或 0 = 第一只空闲宠物）
    app.post('/api/activity-center/chuanshu/depart', withAccount((accountId: string, req) => ctx.provider.departTravel(accountId, {
        foodId: req.body?.foodId,
        gearId: req.body?.gearId,
        petId: req.body?.petId,
    })));
    // 宠物旅行手动发送同行邀请：body { gids?: number[] } 指定好友；不传 gids 或 mode:'random' 时随机邀请，可带 maxCount
    app.post('/api/activity-center/chuanshu/invite', withAccount((accountId: string, req) => ctx.provider.inviteTravel(accountId, {
        maxCount: req.body?.maxCount,
        mode: req.body?.mode,
        ...(Array.isArray(req.body?.gids) ? { gids: req.body.gids } : {}),
    })));
    // 旅行商店手动购买金币食物：body { goodsId, count }（只允许已解锁的金币商品，count 1–99）
    app.post('/api/activity-center/chuanshu/buy-goods', withAccount((accountId: string, req) => ctx.provider.buyTravelGoods(accountId, {
        goodsId: req.body?.goodsId,
        count: req.body?.count,
    })));
    // 手动领取返程结算奖励（TravelService.ClaimSettle，空请求体；只领奖不出发）
    app.post('/api/activity-center/chuanshu/claim-return', withAccount((accountId: string) => ctx.provider.claimTravelReturn(accountId)));
    // 清除红点：body { kind: 'map' | 'diary' | 'cards', id?, cardIds? }
    app.post('/api/activity-center/chuanshu/clear-red-dot', withAccount((accountId: string, req) => ctx.provider.clearTravelRedDot(accountId, {
        kind: req.body?.kind,
        id: req.body?.id ?? req.body?.cityId ?? req.body?.diaryId,
        ...(Array.isArray(req.body?.cardIds) ? { cardIds: req.body.cardIds } : {}),
    })));
}
