export {};

export interface ApplicationFilterConfig {
    minLevel: number;
    requireOwnLevel: boolean;
    ownLevel: number;
    harvestStealEnabled: boolean;
    harvestPart: number;
    stealPart: number;
}

export interface FilterDecision {
    action: 'accept' | 'reject';
    reason?: string;
}

function isHarvestStealFilterEnabled(config: ApplicationFilterConfig): boolean {
    return !!config.harvestStealEnabled && Number(config.harvestPart) > 0;
}

function effectiveMinLevel(config: ApplicationFilterConfig): number {
    const manual = Math.max(0, Number(config.minLevel) || 0);
    const own = config.requireOwnLevel ? Math.max(0, Number(config.ownLevel) || 0) : 0;
    return Math.max(manual, own);
}

function evaluateLevelFilter(applicantLevel: number, config: ApplicationFilterConfig): FilterDecision {
    const minLevel = effectiveMinLevel(config);
    if (minLevel <= 0) return { action: 'accept' };

    const level = Math.max(0, Number(applicantLevel) || 0);
    if (level >= minLevel) return { action: 'accept' };

    const parts: string[] = [];
    const manual = Math.max(0, Number(config.minLevel) || 0);
    if (manual > 0) parts.push(`手动最低${manual}级`);
    if (config.requireOwnLevel) parts.push(`自己${Math.max(0, Number(config.ownLevel) || 0)}级`);
    return {
        action: 'reject',
        reason: `等级 ${level} < ${minLevel}（${parts.join('，')}）`,
    };
}

/** 把底层保存的 收获:偷菜 比例换算成百分比上限（偷菜 ÷ 收获 × 100%，保留一位小数）；8:1 → 12.5。 */
function harvestStealPartsToPercent(harvestPart: number, stealPart: number): number {
    const h = Number(harvestPart);
    const s = Number(stealPart);
    if (!Number.isFinite(h) || h <= 0 || !Number.isFinite(s) || s < 0) return NaN;
    return Math.round((s / h) * 1000) / 10;
}

/** 百分比上限换算回底层保存的比例：1000 : round(percent × 10)，如 12.5 → 1000:125，50 → 1000:500。 */
function percentToHarvestStealParts(percent: number): { harvestPart: number; stealPart: number } {
    const p = Math.max(0, Math.min(1000, Number(percent) || 0));
    return { harvestPart: 1000, stealPart: Math.round(p * 10) };
}

function formatPercent(v: number): string {
    if (!Number.isFinite(v)) return '∞';
    return String(Math.round(v * 10) / 10);
}

/**
 * 收偷比口径与「手动加好友」一致：收偷比 = 偷菜 ÷ 收获 × 100%，大于上限百分比时拒绝。
 * 上限百分比由底层保存的 harvestPart : stealPart 换算（8:1 = 12.5%）。
 */
function evaluateHarvestStealFilter(
    harvestCount: number,
    stealCount: number,
    config: ApplicationFilterConfig,
): FilterDecision {
    if (!isHarvestStealFilterEnabled(config)) return { action: 'accept' };

    const harvest = Math.max(0, Number(harvestCount) || 0);
    const steal = Math.max(0, Number(stealCount) || 0);
    const harvestPart = Math.max(0, Number(config.harvestPart) || 0);
    const stealRaw = Number(config.stealPart);
    const stealPart = Number.isFinite(stealRaw) ? Math.max(0, stealRaw) : 1;

    if (steal <= 0) return { action: 'accept' };
    if (harvest > 0 && steal * harvestPart <= harvest * stealPart) return { action: 'accept' };

    const ratio = harvest > 0 ? (steal / harvest) * 100 : Infinity;
    const limit = harvestStealPartsToPercent(harvestPart, stealPart);
    return {
        action: 'reject',
        reason: `收偷比 ${formatPercent(ratio)}% > ${formatPercent(limit)}%（收获 ${harvest} / 偷菜 ${steal}）`,
    };
}

module.exports = {
    isHarvestStealFilterEnabled,
    effectiveMinLevel,
    evaluateLevelFilter,
    evaluateHarvestStealFilter,
    harvestStealPartsToPercent,
    percentToHarvestStealParts,
};
