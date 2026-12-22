const assert = require('node:assert/strict');
const test = require('node:test');

const {
    isHarvestStealFilterEnabled,
    effectiveMinLevel,
    evaluateLevelFilter,
    evaluateHarvestStealFilter,
} = require('../dist/services/friend/application-filter');
const { harvestStealPartsToPercent, percentToHarvestStealParts } = require('../dist/services/friend/application-filter');
const { normalizeAutoAcceptHarvestStealSteal } = require('../dist/models/store/shared-state');

function config(overrides = {}) {
    return {
        minLevel: 0,
        requireOwnLevel: false,
        ownLevel: 50,
        harvestStealEnabled: true,
        harvestPart: 8,
        stealPart: 1,
        ...overrides,
    };
}

test('manual min level rejects below and accepts equal or above', () => {
    const cfg = config({ minLevel: 30 });
    assert.equal(evaluateLevelFilter(29, cfg).action, 'reject');
    assert.equal(evaluateLevelFilter(30, cfg).action, 'accept');
    assert.equal(evaluateLevelFilter(31, cfg).action, 'accept');
    assert.match(evaluateLevelFilter(10, cfg).reason, /手动最低30级/);
});

test('own-level filter rejects below self and accepts equal or above', () => {
    const cfg = config({ requireOwnLevel: true, ownLevel: 80 });
    assert.equal(evaluateLevelFilter(79, cfg).action, 'reject');
    assert.equal(evaluateLevelFilter(80, cfg).action, 'accept');
    assert.match(evaluateLevelFilter(10, cfg).reason, /自己80级/);
});

test('both level filters use the stricter threshold', () => {
    const cfg = config({ minLevel: 40, requireOwnLevel: true, ownLevel: 70 });
    assert.equal(effectiveMinLevel(cfg), 70);
    assert.equal(evaluateLevelFilter(69, cfg).action, 'reject');
    assert.equal(evaluateLevelFilter(70, cfg).action, 'accept');

    const cfgManualHigher = config({ minLevel: 90, requireOwnLevel: true, ownLevel: 70 });
    assert.equal(effectiveMinLevel(cfgManualHigher), 90);
    assert.equal(evaluateLevelFilter(89, cfgManualHigher).action, 'reject');
    assert.equal(evaluateLevelFilter(90, cfgManualHigher).action, 'accept');
});

test('level 0 disables both manual and own-level checks', () => {
    const cfg = config({ minLevel: 0, requireOwnLevel: false, ownLevel: 0 });
    assert.equal(evaluateLevelFilter(0, cfg).action, 'accept');
    assert.equal(evaluateLevelFilter(1, cfg).action, 'accept');
});

test('8:1 harvest/steal boundary', () => {
    const cfg = config();
    assert.equal(evaluateHarvestStealFilter(8, 1, cfg).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(7, 1, cfg).action, 'reject');
    assert.equal(evaluateHarvestStealFilter(16, 2, cfg).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(15, 2, cfg).action, 'reject');
    assert.equal(evaluateHarvestStealFilter(7, 1, cfg).reason, '收偷比 14.3% > 12.5%（收获 7 / 偷菜 1）');
});

test('steal count 0 always passes harvest/steal filter', () => {
    const cfg = config();
    assert.equal(evaluateHarvestStealFilter(0, 0, cfg).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(100, 0, cfg).action, 'accept');
});

test('harvest/steal filter can be disabled by switch or zero harvest part', () => {
    assert.equal(isHarvestStealFilterEnabled(config({ harvestStealEnabled: false })), false);
    assert.equal(isHarvestStealFilterEnabled(config({ harvestPart: 0 })), false);
    assert.equal(evaluateHarvestStealFilter(1, 100, config({ harvestStealEnabled: false })).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(1, 100, config({ harvestPart: 0 })).action, 'accept');
});

test('8:1 converts to 12.5% and percent converts back to 1000:parts', () => {
    assert.equal(harvestStealPartsToPercent(8, 1), 12.5);
    assert.equal(harvestStealPartsToPercent(2, 1), 50);
    assert.deepEqual(percentToHarvestStealParts(12.5), { harvestPart: 1000, stealPart: 125 });
    assert.deepEqual(percentToHarvestStealParts(50), { harvestPart: 1000, stealPart: 500 });
    assert.deepEqual(percentToHarvestStealParts(0), { harvestPart: 1000, stealPart: 0 });
    assert.deepEqual(percentToHarvestStealParts(1000), { harvestPart: 1000, stealPart: 10000 });
    assert.equal(harvestStealPartsToPercent(1000, 125), 12.5);
});

test('saved percent parts keep the same decision as old 8:1', () => {
    const parts = percentToHarvestStealParts(12.5);
    const cfg = config(parts);
    assert.equal(evaluateHarvestStealFilter(8, 1, cfg).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(7, 1, cfg).action, 'reject');
});

test('50% boundary: equal passes, above rejects, user example 70.5% rejected', () => {
    const cfg = config(percentToHarvestStealParts(50));
    assert.equal(evaluateHarvestStealFilter(100, 50, cfg).action, 'accept');
    assert.equal(evaluateHarvestStealFilter(100, 51, cfg).action, 'reject');
    const d = evaluateHarvestStealFilter(25875200, 18249800, cfg);
    assert.equal(d.action, 'reject');
    assert.equal(d.reason, '收偷比 70.5% > 50%（收获 25875200 / 偷菜 18249800）');
});

test('harvest 0 with steal > 0 is rejected; steal 0 passes; 0% rejects any steal', () => {
    const cfg = config(percentToHarvestStealParts(50));
    assert.equal(evaluateHarvestStealFilter(0, 3, cfg).action, 'reject');
    assert.match(evaluateHarvestStealFilter(0, 3, cfg).reason, /^收偷比 ∞% > 50%/);
    assert.equal(evaluateHarvestStealFilter(0, 0, cfg).action, 'accept');
    const zero = config(percentToHarvestStealParts(0));
    assert.equal(evaluateHarvestStealFilter(100, 1, zero).action, 'reject');
    assert.equal(evaluateHarvestStealFilter(100, 0, zero).action, 'accept');
});

test('stored steal part allows 0 and values up to 100000', () => {
    assert.equal(normalizeAutoAcceptHarvestStealSteal(0), 0);
    assert.equal(normalizeAutoAcceptHarvestStealSteal(10000), 10000);
    assert.equal(normalizeAutoAcceptHarvestStealSteal(1), 1);
});
