import type { ActivityRouteContext } from './types';

/** 雪乡围炉详情页（状态读取 + 手动领取免费/福气值奖励） */
export function mountSnowWishActivityRoutes({ app, ctx, withAccount, mountGet }: ActivityRouteContext): void {
    mountGet('/api/activity-center/snow-wish', 'getSnowWishStatus');
    app.post('/api/activity-center/snow-wish/claim', withAccount((accountId: string) => ctx.provider.claimSnowWishRewards(accountId)));
}
