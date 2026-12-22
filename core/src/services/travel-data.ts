export {};
/**
 * 川蜀纪行静态配置（来自 TravelDog.json / TravelSkill.json / TravelCity.json）
 * 与本地旅游记录持久化（按账号分文件，原子写，不存 token / gid / 昵称等敏感信息）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { getDataFile, ensureDataDir } = require('../config/runtime-paths');

export interface TravelDogSkill {
    id: number;
    name: string;
    desc: string;
}

export interface TravelDogAbility {
    speed: number;
    skills: TravelDogSkill[];
    summary: string;
}

export interface TravelCityInfo {
    cityId: number;
    name: string;
    desc: string;
}

export interface TravelHistoryReward {
    itemId: number;
    name: string;
    count: number;
}

export interface TravelHistoryRecord {
    id: string;
    departedAt: number;
    source: 'manual' | 'auto';
    petId: number;
    petName: string;
    foodId: number;
    foodName: string;
    gearId: number;
    gearName: string;
    expectedReturnAt: number | null;
    invited: boolean;
    inviteCount: number;
    settledAt: number | null;
    rewards: TravelHistoryReward[];
    status: 'traveling' | 'settled';
}

const MAX_HISTORY_RECORDS = 50;

const TRAVEL_DOG_SKILLS: Record<number, TravelDogSkill> = {
    900: { id: 900, name: '长见识', desc: '小幅增加游历基础经验' },
    901: { id: 901, name: '导航仪', desc: '缩短宠物游历时间' },
    9002101: { id: 9002101, name: '不白来', desc: '可大大提高事件被触发的概率' },
    9003101: { id: 9003101, name: '伴手礼', desc: '提升进入隐藏地点概率' },
};

const TRAVEL_DOGS_RAW: Record<number, { speed: number; skillIds: number[] }> = {
    90001: { speed: 100, skillIds: [901] },           // 田园犬
    90002: { speed: 100, skillIds: [900] },           // 牧羊犬
    90003: { speed: 200, skillIds: [901] },           // 斑点狗
    90011: { speed: 200, skillIds: [900] },           // 柯基
    90021: { speed: 500, skillIds: [901, 9002101] },  // 护主犬
    90031: { speed: 500, skillIds: [900, 9003101] },  // 比熊犬
};

const TRAVEL_CITIES: Record<number, TravelCityInfo> = {
    4010101: { cityId: 4010101, name: '成都', desc: '天府蓉城，烟火悠悠，蜀韵绵长' },
    4010102: { cityId: 4010102, name: '都江堰', desc: '千年古堰，引水安澜，润泽天府' },
    4010201: { cityId: 4010201, name: '自贡', desc: '盐都灯城，龙隐丘山，古韵悠长' },
    4010202: { cityId: 4010202, name: '宜宾', desc: '长江首城，三江汇流，酒香满城' },
    4010301: { cityId: 4010301, name: '广元', desc: '蜀道雄关，女皇故里，翠岭藏幽' },
    4010302: { cityId: 4010302, name: '南充', desc: '嘉陵江畔，果城文脉，山水含章' },
    4010401: { cityId: 4010401, name: '绵阳', desc: '诗仙故里，科技新城，涪水悠悠' },
    4010402: { cityId: 4010402, name: '康定', desc: '情歌故里，茶马古道，雪山绕城' },
    4010501: { cityId: 4010501, name: '稻城', desc: '净土亚丁，神山海子，雪域秘境' },
    4010502: { cityId: 4010502, name: '攀枝花', desc: '阳光花城，钒钛之城，暖韵长存' },
    4010601: { cityId: 4010601, name: '熊猫基地', desc: '国宝家园，竹林清幽，萌趣天成' },
};

function getPetAbility(petId: number): TravelDogAbility | null {
    const raw = TRAVEL_DOGS_RAW[petId];
    if (!raw) return null;
    const skills = raw.skillIds
        .map(id => TRAVEL_DOG_SKILLS[id])
        .filter(Boolean)
        .map(skill => ({ ...skill }));
    const skillNames = skills.map(s => s.name).join('、');
    const summary = skillNames ? `速度 ${raw.speed} · ${skillNames}` : `速度 ${raw.speed}`;
    return { speed: raw.speed, skills, summary };
}

function getTravelCityInfo(cityId: number): TravelCityInfo {
    return TRAVEL_CITIES[cityId] || { cityId, name: `景点 #${cityId}`, desc: '' };
}

function historyFilePath(accountId: string): string {
    const safe = String(accountId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
    return getDataFile(`travel-history-${safe}.json`);
}

function readTravelHistory(accountId: string): TravelHistoryRecord[] {
    try {
        const file = historyFilePath(accountId);
        if (!fs.existsSync(file)) return [];
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY_RECORDS) : [];
    } catch {
        return [];
    }
}

function writeTravelHistory(accountId: string, list: TravelHistoryRecord[]): void {
    try {
        ensureDataDir();
        const file = historyFilePath(accountId);
        const dir = path.dirname(file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const trimmed = list.slice(0, MAX_HISTORY_RECORDS);
        const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
        fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch { /* ignore */ }
}

function recordTravelDeparture(accountId: string, entry: {
    departedAt?: number;
    source: 'manual' | 'auto';
    petId: number;
    petName: string;
    foodId: number;
    foodName: string;
    gearId: number;
    gearName: string;
    expectedReturnAt?: number | null;
}): TravelHistoryRecord {
    const departedAt = Number(entry.departedAt) > 0 ? Number(entry.departedAt) : Date.now();
    const record: TravelHistoryRecord = {
        id: `${departedAt}-${Math.random().toString(36).slice(2, 7)}`,
        departedAt,
        source: entry.source === 'manual' ? 'manual' : 'auto',
        petId: Number(entry.petId) || 0,
        petName: String(entry.petName || ''),
        foodId: Number(entry.foodId) || 0,
        foodName: String(entry.foodName || ''),
        gearId: Number(entry.gearId) || 0,
        gearName: String(entry.gearName || ''),
        expectedReturnAt: Number(entry.expectedReturnAt) > 0 ? Number(entry.expectedReturnAt) : null,
        invited: false,
        inviteCount: 0,
        settledAt: null,
        rewards: [],
        status: 'traveling',
    };
    const list = readTravelHistory(accountId);
    list.unshift(record);
    writeTravelHistory(accountId, list);
    return record;
}

function recordTravelInvite(accountId: string, count: number): void {
    const added = Math.max(0, Math.floor(Number(count) || 0));
    if (added <= 0) return;
    const list = readTravelHistory(accountId);
    const target = list.find(item => item.status === 'traveling');
    if (target) {
        target.invited = true;
        target.inviteCount = (Number(target.inviteCount) || 0) + added;
        writeTravelHistory(accountId, list);
    }
}

function recordTravelSettlement(accountId: string, input: {
    settledAt?: number;
    rewards: TravelHistoryReward[];
    petId?: number;
    petName?: string;
}): void {
    const settledAt = Number(input.settledAt) > 0 ? Number(input.settledAt) : Date.now();
    const rewards = (Array.isArray(input.rewards) ? input.rewards : [])
        .filter(r => r && Number(r.count) > 0)
        .map(r => ({ itemId: Number(r.itemId) || 0, name: String(r.name || ''), count: Number(r.count) || 0 }));
    const list = readTravelHistory(accountId);
    const target = list.find(item => item.status === 'traveling');
    if (target) {
        target.status = 'settled';
        target.settledAt = settledAt;
        target.rewards = rewards;
        writeTravelHistory(accountId, list);
        return;
    }
    list.unshift({
        id: `${settledAt}-${Math.random().toString(36).slice(2, 7)}`,
        departedAt: settledAt,
        source: 'auto',
        petId: Number(input.petId) || 0,
        petName: String(input.petName || '宠物'),
        foodId: 0,
        foodName: '',
        gearId: 0,
        gearName: '',
        expectedReturnAt: null,
        invited: false,
        inviteCount: 0,
        settledAt,
        rewards,
        status: 'settled',
    });
    writeTravelHistory(accountId, list);
}

module.exports = {
    MAX_HISTORY_RECORDS,
    TRAVEL_DOG_SKILLS,
    TRAVEL_DOGS_RAW,
    TRAVEL_CITIES,
    getPetAbility,
    getTravelCityInfo,
    historyFilePath,
    readTravelHistory,
    writeTravelHistory,
    recordTravelDeparture,
    recordTravelInvite,
    recordTravelSettlement,
};
