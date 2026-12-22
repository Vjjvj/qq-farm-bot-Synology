export {};

import fs = require('node:fs');
import path = require('node:path');

const { getDataFile, ensureDataDir } = require('../config/runtime-paths');

const MAX_HISTORY_RECORDS = 50;

export interface QiongniangQuoteRound {
    round: number;
    unitPrice: number;
    totalGold: number;
    doubled: boolean;
}

export interface QiongniangHistoryRecord {
    id: string;
    startedAt: number;
    source: 'auto' | 'manual';
    ingredientItemId: number;
    ingredientName: string;
    ingredientCount: number;
    baseGold: number;
    maxRounds: number;
    rounds: QiongniangQuoteRound[];
    status: 'brewing' | 'settled';
    settledAt: number | null;
    sellMode: number | null;
    shared: boolean;
    rewardItemId: number;
    rewardName: string;
    rewardAmount: number;
}

interface QiongniangStoreFile {
    seedClaimedDateKey: string;
    records: QiongniangHistoryRecord[];
}

function historyFilePath(accountId: string): string {
    const safe = String(accountId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
    return getDataFile(`qiongniang-history-${safe}.json`);
}

function readStore(accountId: string): QiongniangStoreFile {
    try {
        const file = historyFilePath(accountId);
        if (!fs.existsSync(file)) {
            return { seedClaimedDateKey: '', records: [] };
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) {
            return { seedClaimedDateKey: '', records: parsed.slice(0, MAX_HISTORY_RECORDS) };
        }
        if (parsed && typeof parsed === 'object') {
            return {
                seedClaimedDateKey: typeof parsed.seedClaimedDateKey === 'string' ? parsed.seedClaimedDateKey : '',
                records: Array.isArray(parsed.records) ? parsed.records.slice(0, MAX_HISTORY_RECORDS) : [],
            };
        }
        return { seedClaimedDateKey: '', records: [] };
    } catch {
        return { seedClaimedDateKey: '', records: [] };
    }
}

function writeStore(accountId: string, store: QiongniangStoreFile): void {
    try {
        ensureDataDir();
        const file = historyFilePath(accountId);
        const dir = path.dirname(file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const payload: QiongniangStoreFile = {
            seedClaimedDateKey: String(store.seedClaimedDateKey || ''),
            records: Array.isArray(store.records) ? store.records.slice(0, MAX_HISTORY_RECORDS) : [],
        };
        const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch { /* ignore */ }
}

function readQiongniangHistory(accountId: string): QiongniangHistoryRecord[] {
    return readStore(accountId).records;
}

function getQiongniangSeedClaimedDateKey(accountId: string): string {
    return readStore(accountId).seedClaimedDateKey;
}

function markQiongniangSeedClaimed(accountId: string, dateKey: string): void {
    const clean = String(dateKey || '').trim();
    if (!clean) return;
    const store = readStore(accountId);
    if (store.seedClaimedDateKey === clean) return;
    store.seedClaimedDateKey = clean;
    writeStore(accountId, store);
}

function normalizeRound(input: Partial<QiongniangQuoteRound>): QiongniangQuoteRound | null {
    const round = Math.max(0, Math.floor(Number(input?.round) || 0));
    if (round <= 0) return null;
    return {
        round,
        unitPrice: Math.max(0, Math.floor(Number(input?.unitPrice) || 0)),
        totalGold: Math.max(0, Math.floor(Number(input?.totalGold) || 0)),
        doubled: !!input?.doubled,
    };
}

function upsertRound(rounds: QiongniangQuoteRound[], next: QiongniangQuoteRound): QiongniangQuoteRound[] {
    const filtered = (Array.isArray(rounds) ? rounds : []).filter(item => item && Number(item.round) !== next.round);
    filtered.push(next);
    filtered.sort((a, b) => a.round - b.round);
    return filtered;
}

function recordQiongniangStart(accountId: string, entry: {
    startedAt?: number;
    source: 'auto' | 'manual';
    ingredientItemId?: number;
    ingredientName?: string;
    ingredientCount: number;
    baseGold: number;
    maxRounds?: number;
}): QiongniangHistoryRecord {
    const startedAt = Number(entry.startedAt) > 0 ? Number(entry.startedAt) : Date.now();
    const record: QiongniangHistoryRecord = {
        id: `${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
        startedAt,
        source: entry.source === 'manual' ? 'manual' : 'auto',
        ingredientItemId: Number(entry.ingredientItemId) || 40017,
        ingredientName: String(entry.ingredientName || '黑布林'),
        ingredientCount: Math.max(0, Math.floor(Number(entry.ingredientCount) || 0)),
        baseGold: Math.max(0, Math.floor(Number(entry.baseGold) || 0)),
        maxRounds: Math.max(1, Math.floor(Number(entry.maxRounds) || 3)),
        rounds: [],
        status: 'brewing',
        settledAt: null,
        sellMode: null,
        shared: false,
        rewardItemId: 1005,
        rewardName: '金豆豆',
        rewardAmount: 0,
    };
    const store = readStore(accountId);
    store.records.unshift(record);
    writeStore(accountId, store);
    return record;
}

function recordQiongniangRound(accountId: string, entry: {
    round: number;
    unitPrice: number;
    totalGold: number;
    doubled?: boolean;
    source?: 'auto' | 'manual';
    baseGold?: number;
    maxRounds?: number;
    ingredientItemId?: number;
    ingredientName?: string;
}): void {
    const round = normalizeRound(entry);
    if (!round) return;
    const store = readStore(accountId);
    let target = store.records.find(item => item.status === 'brewing');
    if (!target) {
        const now = Date.now();
        target = {
            id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
            startedAt: now,
            source: entry.source === 'manual' ? 'manual' : 'auto',
            ingredientItemId: Number(entry.ingredientItemId) || 40017,
            ingredientName: String(entry.ingredientName || '黑布林'),
            ingredientCount: 0,
            baseGold: Math.max(0, Math.floor(Number(entry.baseGold) || 0)),
            maxRounds: Math.max(1, Math.floor(Number(entry.maxRounds) || 3)),
            rounds: [],
            status: 'brewing',
            settledAt: null,
            sellMode: null,
            shared: false,
            rewardItemId: 1005,
            rewardName: '金豆豆',
            rewardAmount: 0,
        };
        store.records.unshift(target);
    }
    if (Number(entry.baseGold) > 0 && target.baseGold <= 0) {
        target.baseGold = Math.floor(Number(entry.baseGold));
    }
    if (Number(entry.maxRounds) > 0) {
        target.maxRounds = Math.max(1, Math.floor(Number(entry.maxRounds)));
    }
    target.rounds = upsertRound(target.rounds, round);
    writeStore(accountId, store);
}

function recordQiongniangSettlement(accountId: string, entry: {
    settledAt?: number;
    source?: 'auto' | 'manual';
    sellMode: number;
    shared: boolean;
    rewardItemId?: number;
    rewardName?: string;
    rewardAmount: number;
    baseGold?: number;
    maxRounds?: number;
    ingredientItemId?: number;
    ingredientName?: string;
}): void {
    const settledAt = Number(entry.settledAt) > 0 ? Number(entry.settledAt) : Date.now();
    const rewardItemId = Number(entry.rewardItemId) || 1005;
    const rewardName = String(entry.rewardName || (rewardItemId === 1005 ? '金豆豆' : `物品 #${rewardItemId}`));
    const rewardAmount = Math.max(0, Math.floor(Number(entry.rewardAmount) || 0));
    const sellMode = Number(entry.sellMode) || (entry.shared ? 2 : 1);
    const shared = !!entry.shared || sellMode === 2;

    const store = readStore(accountId);
    const target = store.records.find(item => item.status === 'brewing');
    if (target) {
        target.status = 'settled';
        target.settledAt = settledAt;
        target.sellMode = sellMode;
        target.shared = shared;
        target.rewardItemId = rewardItemId;
        target.rewardName = rewardName;
        target.rewardAmount = rewardAmount;
        if (Number(entry.baseGold) > 0 && target.baseGold <= 0) {
            target.baseGold = Math.floor(Number(entry.baseGold));
        }
        writeStore(accountId, store);
        return;
    }
    store.records.unshift({
        id: `${settledAt}-${Math.random().toString(36).slice(2, 7)}`,
        startedAt: settledAt,
        source: entry.source === 'manual' ? 'manual' : 'auto',
        ingredientItemId: Number(entry.ingredientItemId) || 40017,
        ingredientName: String(entry.ingredientName || '黑布林'),
        ingredientCount: 0,
        baseGold: Math.max(0, Math.floor(Number(entry.baseGold) || 0)),
        maxRounds: Math.max(1, Math.floor(Number(entry.maxRounds) || 3)),
        rounds: [],
        status: 'settled',
        settledAt,
        sellMode,
        shared,
        rewardItemId,
        rewardName,
        rewardAmount,
    });
    writeStore(accountId, store);
}

module.exports = {
    MAX_HISTORY_RECORDS,
    historyFilePath,
    readQiongniangHistory,
    getQiongniangSeedClaimedDateKey,
    markQiongniangSeedClaimed,
    recordQiongniangStart,
    recordQiongniangRound,
    recordQiongniangSettlement,
};
