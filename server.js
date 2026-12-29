const express = require('express');
const { Pool, types } = require('pg');
const crypto = require('crypto');
const path = require('path');

// int8 (BIGINT) ko Number bana do (sab amounts micro-units me hain, 1e15 tak safe)
types.setTypeParser(20, v => parseInt(v, 10));

// =====================================================================
// MASTER SWITCH: anti-fraud / security system. false = koi user auto-block nahi.
// =====================================================================
const SECURITY_ON = String(process.env.SECURITY_ON || 'true') !== 'false';

// ---------- ANTI-FRAUD HELPERS ----------
const AF = (() => {
const CFG = {
    RESTRICT_AT: 10,
    BLOCK_AT: 15,
    HARD_WEIGHT: 10,
    RESTRICT_MS: 30 * 60 * 1000,
    MAX_RESTRICTS: 3,
    HALF_LIFE_MS: 60 * 60 * 1000,
    MIN_TIMING_SAMPLES: 8, MACHINE_MEAN_MS: 2000, MACHINE_SD_MS: 50
};
const W = {
    EARLY_CLAIM: 5,
    INVALID_TOKEN: 5,
    FOREIGN_TOKEN: 10,
    FAKE_REWARD: 5,
    MACHINE_TIMING: 8,
    NO_UA: 10,
    AUTOMATION_UA: 10,
    FAST_AD_CYCLE: 5
};
const AUTO_RE = /headless|phantomjs|puppeteer|playwright|selenium|webdriver|python-requests|python-urllib|aiohttp|httpx|curl\/|wget|axios|node-fetch|undici|okhttp\/|go-http-client|java\/|libwww|scrapy|postman|insomnia/i;
const isAutomationUA = ua => AUTO_RE.test(String(ua || ''));
function uaSignal(ua) {
    if (!SECURITY_ON) return null;
    if (!ua || !String(ua).trim()) return { type: 'NO_USER_AGENT', weight: W.NO_UA, reason: 'Missing User-Agent' };
    if (isAutomationUA(ua)) return { type: 'AUTOMATION_UA', weight: W.AUTOMATION_UA, reason: 'Automation User-Agent: ' + String(ua).slice(0, 80) };
    return null;
}
function decayScore(score, atMs, nowMs) {
    score = Number(score) || 0;
    if (score <= 0) return 0;
    const dt = Math.max(0, (Number(nowMs) || 0) - (Number(atMs) || 0));
    return score * Math.pow(0.5, dt / CFG.HALF_LIFE_MS);
}
function escalate({ score, restrictCount, weight }) {
    if (weight >= CFG.HARD_WEIGHT || score >= CFG.BLOCK_AT) return 'BLOCK';
    if (score >= CFG.RESTRICT_AT) return (restrictCount || 0) + 1 >= CFG.MAX_RESTRICTS ? 'BLOCK' : 'RESTRICT';
    return 'NONE';
}
function timingLooksMachine(samples) {
    if (!SECURITY_ON) return false;
    if (!Array.isArray(samples) || samples.length < CFG.MIN_TIMING_SAMPLES) return false;
    const n = samples.length, m = samples.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(samples.reduce((a, b) => a + (b - m) * (b - m), 0) / n);
    return m < CFG.MACHINE_MEAN_MS && sd < CFG.MACHINE_SD_MS;
}
const REWARD_KEYS = ['reward', 'amount', 'rewardZex', 'rewardBD', 'reward_amount'];
const FORBIDDEN_KEYS = ['balance', 'credit', 'points', 'status', 'txId', 'transactionId'];
function badRewardFields(body, expected) {
    const bad = [];
    body = body && typeof body === 'object' ? body : {};
    for (const k of REWARD_KEYS) if (k in body && Number(body[k]) !== Number(expected)) bad.push(k);
    for (const k of FORBIDDEN_KEYS) if (k in body) bad.push(k);
    return bad;
}
return { CFG, W, isAutomationUA, uaSignal, decayScore, escalate, timingLooksMachine, badRewardFields };
})();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
    const c = String(req.headers['cf-connecting-ip'] || '').trim();
    if (c && c.length < 64) { try { Object.defineProperty(req, 'ip', { value: c, configurable: true }); } catch (e) { /* ignore */ } }
    next();
});
// CORS (HTML kahin se bhi call kar sake)
app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-init-data, x-device-id, x-device-fp, x-device-fp2, x-ts, x-nonce');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

process.on('unhandledRejection', e => console.log('⚠️ unhandledRejection (ignored):', e && e.message ? e.message : e));
process.on('uncaughtException', e => console.log('⚠️ uncaughtException (ignored):', e && e.message ? e.message : e));

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '6959332288');
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

if (!BOT_TOKEN || !DATABASE_URL || !ADMIN_USERNAME || !ADMIN_PASSWORD || !ADMIN_ID) {
    console.error('❌ Missing env: BOT_TOKEN, DATABASE_URL, ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_ID required.');
    process.exit(1);
}

const WEBHOOK_SECRET = crypto.createHash('sha256').update('wh' + BOT_TOKEN).digest('hex').slice(0, 32);

// ---------- MONEY (BabyDoge, micro-units: 1 BabyDoge = 1,000,000) ----------
const COIN = 'BabyDoge';
const U = 1e6;
const toMicro = x => Math.round(Number(x) * U);
const fromMicro = m => Math.round(Number(m) || 0) / U;
const fmtD = m => (Number(m) / U).toLocaleString('en-US', { maximumFractionDigits: 2 });

const TASK_REWARD = 5e6 * U;
const REF_BONUS = 7e6 * U;
const JOIN_BONUS = 0.5e6 * U;
const DAILY_BONUS = 500000 * U;
const DAILY_MS = 24 * 3600 * 1000;
const MIN_WITHDRAW = 60e6 * U;
const MIN_ADS = 4;
const MIN_REFS = 2; // sirf PEHLI withdraw ke liye
// Jis user ki ek bhi withdraw PAID ho chuki hai, us par refer ki shart nahi
const refsNeeded = u => (u.totalWithdrawn > 0 ? 0 : MIN_REFS);
// Referral "active" = verified + ad dekhi hai + pichle 7 din me ad claim kiya
const REF_ACTIVE_MS = 7 * 24 * 3600 * 1000;

// ---------- WATCH ADS (Monetag rewarded) ----------
const AD_REWARD = 200000 * U;
const AD_MIN_WATCH_MS = 15 * 1000;
const AD_TOKEN_TTL_MS = 10 * 60 * 1000;
const AD_NEXT_MIN_MS = 2000;
// Ad limits (Render env se badal sakte ho)
const AD_COOLDOWN_MS = Number(process.env.AD_COOLDOWN_SEC || 10) * 1000;
const AD_HOURLY_LIMIT = Number(process.env.AD_HOURLY_LIMIT || 30);
const AD_DAILY_LIMIT = Number(process.env.AD_DAILY_LIMIT || 100);
const AD_IP_DAILY_LIMIT = Number(process.env.AD_IP_DAILY_LIMIT || 500);
// AdsGram Reward URL (server-side ad proof)
const ADSGRAM_REWARD_SECRET = String(process.env.ADSGRAM_REWARD_SECRET || '');
const ADSGRAM_REQUIRE_POSTBACK = String(process.env.ADSGRAM_REQUIRE_POSTBACK || 'false') === 'true';
const AD_REQUIRE_POSTBACK = () => MONETAG_REQUIRE_POSTBACK || ADSGRAM_REQUIRE_POSTBACK;
// false = adhoora ad 15s ke baad khud khatam hota hai, naya Open ho sakta hai (HTML me SDK fail hone par user lock nahi hota)
const AD_STRICT_CLAIM_FIRST = true;
const MONETAG_ZONE_ID = String(process.env.MONETAG_ZONE_ID || '12348157');
const MONETAG_POSTBACK_SECRET = String(process.env.MONETAG_POSTBACK_SECRET || '');
const MONETAG_REQUIRE_POSTBACK = String(process.env.MONETAG_REQUIRE_POSTBACK || 'false') === 'true';

// ---------- TASKS ----------
const YT_CLAIM_DELAY = 10 * 1000;
const BOT_USERNAME = 'BabyDogeBankTg_Bot';

// ---------- CHANNELS ----------
const CHANNEL_UPDATES = { id: '@updatechanneluta', name: 'Official Updates Channel', url: 'https://t.me/updatechanneluta' };
const CHANNEL_PAYOUTS = { id: '@paymentchanneluta', name: 'Payment Channel', url: 'https://t.me/paymentchanneluta' };
const VERIFY_CHANNELS = [CHANNEL_UPDATES, CHANNEL_PAYOUTS];
const TG_TASKS = {
    tg2: { id: '@paymentchanneluta', name: 'Payment Channel', url: 'https://t.me/paymentchanneluta' },
    tg3: { id: '@freeappsairdrops', name: 'Telegram Channel 3', url: 'https://t.me/freeappsairdrops' }
};
const YT_TASKS = ['yt1', 'yt2'];
// Payment proof is channel me automatic post hota hai (bot ko is channel ka ADMIN banao, "Post messages" permission ke sath)
const PAYMENT_CHANNEL = '@paymentchanneluta';

const WELCOME_IMG = process.env.WELCOME_IMG !== undefined
    ? process.env.WELCOME_IMG
    : 'https://i.ibb.co/m51Xb8Bt/maxresdefault.jpg';
const WELCOME_TEXT = '🐶 <b>Welcome to BabyDoge Bank</b> 🐶🏦\n\n' +
    '🪙 Claim Daily Bonuses\n' +
    '📺 Watch Ads &amp; Earn Rewards\n' +
    '🎯 Complete Daily Tasks\n' +
    '👥 Invite Friends &amp; Earn More\n\n' +
    '🚀 Watch. Earn. Cash out 💲!';

// ---------- POSTGRES ----------
const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000
});
pool.on('error', e => console.log('pg pool error (ignored):', e.message));

const q = (text, params) => pool.query(text, params);
async function tx(fn) {
    const c = await pool.connect();
    try {
        await c.query('BEGIN');
        const r = await fn(c);
        await c.query('COMMIT');
        return r;
    } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
    } finally { c.release(); }
}

let dbReady = false;
const SCHEMA = [
`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL DEFAULT 'User',
    balance BIGINT NOT NULL DEFAULT 0,
    total_withdrawn BIGINT NOT NULL DEFAULT 0,
    is_verified BOOLEAN NOT NULL DEFAULT FALSE,
    is_banned BOOLEAN NOT NULL DEFAULT FALSE,
    join_bonus BOOLEAN NOT NULL DEFAULT FALSE,
    referred_by TEXT,
    wallet TEXT,
    ads_watched INT NOT NULL DEFAULT 0,
    ad_last_claim BIGINT NOT NULL DEFAULT 0,
    daily_at BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    sec_status TEXT NOT NULL DEFAULT 'OK',
    sec_reason TEXT NOT NULL DEFAULT '',
    sec_at BIGINT NOT NULL DEFAULT 0,
    sec_until BIGINT NOT NULL DEFAULT 0,
    sec_score DOUBLE PRECISION NOT NULL DEFAULT 0,
    sec_score_at BIGINT NOT NULL DEFAULT 0,
    sec_restrict_count INT NOT NULL DEFAULT 0,
    sec_review BOOLEAN NOT NULL DEFAULT FALSE
)`,
`CREATE INDEX IF NOT EXISTS users_referred_by ON users(referred_by)`,
`CREATE INDEX IF NOT EXISTS users_created ON users(created_at)`,
`CREATE TABLE IF NOT EXISTS referrals (
    referee_id TEXT PRIMARY KEY,
    referrer_id TEXT NOT NULL,
    bonus BIGINT NOT NULL,
    created_at BIGINT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer_id)`,
`CREATE INDEX IF NOT EXISTS referrals_created ON referrals(created_at)`,
`CREATE TABLE IF NOT EXISTS user_tasks (
    user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, task_id)
)`,
`CREATE TABLE IF NOT EXISTS pending_claims (
    user_id TEXT PRIMARY KEY,
    task TEXT NOT NULL,
    created_at BIGINT NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS withdrawals (
    req_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    amount BIGINT NOT NULL,
    address TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    tx TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL
)`,
`CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_one_pending ON withdrawals(user_id) WHERE status = 'PENDING'`,
`CREATE INDEX IF NOT EXISTS withdrawals_user ON withdrawals(user_id)`,
`CREATE TABLE IF NOT EXISTS ad_sessions (
    token TEXT PRIMARY KEY,
    tx_id TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN',
    started_at BIGINT NOT NULL,
    claimed_at BIGINT NOT NULL DEFAULT 0,
    monetag_ok BOOLEAN NOT NULL DEFAULT FALSE,
    monetag_at BIGINT NOT NULL DEFAULT 0,
    ip TEXT NOT NULL DEFAULT '',
    ua TEXT NOT NULL DEFAULT ''
)`,
`CREATE INDEX IF NOT EXISTS ad_sessions_user ON ad_sessions(user_id, status)`,
`CREATE INDEX IF NOT EXISTS ad_sessions_claimed ON ad_sessions(claimed_at)`,
`CREATE TABLE IF NOT EXISTS security_logs (
    id BIGSERIAL PRIMARY KEY,
    at BIGINT NOT NULL,
    user_id TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT 'LOG',
    weight DOUBLE PRECISION NOT NULL DEFAULT 0,
    score DOUBLE PRECISION NOT NULL DEFAULT 0,
    session_id TEXT NOT NULL DEFAULT '',
    tx_id TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT ''
)`,
`CREATE INDEX IF NOT EXISTS security_logs_at ON security_logs(at)`,
`CREATE TABLE IF NOT EXISTS device_bindings (
    device_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    hw TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS device_bindings_user ON device_bindings(user_id)`,
`CREATE INDEX IF NOT EXISTS device_bindings_hw ON device_bindings(hw, ip)`,
`CREATE TABLE IF NOT EXISTS contest_state (
    key TEXT PRIMARY KEY,
    contest_id TEXT NOT NULL,
    seq INT NOT NULL,
    status TEXT NOT NULL,
    started_at BIGINT NOT NULL,
    pay_by TEXT NOT NULL DEFAULT '',
    pay_at BIGINT NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT ''
)`,
`CREATE TABLE IF NOT EXISTS contest_winners (
    contest_id TEXT NOT NULL,
    rank INT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT 'User',
    referrals INT NOT NULL DEFAULT 0,
    reward BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    tx_id TEXT NOT NULL DEFAULT '',
    paid_at BIGINT NOT NULL DEFAULT 0,
    paid_by TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (contest_id, rank),
    UNIQUE (contest_id, user_id)
)`,
`CREATE TABLE IF NOT EXISTS contest_archive (
    contest_id TEXT PRIMARY KEY,
    seq INT NOT NULL DEFAULT 0,
    started_at BIGINT NOT NULL DEFAULT 0,
    ended_at BIGINT NOT NULL DEFAULT 0,
    participants INT NOT NULL DEFAULT 0,
    total_paid BIGINT NOT NULL DEFAULT 0,
    closed_by TEXT NOT NULL DEFAULT '',
    leaderboard JSONB NOT NULL DEFAULT '[]',
    winners JSONB NOT NULL DEFAULT '[]'
)`,
`CREATE TABLE IF NOT EXISTS contest_log (
    id BIGSERIAL PRIMARY KEY,
    at BIGINT NOT NULL,
    admin TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    contest_id TEXT NOT NULL DEFAULT '',
    info TEXT NOT NULL DEFAULT ''
)`
];

async function initDB() {
    try {
        for (const sql of SCHEMA) await q(sql);
        dbReady = true;
        console.log('✅ PostgreSQL ready (tables OK)');
        await q(`UPDATE users SET sec_status='OK', sec_reason='', sec_until=0, sec_score=0, sec_restrict_count=0, sec_review=FALSE
                 WHERE ${SECURITY_ON ? 'FALSE' : "sec_status IN ('SECURITY_BLOCKED','RESTRICTED') OR sec_review = TRUE"}`);
        ctEnsure().catch(e => console.log('ctEnsure error:', e.message));
    } catch (e) {
        dbReady = false;
        console.error('❌ PostgreSQL init error:', e.message, '- retry in 10s');
        setTimeout(initDB, 10000);
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wrap = fn => (req, res, next) => fn(req, res, next).catch(e => {
    console.log('Error:', e);
    res.status(500).json({ ok: false, error: 'Server error' });
});
const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const normIpFn = ip => { ip = String(ip || '').replace(/^::ffff:/, ''); if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':'); return ip; };

// ---------- RATE LIMIT / REPLAY / LOCKS (memory, single instance) ----------
const rlMap = new Map();
function rl(key, max, win) {
    const now = Date.now();
    let e = rlMap.get(key);
    if (!e || now - e.t > win) { e = { n: 0, t: now }; rlMap.set(key, e); }
    e.n++;
    return e.n <= max;
}
const nonces = new Map();
const guardAt = new Map();
const meCheckAt = new Map();
const claimLat = new Map();
const NONCE_TTL = 20 * 60 * 1000;
setInterval(() => {
    const now = Date.now();
    for (const [k, e] of rlMap) if (now - e.t > 120000) rlMap.delete(k);
    for (const [k, t] of nonces) if (t < now) nonces.delete(k);
    for (const [k, t] of guardAt) if (now - t > 3600000) guardAt.delete(k);
    for (const [k, t] of meCheckAt) if (now - t > 3600000) meCheckAt.delete(k);
    for (const [k, e] of claimLat) if (now - e.t > 3600000) claimLat.delete(k);
}, 60000).unref();

const locks = new Map();
async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const cur = new Promise(r => { release = r; });
    const chain = prev.then(() => cur);
    locks.set(key, chain);
    await prev;
    try { return await fn(); }
    finally { release(); if (locks.get(key) === chain) locks.delete(key); }
}

// ---------- USER HELPERS ----------
function mapUser(r) {
    if (!r) return null;
    return {
        id: r.id, username: r.username, balance: Number(r.balance), totalWithdrawn: Number(r.total_withdrawn),
        isVerified: r.is_verified, isBanned: r.is_banned, joinBonus: r.join_bonus, referredBy: r.referred_by,
        wallet: r.wallet, adsWatched: Number(r.ads_watched), adLastClaim: Number(r.ad_last_claim),
        dailyAt: Number(r.daily_at), createdAt: Number(r.created_at),
        secStatus: r.sec_status, secReason: r.sec_reason, secAt: Number(r.sec_at), secUntil: Number(r.sec_until),
        secScore: Number(r.sec_score), secScoreAt: Number(r.sec_score_at), secRestrictCount: Number(r.sec_restrict_count), secReview: r.sec_review
    };
}
async function getUser(id) {
    const r = await q('SELECT * FROM users WHERE id=$1', [String(id)]);
    return mapUser(r.rows[0]);
}
async function upsertUser(id, name) {
    const r = await q(
        `INSERT INTO users (id, username, created_at) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username RETURNING *`,
        [String(id), name, Date.now()]
    );
    return mapUser(r.rows[0]);
}
async function userTaskSet(id) {
    const r = await q('SELECT task_id FROM user_tasks WHERE user_id=$1', [String(id)]);
    return new Set(r.rows.map(x => x.task_id));
}
const displayName = u => (u.username ? `@${u.username}` : (u.first_name || 'User'));

// ---------- SECURITY ENGINE (SECURITY_ON=false par kuch nahi karta) ----------
async function secLog(userId, type, o = {}) {
    try {
        await q(
            `INSERT INTO security_logs (at, user_id, type, action, weight, score, session_id, tx_id, ip, reason)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [Date.now(), String(userId || ''), String(type), String(o.action || 'LOG'), Number(o.weight) || 0, Number(o.score) || 0,
                String(o.sessionId || ''), String(o.txId || ''), String(o.ip || ''), String(o.reason || '').slice(0, 300)]
        );
    } catch (e) { console.log('secLog error:', e.message); }
}
async function secRecord(userId, type, weight, ctx = {}) {
    if (!SECURITY_ON) return 'LOG';
    try {
        const u = await getUser(userId);
        if (!u) return 'LOG';
        const now = Date.now();
        const score = AF.decayScore(u.secScore, u.secScoreAt || now, now) + weight;
        const wasBlocked = u.secStatus === 'SECURITY_BLOCKED';
        const decision = wasBlocked ? 'NONE' : AF.escalate({ score, restrictCount: u.secRestrictCount || 0, weight });
        let action = wasBlocked ? 'BLOCKED' : 'LOG';
        const reason = `${type}${ctx.reason ? ': ' + ctx.reason : ''}`.slice(0, 250);
        if (decision === 'BLOCK') {
            await q(`UPDATE users SET sec_score=$2, sec_score_at=$3, sec_status='SECURITY_BLOCKED', sec_reason=$4, sec_at=$3, sec_until=0, sec_review=TRUE WHERE id=$1`,
                [String(userId), score, now, reason]);
            action = 'BLOCKED';
        } else if (decision === 'RESTRICT') {
            await q(`UPDATE users SET sec_score=2, sec_score_at=$2, sec_status='RESTRICTED', sec_reason=$3, sec_at=$2, sec_until=$4, sec_review=TRUE, sec_restrict_count=sec_restrict_count+1 WHERE id=$1`,
                [String(userId), now, reason, now + AF.CFG.RESTRICT_MS]);
            action = 'RESTRICTED';
        } else {
            await q(`UPDATE users SET sec_score=$2, sec_score_at=$3 WHERE id=$1`, [String(userId), score, now]);
        }
        await secLog(userId, type, { action, weight, score, sessionId: ctx.sessionId, txId: ctx.txId, ip: ctx.ip, reason: ctx.reason });
        return action;
    } catch (e) { console.log('secRecord error:', e.message); return 'LOG'; }
}
function secGate(u, kind = 'ads') {
    if (!SECURITY_ON || !u) return null;
    if (u.secStatus === 'SECURITY_BLOCKED') return { code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons. Please contact support.' };
    if (kind === 'ads' && u.secStatus === 'RESTRICTED' && Number(u.secUntil) > Date.now()) return { code: 'SECURITY_RESTRICTED', error: 'Ad rewards are temporarily restricted. Please try again later.' };
    return null;
}
const secReply = action => action === 'BLOCKED'
    ? { code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons. Please contact support.' }
    : { code: 'SECURITY_RESTRICTED', error: 'Ad rewards are temporarily restricted. Please try again later.' };
async function secUaCheck(u, req) {
    const s = AF.uaSignal(req.headers['user-agent']);
    if (!s) return null;
    return secRecord(u.id, s.type, s.weight, { reason: s.reason, ip: normIpFn(req.ip) });
}

// ---------- TELEGRAM ----------
async function tg(method, body) {
    try {
        const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(8000)
        });
        return await r.json();
    } catch (e) {
        console.log('Telegram error:', method, e.message);
        return { ok: false, description: e.message };
    }
}
const sendMsg = (chat_id, text, reply_markup, html = true) =>
    tg('sendMessage', { chat_id, text, reply_markup, ...(html ? { parse_mode: 'HTML' } : {}) });
async function sendWelcome(chatId, reply_markup) {
    if (WELCOME_IMG) {
        const r = await tg('sendPhoto', { chat_id: chatId, photo: WELCOME_IMG, caption: WELCOME_TEXT, parse_mode: 'HTML', reply_markup });
        if (r.ok) return r;
    }
    return sendMsg(chatId, WELCOME_TEXT, reply_markup);
}

// true = member, false = not member, null = Telegram error (429 par ek baar retry)
async function isMember(channel, userId) {
    let r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    if (!r.ok && r.error_code === 429) {
        await sleep((Math.min(Number(r.parameters && r.parameters.retry_after) || 1, 5)) * 1000 + 100);
        r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    }
    if (!r.ok) { console.log('getChatMember failed for', channel, '|', r.description || '', '(bot ko channel me ADMIN banao)'); return null; }
    const s = r.result.status;
    return ['member', 'administrator', 'creator'].includes(s) || (s === 'restricted' && r.result.is_member === true);
}
async function checkVerifyChannels(userId) {
    const results = await Promise.all(VERIFY_CHANNELS.map(ch => isMember(ch.id, userId)));
    if (results.some(m => m === null)) return { error: 'Channel check failed' };
    const missing = VERIFY_CHANNELS.filter((ch, i) => !results[i]).map(ch => ch.name);
    return { ok: missing.length === 0, missing };
}
// Telegram error par block nahi (fail-open). Sirf pakka "join nahi" par rukta hai.
async function telegramGuard(user) {
    if (!user.isVerified) return 'Please verify channels first.';
    const c = await checkVerifyChannels(user.id);
    if (c.error) return null;
    if (!c.ok) { guardAt.delete(user.id); return 'Must join all channels and tap Check again.'; }
    return null;
}
async function guardCached(user) {
    if (Date.now() - (guardAt.get(user.id) || 0) < 5 * 60 * 1000) return null;
    const g = await telegramGuard(user);
    if (!g) guardAt.set(user.id, Date.now());
    return g;
}

function validateInitData(initData) {
    if (!initData || initData.length > 4096) return null;
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
    try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}

// ---------- ONE DEVICE = ONE ACCOUNT (SECURITY_ON se alag, hamesha chalta hai) ----------
// DEVICE_STRICT_HW=false (env) = sirf device ID check, hardware + IP check band
const DEVICE_STRICT_HW = String(process.env.DEVICE_STRICT_HW || 'true') !== 'false';
const DEVICE_BLOCK_MSG = 'This device is already used by another account. Only one account per device is allowed.';

// { ok, isNew, owner }
async function checkDevice(userId, req) {
    const id = String(req.headers['x-device-id'] || '');
    if (!/^[\w-]{10,64}$/.test(id)) return { ok: false, owner: '' };
    const rawHw = String((req.body && req.body.hw) || '');
    const hw = /^[a-f0-9]{64}$/.test(rawHw) ? rawHw : '';
    const ip = normIpFn(req.ip);
    return withLock('dev', async () => {
        const known = (await q('SELECT user_id FROM device_bindings WHERE device_id=$1', [id])).rows[0];
        if (known) return { ok: known.user_id === userId, isNew: false, owner: known.user_id };

        // Naya device ID + naya account: storage clear karne wale ko hardware + IP se pakro
        if (DEVICE_STRICT_HW && hw) {
            const mine = await q('SELECT 1 FROM device_bindings WHERE user_id=$1 LIMIT 1', [userId]);
            if (!mine.rows[0]) {
                const twin = (await q('SELECT user_id FROM device_bindings WHERE hw=$1 AND ip=$2 AND user_id<>$3 LIMIT 1', [hw, ip, userId])).rows[0];
                if (twin) return { ok: false, owner: twin.user_id };
            }
        }
        await q('INSERT INTO device_bindings (device_id, user_id, hw, ip, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (device_id) DO NOTHING',
            [id, userId, hw, ip, Date.now()]);
        const row = (await q('SELECT user_id FROM device_bindings WHERE device_id=$1', [id])).rows[0];
        return { ok: row.user_id === userId, isNew: true, owner: row.user_id };
    });
}

async function auth(req, res, next) {
    try {
        if (!dbReady) return res.status(503).json({ ok: false, error: 'Server is starting, please try again in a minute' });
        if (!rl('ip:' + req.ip, 600, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        const tu = validateInitData(req.headers['x-init-data']);
        if (!tu || !tu.id) return res.status(401).json({ ok: false, error: 'Please open via bot.' });
        const id = String(tu.id);

        const ts = Number(req.headers['x-ts']);
        const nonce = String(req.headers['x-nonce'] || '');
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 15 * 60 * 1000) {
            return res.status(400).json({ ok: false, error: 'Please set your phone date & time to automatic and reopen the app.' });
        }
        if (nonce.length < 8 || nonce.length > 64 || nonces.has(id + ':' + nonce) || nonces.size > 300000) {
            return res.status(400).json({ ok: false, error: 'Invalid request. Please reopen the app.' });
        }
        nonces.set(id + ':' + nonce, Date.now() + NONCE_TTL);
        if (!rl('u:' + id, 150, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        const user = await upsertUser(id, displayName(tu));
        if (!user) return res.status(500).json({ ok: false, error: 'Server error' });
        if (user.isBanned) return res.status(403).json({ ok: false, banned: true, error: 'Your account is banned.' });

        if (SECURITY_ON && !/^Mozilla\/5\.0 /.test(String(req.headers['user-agent'] || ''))) {
            if (rl('ualog:' + id, 1, 60000)) await secLog(id, 'NOT_BROWSER', { action: 'REJECTED', ip: normIpFn(req.ip), reason: String(req.headers['user-agent'] || 'no UA').slice(0, 150) });
            return res.status(403).json({ ok: false, error: 'Please open the app inside Telegram.' });
        }
        const uaSig = AF.uaSignal(req.headers['user-agent']);
        if (uaSig) {
            await secRecord(id, uaSig.type, uaSig.weight, { ip: normIpFn(req.ip), reason: uaSig.reason });
            return res.status(403).json({ ok: false, code: 'SECURITY_BLOCKED', error: 'Request blocked (automation detected).' });
        }
        const dv = await checkDevice(id, req);
        if (!dv.ok) {
            if (rl('devlog:' + id, 1, 60000)) {
                await secLog(id, 'MULTI_ACCOUNT', { action: 'BLOCKED', ip: normIpFn(req.ip), reason: 'device owned by ' + (dv.owner || 'unknown (no device id)') });
            }
            return res.status(403).json({ ok: false, code: 'DEVICE_BLOCKED', error: DEVICE_BLOCK_MSG });
        }
        if (dv.isNew && user.isVerified) await creditReferral(id).catch(e => console.log('device referral error:', e.message));
        req.user = user;
        next();
    } catch (e) {
        console.log('Auth error:', e);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
}

// ---------- VIEWS ----------
// Referral status per referee: verified (channels join + device check ho chuka) aur active (ad dekha + pichle 7 din me claim)
async function referralData(userId) {
    // Sirf wo referrals jinka bonus credit hua (verified + device check pass). 0 wale kabhi shamil nahi.
    const [list, stats] = await Promise.all([
        q(`SELECT u.id AS referee_id, u.created_at, r.bonus, r.created_at AS ref_at
           FROM referrals r JOIN users u ON u.id = r.referee_id
           WHERE r.referrer_id = $1 AND r.bonus > 0 ORDER BY r.created_at DESC LIMIT 500`, [String(userId)]),
        q(`SELECT COUNT(*)::int AS total FROM referrals WHERE referrer_id = $1 AND bonus > 0`, [String(userId)])
    ]);
    const rows = list.rows.map(r => ({
        id: r.referee_id,
        date: Number(r.ref_at || r.created_at),
        bonus: fromMicro(r.bonus),
        verified: true,
        active: false,
        status: 'COUNTED'
    }));
    return { rows, stats: { total: stats.rows[0].total } };
}

async function userView(u) {
    const [pc, tasks, refData, wds, open] = await Promise.all([
        q('SELECT task FROM pending_claims WHERE user_id=$1', [u.id]),
        userTaskSet(u.id),
        referralData(u.id),
        q('SELECT req_id, amount, address, status, tx, created_at FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [u.id]),
        q(`SELECT token, started_at FROM ad_sessions WHERE user_id=$1 AND status='OPEN' AND started_at > $2 ORDER BY started_at DESC LIMIT 1`,
            [u.id, Date.now() - AD_TOKEN_TTL_MS])
    ]);
    const todayDay = utcDay();
    const pending = pc.rows[0];
    const o = open.rows[0];
    return {
        id: u.id,
        username: u.username,
        balance: fromMicro(u.balance),
        serverTime: Date.now(),
        isVerified: u.isVerified,
        rules: { minWithdraw: fromMicro(MIN_WITHDRAW), minRefs: refsNeeded(u), minAds: MIN_ADS },
        rewards: {
            task: TASK_REWARD / U, ref: REF_BONUS / U, daily: DAILY_BONUS / U, join: JOIN_BONUS / U,
            ad: AD_REWARD / U, line: 0, dayMax: 0
        },
        tasks: {
            tg2: tasks.has('tg2'), tg3: tasks.has('tg3'), yt1: tasks.has('yt1'), yt2: tasks.has('yt2')
        },
        taskLinks: { tg2: TG_TASKS.tg2.url, tg3: TG_TASKS.tg3.url },
        daily: { lastClaim: u.dailyAt || 0, reward: fromMicro(DAILY_BONUS) },
        ads: { reward: AD_REWARD / U, minWatch: AD_MIN_WATCH_MS, lastClaim: u.adLastClaim || 0, watched: u.adsWatched || 0 },
        security: { status: SECURITY_ON ? (u.secStatus || 'OK') : 'OK' },
        proof: pending ? { task: pending.task, status: 'ready' } : null,
        openAd: o ? { token: o.token, startedAt: Number(o.started_at), minWatch: AD_MIN_WATCH_MS, ready: Date.now() - Number(o.started_at) >= AD_MIN_WATCH_MS } : null,
        referrals: refData.rows,
        refStats: refData.stats,
        withdrawals: wds.rows.map(w => ({ id: w.req_id, amount: fromMicro(w.amount), address: w.address, status: w.status, date: Number(w.created_at), tx: w.tx })),
        _day: todayDay
    };
}

async function findUser(qs) {
    if (/^[0-9]+$/.test(qs)) return getUser(qs);
    const r = await q("SELECT * FROM users WHERE username=$1", [qs.startsWith("@") ? qs : "@" + qs]);
    return mapUser(r.rows[0]);
}
async function userStats(userId) {
    const [refs, paid] = await Promise.all([
        q('SELECT COUNT(*)::int AS n FROM referrals WHERE referrer_id=$1', [String(userId)]),
        q(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0) AS total FROM withdrawals WHERE user_id=$1 AND status='PAID'`, [String(userId)])
    ]);
    const u = await q('SELECT ads_watched FROM users WHERE id=$1', [String(userId)]);
    const ok = await q(`SELECT COUNT(*)::int AS n FROM ad_sessions WHERE user_id=$1 AND status='CLAIMED' AND monetag_ok`, [String(userId)]);
    return {
        confirmed: ok.rows[0].n,
        refs: refs.rows[0].n,
        ads: u.rows[0] ? Number(u.rows[0].ads_watched) : 0,
        totalWithdrawn: Number(paid.rows[0].total),
        paidCount: paid.rows[0].n
    };
}
const statsLine = s =>
    `👥 Verified Referrals: <b>${s.refs}</b>\n` +
    `🎬 Ads Watched: <b>${s.ads || 0}</b>\n` +
    `✅ Ad Network Confirmed: <b>${s.confirmed || 0}</b>\n` +
    `📤 Total Withdrawn: <b>${fmtD(s.totalWithdrawn)} ${COIN}</b> (${s.paidCount} paid)`;

// ---------- REFERRAL NOTIFICATION (referrer ko message) ----------
function referralNotifyText() {
    return `🔔 <b>REFERRAL BONUS RECEIVED!</b>\n\n` +
        `🎊 <b>Congratulations!</b> Your invitation was successful.\n\n` +
        `👤 <b>1 New Referral Confirmed</b>\n` +
        `💎 <b>+${fmtD(REF_BONUS)} ${COIN}</b> credited to your wallet!\n\n` +
        `🔥 Keep inviting friends, earn more rewards, and compete for the top spot on the weekly leaderboard.\n\n` +
        `🚀 <b>Your next reward is just one invite away!</b>\n\n` +
        CHANNEL_PAYOUTS.url;
}

// ---------- REFERRAL CREDIT (atomic: ek referee = ek referral, PK se) ----------
async function creditReferral(refereeId) {
    const u = await getUser(refereeId);
    if (!u || !u.isVerified || !u.referredBy || u.referredBy === u.id) return false;
    // Referral sirf tab jab friend ne app khol kar device check pass kiya ho
    const dev = await q('SELECT 1 FROM device_bindings WHERE user_id=$1 LIMIT 1', [u.id]);
    if (!dev.rows[0]) return false;
    const refId = u.referredBy;
    const res = await tx(async c => {
        const ins = await c.query(
            `INSERT INTO referrals (referee_id, referrer_id, bonus, created_at) VALUES ($1,$2,$3,$4)
             ON CONFLICT (referee_id) DO NOTHING RETURNING referee_id`,
            [u.id, refId, REF_BONUS, Date.now()]
        );
        if (!ins.rows[0]) return false;
        const up = await c.query('UPDATE users SET balance = balance + $2 WHERE id=$1 RETURNING id', [refId, REF_BONUS]);
        if (!up.rows[0]) throw new Error('referrer not found');
        return true;
    });
    if (res) {
        console.log(`✅ Referral credited: ${u.id} -> ${refId}`);
        tg('sendMessage', { chat_id: refId, text: referralNotifyText(), parse_mode: 'HTML', disable_web_page_preview: true })
            .then(r => { if (!r.ok) console.log('Referral notify failed:', r.description || ''); });
    }
    return res;
}
async function creditForReferrer(refId) {
    const r = await q(
        `SELECT id FROM users WHERE referred_by=$1 AND is_verified=TRUE
           AND id NOT IN (SELECT referee_id FROM referrals) LIMIT 500`, [String(refId)]);
    for (const k of r.rows) { try { await creditReferral(k.id); } catch (e) { console.log('creditForReferrer error:', e.message); } }
}

// ---------- VERIFY ----------
const JOIN_TEXT = '👋 <b>Welcome to BabyDoge Bank!</b>\n\nApp use karne ke liye dono channels join karo, phir <b>Check / Verify</b> dabao.';
function welcomeKb() {
    const rows = [];
    if (PUBLIC_URL.startsWith('https://')) rows.push([{ text: '🚀 Open App', web_app: { url: PUBLIC_URL } }]);
    rows.push([{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }]);
    rows.push([{ text: '💸 Payment Channel', url: CHANNEL_PAYOUTS.url }]);
    return { inline_keyboard: rows };
}
async function sendJoinPrompt(chatId, note) {
    const kb = { inline_keyboard: [
        [{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }],
        [{ text: '💸 Payment Channel', url: CHANNEL_PAYOUTS.url }],
        [{ text: '✅ Check / Verify', callback_data: 'check_verify' }]
    ] };
    return sendMsg(chatId, JOIN_TEXT + (note ? '\n\n⚠️ ' + esc(note) : ''), kb);
}
// 'OK' | 'NOT' | 'ERROR'
async function verifyUserNow(userId) {
    const id = String(userId);
    const r = await checkVerifyChannels(id);
    if (r.error) return 'ERROR';
    if (!r.ok) return 'NOT';
    await q('UPDATE users SET is_verified=TRUE WHERE id=$1', [id]);
    meCheckAt.set(id, Date.now());
    guardAt.delete(id);
    try {
        const u = await getUser(id);
        if (u && !(SECURITY_ON && u.secStatus === 'SECURITY_BLOCKED')) {
            await q('UPDATE users SET join_bonus=TRUE, balance = balance + $2 WHERE id=$1 AND join_bonus=FALSE', [id, JOIN_BONUS]);
        }
    } catch (e) { console.log('joinBonus error (ignored):', e.message); }
    try { await creditReferral(id); await creditForReferrer(id); } catch (e) { console.log('Referral step error (ignored):', e.message); }
    return 'OK';
}

// ---------- USER API ----------
app.post('/api/me', auth, wrap(async (req, res) => {
    let u = req.user;
    const since = Date.now() - (meCheckAt.get(u.id) || 0);
    if (u.isVerified && since > 5 * 60 * 1000) {
        meCheckAt.set(u.id, Date.now());
        checkVerifyChannels(u.id).then(async r => {
            if (r.ok === true) { try { await creditReferral(u.id); await creditForReferrer(u.id); } catch (e) { /* ignore */ } }
        }).catch(() => {});
    } else if (!u.isVerified && (u.joinBonus) && since > 5 * 1000) {
        meCheckAt.set(u.id, Date.now());
        const r = await checkVerifyChannels(u.id);
        if (r.ok) { await q('UPDATE users SET is_verified=TRUE WHERE id=$1', [u.id]); u = (await getUser(u.id)) || u; }
    }
    res.json({ ok: true, data: await userView(u) });
}));

app.post('/api/verify', auth, wrap(async (req, res) => {
    const u = req.user;
    const r = await checkVerifyChannels(u.id);
    if (r.error) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!r.ok) return res.json({ ok: false, missing: r.missing, error: 'Must join all channels and tap Check again.' });

    await q('UPDATE users SET is_verified=TRUE WHERE id=$1', [u.id]);
    meCheckAt.set(u.id, Date.now());
    guardAt.delete(u.id);
    let gotJoin = false;
    if (!secGate(u, 'reward')) {
        const jb = await q('UPDATE users SET join_bonus=TRUE, balance = balance + $2 WHERE id=$1 AND join_bonus=FALSE RETURNING id', [u.id, JOIN_BONUS]);
        gotJoin = jb.rowCount > 0;
    }
    try { await creditReferral(u.id); } catch (e) { console.log('creditReferral error (ignored):', e.message); }
    res.json({ ok: true, joinBonus: gotJoin, data: await userView(await getUser(u.id)) });
}));

// ---------- DAILY BONUS: 500,000 har 24 ghante ----------
async function dailyClaim(req, res) {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    const guard = await guardCached(u);
    if (guard) return res.json({ ok: false, error: guard });

    const now = Date.now();
    const done = await q(
        `UPDATE users SET daily_at=$2, balance = balance + $3
         WHERE id=$1 AND daily_at <= $4 RETURNING id`,
        [u.id, now, DAILY_BONUS, now - DAILY_MS]
    );
    if (!done.rowCount) {
        const left = Math.max(0, (u.dailyAt || 0) + DAILY_MS - now);
        return res.json({ ok: false, error: `Daily bonus ${Math.ceil(left / 3600000)} ghante baad milega.`, data: await userView(await getUser(u.id)) });
    }
    res.json({ ok: true, data: await userView(await getUser(u.id)) });
}
app.post('/api/daily/claim', auth, wrap(dailyClaim));
app.post('/api/daily', auth, wrap(dailyClaim));

// ---------- TELEGRAM TASKS ----------
app.post('/api/task', auth, wrap(async (req, res) => {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    const task = TG_TASKS[taskId];
    if (!task) return res.json({ ok: false, error: 'Invalid task' });
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });

    const m = await isMember(task.id, u.id);
    if (m === null) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!m) return res.json({ ok: false, error: 'Please join the channel first!' });

    const done = await tx(async c => {
        const ins = await c.query('INSERT INTO user_tasks (user_id, task_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING task_id',
            [u.id, taskId, Date.now()]);
        if (!ins.rows[0]) return false;
        await c.query('UPDATE users SET balance = balance + $2 WHERE id=$1', [u.id, TASK_REWARD]);
        return true;
    });
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(await getUser(u.id)) });
}));

async function ytSubmit(req, res) {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    if (!YT_TASKS.includes(taskId)) return res.json({ ok: false, error: 'Invalid task' });
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });
    const ts = await userTaskSet(u.id);
    if (ts.has(taskId)) return res.json({ ok: false, error: 'Task already claimed.' });
    const ex = await q('SELECT task FROM pending_claims WHERE user_id=$1', [u.id]);
    if (ex.rows[0]) {
        if (ex.rows[0].task === taskId) return res.json({ ok: true, alreadySubmitted: true, data: await userView(u) });
        return res.json({ ok: false, error: 'Please claim your pending reward first.', data: await userView(u) });
    }
    await q('INSERT INTO pending_claims (user_id, task, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [u.id, taskId, Date.now()]);
    res.json({ ok: true, data: await userView(u) });
}
async function ytClaim(req, res) {
    const u = req.user;
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });
    const pc = await q('SELECT task, created_at FROM pending_claims WHERE user_id=$1', [u.id]);
    const pending = pc.rows[0];
    if (!pending) return res.json({ ok: false, error: 'Nothing to claim. Tap Submit first.' });
    const wait = Number(pending.created_at) + YT_CLAIM_DELAY - Date.now();
    if (wait > 0) return res.json({ ok: false, error: `Please wait ${Math.ceil(wait / 1000)}s and try again.` });
    const done = await tx(async c => {
        const del = await c.query('DELETE FROM pending_claims WHERE user_id=$1 AND task=$2 RETURNING task', [u.id, pending.task]);
        if (!del.rows[0]) return false;
        const ins = await c.query('INSERT INTO user_tasks (user_id, task_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING task_id',
            [u.id, pending.task, Date.now()]);
        if (!ins.rows[0]) return false;
        await c.query('UPDATE users SET balance = balance + $2 WHERE id=$1', [u.id, TASK_REWARD]);
        return true;
    });
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(await getUser(u.id)) });
}
app.post('/api/yt/submit', auth, wrap(ytSubmit));
app.post('/api/yt/claim', auth, wrap(ytClaim));
app.post('/api/proof/start', auth, wrap(ytSubmit));
app.post('/api/proof/claim', auth, wrap(ytClaim));

// ---------- MONETAG POSTBACK (optional verification) ----------
// URL: https://YOUR-DOMAIN/api/monetag/postback?secret=MONETAG_POSTBACK_SECRET&ymid={ymid}&event_type={event_type}&reward_event_type={reward_event_type}&zone_id={zone_id}&request_var={request_var}&telegram_id={telegram_id}
app.get('/api/monetag/postback', wrap(async (req, res) => {
    if (!MONETAG_POSTBACK_SECRET || !safeEq(req.query.secret || '', MONETAG_POSTBACK_SECRET)) return res.sendStatus(403);
    const ymid = String(req.query.ymid || '');
    const ok = /^[a-f0-9]{32}$/.test(ymid) &&
        String(req.query.event_type || '') === 'impression' &&
        String(req.query.reward_event_type || '') === 'valued' &&
        String(req.query.zone_id || '') === MONETAG_ZONE_ID &&
        String(req.query.request_var || '') !== 'auto';
    if (ok) await q(`UPDATE ad_sessions SET monetag_ok=TRUE, monetag_at=$2 WHERE token=$1 AND status='OPEN'`, [ymid, Date.now()]);
    res.send('OK');
}));

// ---------- ADSGRAM REWARD URL ----------
// https://YOUR-DOMAIN/api/adsgram/reward?userid=[userId]&secret=ADSGRAM_REWARD_SECRET
app.get('/api/adsgram/reward', wrap(async (req, res) => {
    if (!ADSGRAM_REWARD_SECRET || !safeEq(req.query.secret || '', ADSGRAM_REWARD_SECRET)) return res.sendStatus(403);
    const uid = String(req.query.userid || '');
    if (/^\d{3,20}$/.test(uid)) {
        await q(`UPDATE ad_sessions SET monetag_ok=TRUE, monetag_at=$2 WHERE token=(
                   SELECT token FROM ad_sessions WHERE user_id=$1 AND status='OPEN' AND started_at >= $3 ORDER BY started_at DESC LIMIT 1)`,
            [uid, Date.now(), Date.now() - AD_TOKEN_TTL_MS]);
    }
    res.send('OK');
}));

// Cooldown + hourly + daily + IP limit (null = allowed)
async function adLimitError(u, req) {
    const now = Date.now();
    const dayStart = Date.parse(utcDay());
    const wait = Number(u.adLastClaim || 0) + AD_COOLDOWN_MS - now;
    if (wait > 0) return `Please wait ${Math.ceil(wait / 1000)} seconds before the next ad.`;
    const c = (await q(`SELECT COUNT(*) FILTER (WHERE claimed_at >= $2)::int AS day, COUNT(*) FILTER (WHERE claimed_at >= $3)::int AS hour
        FROM ad_sessions WHERE user_id=$1 AND status='CLAIMED' AND claimed_at >= $4`,
        [u.id, dayStart, now - 3600000, Math.min(dayStart, now - 3600000)])).rows[0];
    if (c.day >= AD_DAILY_LIMIT) return `Daily limit of ${AD_DAILY_LIMIT} ads reached. Come back tomorrow.`;
    if (c.hour >= AD_HOURLY_LIMIT) return `Hourly limit of ${AD_HOURLY_LIMIT} ads reached. Please try later.`;
    const ip = (await q(`SELECT COUNT(*)::int AS n FROM ad_sessions WHERE ip=$1 AND status='CLAIMED' AND claimed_at >= $2`, [normIpFn(req.ip), dayStart])).rows[0];
    if (ip.n >= AD_IP_DAILY_LIMIT) return 'Daily ad limit reached on this network.';
    return null;
}

// ---------- WATCH ADS ----------
app.post('/api/ad/start', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    if (!rl('adstart:' + u.id, 30, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    const ua = await secUaCheck(u, req);
    if (ua === 'BLOCKED' || ua === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(ua) });
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const limited = await adLimitError(u, req);
    if (limited) return res.json({ ok: false, error: limited });

    const now = Date.now();
    const out = await withLock('adst:' + u.id, async () => {
        // Pichla ad (claim na hua ho) 15s poore hone tak naya ad bilkul nahi khulega
        const last = (await q(`SELECT status, started_at FROM ad_sessions WHERE user_id=$1 ORDER BY started_at DESC LIMIT 1`, [u.id])).rows[0];
        if (last && last.status !== 'CLAIMED') {
            const age = now - Number(last.started_at);
            if (age < AD_MIN_WATCH_MS) {
                const left = Math.min(AD_MIN_WATCH_MS, AD_MIN_WATCH_MS - age);
                return { error: `Pehla ad abhi poora nahi hua. ${Math.ceil(left / 1000)} seconds wait karo.` };
            }
            if (AD_STRICT_CLAIM_FIRST && last.status === 'OPEN' && age < AD_TOKEN_TTL_MS) return { error: 'Please tap Claim on your current ad first.' };
        }
        await q(`UPDATE ad_sessions SET status='EXPIRED' WHERE user_id=$1 AND status='OPEN'`, [u.id]);
        if (u.adLastClaim && now - Number(u.adLastClaim) < AD_NEXT_MIN_MS) {
            const fa = await secRecord(u.id, 'FAST_AD_CYCLE', AF.W.FAST_AD_CYCLE, { ip: normIpFn(req.ip), reason: 'next ad opened ' + (now - Number(u.adLastClaim)) + 'ms after claim' });
            if (fa === 'BLOCKED' || fa === 'RESTRICTED') return { sec: fa };
        }
        const token = crypto.randomBytes(16).toString('hex');
        const txId = 'tx_' + crypto.randomBytes(8).toString('hex');
        await q(
            `INSERT INTO ad_sessions (token, tx_id, user_id, status, started_at, ip, ua) VALUES ($1,$2,$3,'OPEN',$4,$5,$6)`,
            [token, txId, u.id, Date.now(), normIpFn(req.ip), String(req.headers['user-agent'] || '').slice(0, 200)]
        );
        return { token, txId };
    });
    if (out.sec) return res.status(403).json({ ok: false, ...secReply(out.sec) });
    if (out.error) return res.json({ ok: false, error: out.error, data: await userView(u) });
    res.json({ ok: true, token: out.token, txId: out.txId, reward: AD_REWARD / U, minWatch: AD_MIN_WATCH_MS });
}));

async function adClaimDiagnose(u, tok, now, req) {
    const ip = normIpFn(req.ip);
    const f = (await q('SELECT * FROM ad_sessions WHERE token=$1', [tok])).rows[0];
    const sid = tok.slice(0, 8);
    const expired = 'Ad session expired. Please tap Open again.';
    if (!f) return { msg: expired, act: await secRecord(u.id, 'INVALID_SESSION', AF.W.INVALID_TOKEN, { sessionId: sid, ip, reason: 'unknown ad session id' }) };
    if (f.user_id !== u.id) return { msg: expired, act: await secRecord(u.id, 'SESSION_MANIPULATION', AF.W.FOREIGN_TOKEN, { sessionId: sid, txId: f.tx_id, ip, reason: 'session of another user' }) };
    if (f.status === 'CLAIMED') return { msg: 'This ad was already claimed.', act: 'LOG' };
    if (f.status === 'EXPIRED') return { msg: expired, act: 'LOG' };
    const watched = now - Number(f.started_at);
    if (watched < AD_MIN_WATCH_MS) {
        const act = await secRecord(u.id, 'EARLY_CLAIM', AF.W.EARLY_CLAIM, { sessionId: sid, txId: f.tx_id, ip, reason: `claimed after ${Math.round(watched)}ms` });
        await q(`UPDATE ad_sessions SET status='EXPIRED' WHERE token=$1 AND status='OPEN'`, [tok]);
        return { msg: 'Ad 15 seconds se pehle band ho gaya. Reward nahi mila. Dobara Watch Ad dabao aur poora ad dekho.', act };
    }
    if (AD_REQUIRE_POSTBACK() && !f.monetag_ok) return { msg: 'Ad not confirmed yet. Please wait a few seconds and try again.', act: 'LOG' };
    await q(`UPDATE ad_sessions SET status='EXPIRED' WHERE token=$1 AND status='OPEN'`, [tok]);
    return { msg: expired, act: 'LOG' };
}

app.post('/api/ad/claim', auth, wrap(async (req, res) => {
    const u = req.user;
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    if (!rl('adclaim:' + u.id, 40, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    const ua = await secUaCheck(u, req);
    if (ua === 'BLOCKED' || ua === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(ua) });

    const bad = AF.badRewardFields(req.body, AD_REWARD / U);
    if (bad.length) {
        const act = await secRecord(u.id, 'FAKE_REWARD_FIELD', AF.W.FAKE_REWARD, { ip: normIpFn(req.ip), reason: 'client sent: ' + bad.join(',') });
        if (act === 'BLOCKED' || act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(act) });
        return res.json({ ok: false, error: 'Invalid request.' });
    }
    const tok = String(req.body.token || '');
    if (!tok || tok.length > 64 || !/^[a-f0-9]+$/i.test(tok)) {
        const act = await secRecord(u.id, 'INVALID_SESSION', AF.W.INVALID_TOKEN, { ip: normIpFn(req.ip), reason: 'malformed session id' });
        if (act === 'BLOCKED' || act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(act) });
        return res.json({ ok: false, error: 'Invalid ad session.' });
    }
    const started = (await q('SELECT ua FROM ad_sessions WHERE token=$1 AND user_id=$2', [tok, u.id])).rows[0];
    if (SECURITY_ON && started && started.ua !== String(req.headers['user-agent'] || '').slice(0, 200)) {
        await secLog(u.id, 'CLIENT_CHANGED', { action: 'REJECTED', sessionId: tok.slice(0, 8), ip: normIpFn(req.ip), reason: 'ad started and claimed from different clients' });
        return res.json({ ok: false, error: 'Ad session expired. Please tap Open again.' });
    }

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const r = await withLock('adcl:' + u.id, async () => {
        const now = Date.now();
        const out = await tx(async c => {
            // ATOMIC: session sirf ek baar OPEN -> CLAIMED, aur sirf 15s ke baad (Monetag confirm ho to)
            const s = await c.query(
                `UPDATE ad_sessions SET status='CLAIMED', claimed_at=$4
                 WHERE token=$1 AND user_id=$2 AND status='OPEN' AND started_at <= $3 AND started_at >= $5
                   ${AD_REQUIRE_POSTBACK() ? 'AND monetag_ok = TRUE' : ''}
                 RETURNING *`,
                [tok, u.id, now - AD_MIN_WATCH_MS, now, now - AD_TOKEN_TTL_MS]
            );
            if (!s.rows[0]) return { fail: true };
            const up = await c.query(
                'UPDATE users SET balance = balance + $2, ads_watched = ads_watched + 1, ad_last_claim=$3 WHERE id=$1 RETURNING id',
                [u.id, AD_REWARD, now]
            );
            if (!up.rows[0]) throw new Error('user missing');
            return { s: s.rows[0], now };
        });
        if (out.fail) return { fail: await adClaimDiagnose(u, tok, now, req) };
        return out;
    });

    if (r.fail) {
        if (r.fail.act === 'BLOCKED' || r.fail.act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(r.fail.act) });
        return res.json({ ok: false, error: r.fail.msg });
    }
    const s = r.s;
    try {
        const lat = r.now - Number(s.started_at) - AD_MIN_WATCH_MS;
        const e = claimLat.get(u.id) || { t: 0, arr: [] };
        e.t = Date.now(); e.arr.push(lat); if (e.arr.length > 12) e.arr.shift();
        claimLat.set(u.id, e);
        if (AF.timingLooksMachine(e.arr)) {
            e.arr = [];
            secRecord(u.id, 'MACHINE_TIMING', AF.W.MACHINE_TIMING, { sessionId: tok.slice(0, 8), txId: s.tx_id, ip: normIpFn(req.ip), reason: 'constant claim latency' });
        }
    } catch (e2) { console.log('timing check error (ignored):', e2.message); }

    res.json({ ok: true, data: await userView(await getUser(u.id)), reward: AD_REWARD / U, txId: s.tx_id });
}));

// ---------- WITHDRAW ----------
const adminButtons = reqId => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve_${reqId}` }, { text: '❌ Reject', callback_data: `reject_${reqId}` }]] });

async function notifyAdminRequest(reqId, user, amt, address) {
    let st = '';
    try { st = '\n' + statsLine(await userStats(user.id)); } catch (e) { console.log('userStats error:', e.message); }
    await sendMsg(ADMIN_ID,
        `📤 <b>New Withdraw Request</b>\n\n` +
        `👤 User: <b>${esc(user.username || 'User')}</b>\n` +
        `🆔 User ID: <code>${esc(user.id)}</code>\n` +
        `💰 Amount: <b>${fmtD(amt)} ${COIN}</b> (BEP-20)\n` +
        `🏦 Address: <code>${esc(address)}</code>` + st,
        adminButtons(reqId)
    );
}

app.post('/api/withdraw', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!rl('wd:' + u.id, 5, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });

    const amt = toMicro(req.body.amount);
    const address = String(req.body.address || '').trim();
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    if (SECURITY_ON && u.secStatus === 'SECURITY_BLOCKED') return res.status(403).json({ ok: false, code: 'SECURITY_BLOCKED', error: 'Withdrawals are paused until admin review.' });
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return res.json({ ok: false, error: 'Invalid BEP-20 wallet address!' });
    if (!Number.isFinite(amt) || amt < MIN_WITHDRAW) return res.json({ ok: false, error: `Minimum withdrawal is ${fmtD(MIN_WITHDRAW)} ${COIN}!` });

    const adsDone = u.adsWatched || 0;
    if (adsDone < MIN_ADS) return res.json({ ok: false, error: `Watch at least ${MIN_ADS} ads before withdraw. You watched ${adsDone}.` });

    const needRefs = refsNeeded(u);
    if (needRefs > 0) {
        const refCount = (await q('SELECT COUNT(*)::int AS n FROM referrals WHERE referrer_id=$1 AND bonus > 0', [String(u.id)])).rows[0].n;
        if (refCount < needRefs) return res.json({ ok: false, error: `First withdrawal needs ${needRefs} referrals. You have ${refCount}.` });
    }

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const reqId = 'wd_' + crypto.randomBytes(6).toString('hex');
    let result;
    try {
        result = await tx(async c => {
            // Balance row lock: do requests ek saath same balance se withdraw nahi kar sakti
            const b = await c.query('SELECT balance FROM users WHERE id=$1 FOR UPDATE', [u.id]);
            if (!b.rows[0] || Number(b.rows[0].balance) < amt) return { err: 'Insufficient balance!' };
            await c.query('UPDATE users SET balance = balance - $2, wallet = $3 WHERE id=$1', [u.id, amt, address.toLowerCase()]);
            await c.query(
                `INSERT INTO withdrawals (req_id, user_id, amount, address, status, created_at) VALUES ($1,$2,$3,$4,'PENDING',$5)`,
                [reqId, u.id, amt, address, Date.now()]
            );
            return { ok: true };
        });
    } catch (e) {
        if (e && e.code === '23505') return res.json({ ok: false, error: 'You already have a pending withdrawal request.' });
        throw e;
    }
    if (result.err) return res.json({ ok: false, error: result.err });

    res.json({ ok: true, data: await userView(await getUser(u.id)) });
    notifyAdminRequest(reqId, u, amt, address).catch(e => console.log('notifyAdminRequest error:', e.message));
}));

// ---------- PAYMENT PROOF (approve hote hi Payment Channel me automatic post) ----------
const PROOF_IMG = process.env.PAYMENT_PROOF_IMG || '';
const maskUserId = id => { id = String(id); return id.length > 5 ? id.slice(0, 2) + '•••••' + id.slice(-3) : id; };
const PROOF_BUTTONS = { inline_keyboard: [
    [{ text: '🐶 Join BabyDoge Bank', url: `https://t.me/${BOT_USERNAME}` }],
    [{ text: '💸 Payment Channel', url: CHANNEL_PAYOUTS.url }]
] };
function paymentProofText({ uname, userId, amount, address, txHash }) {
    return `💎 <b>New Withdrawal Paid</b> 💰\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🎉 <b>Withdrawal Successfully Processed!</b>\n\n` +
        `Congratulations <b>${esc(uname)}</b>! Your withdrawal has been successfully processed.\n\n` +
        `📊 <b>TRANSACTION DETAILS</b>\n\n` +
        `👤 User ID: <b>${esc(maskUserId(userId))}</b>\n` +
        `💰 Currency: <b>$${COIN}</b>\n` +
        `💵 Amount: <b>${fmtD(amount)} $${COIN}</b>\n` +
        `✅ Status: <b>Completed</b>\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🏦 <b>WALLET INFORMATION</b>\n\n` +
        `Receiver: <code>${esc(address)}</code>\n` +
        (txHash ? `🧾 Tx: <a href="https://bscscan.com/tx/${esc(txHash)}">View on BscScan</a>\n` : '') +
        `\n━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🚀 <b>Keep Completing Tasks &amp; Growing Your Rewards!</b>\n\n` +
        `💎 <b>EARN MORE • WITHDRAW MORE</b>`;
}
async function sendPaymentProof(data) {
    const text = paymentProofText(data);
    if (PROOF_IMG) {
        const r = await tg('sendPhoto', { chat_id: PAYMENT_CHANNEL, photo: PROOF_IMG, caption: text.slice(0, 1024), parse_mode: 'HTML', reply_markup: PROOF_BUTTONS });
        if (r.ok) return r;
    }
    return tg('sendMessage', { chat_id: PAYMENT_CHANNEL, text, parse_mode: 'HTML', reply_markup: PROOF_BUTTONS, disable_web_page_preview: true });
}

// approve / decline: sirf PENDING wali request par, ek hi baar (atomic)
async function resolveWithdraw(reqId, approve, txHash) {
    const out = await tx(async c => {
        if (approve) {
            const w = await c.query(
                `UPDATE withdrawals SET status='PAID', tx=$2 WHERE req_id=$1 AND status='PENDING' RETURNING *`,
                [String(reqId), txHash || '']
            );
            if (!w.rows[0]) return null;
            await c.query('UPDATE users SET total_withdrawn = total_withdrawn + $2 WHERE id=$1', [w.rows[0].user_id, w.rows[0].amount]);
            return { row: w.rows[0], approved: true };
        }
        const w = await c.query(
            `UPDATE withdrawals SET status='DECLINED' WHERE req_id=$1 AND status='PENDING' RETURNING *`,
            [String(reqId)]
        );
        if (!w.rows[0]) return null;
        await c.query('UPDATE users SET balance = balance + $2 WHERE id=$1', [w.rows[0].user_id, w.rows[0].amount]);
        return { row: w.rows[0], approved: false };
    });
    if (!out) return { ok: false, message: 'Request already handled / not found' };
    const r = out.row;
    if (out.approved) {
        const uname = (await getUser(r.user_id) || {}).username || 'User';
        sendMsg(r.user_id, `✅ Your withdrawal of <b>${fmtD(r.amount)} ${COIN}</b> has been paid!` +
            (txHash ? `\n🔗 <a href="https://bscscan.com/tx/${esc(txHash)}">View transaction</a>` : ''));
        // Payment proof: approve hote hi Payment Channel me automatic post
        sendPaymentProof({ uname, userId: r.user_id, amount: r.amount, address: r.address, txHash })
            .then(x => {
                if (x.ok) console.log('✅ Payment proof posted to', PAYMENT_CHANNEL, 'for', r.req_id);
                else console.log('❌ Payment channel post failed:', x.description || '', '(bot ko', PAYMENT_CHANNEL, 'me ADMIN banao + "Post messages" permission do)');
            });
    } else {
        sendMsg(r.user_id, `❌ Your withdrawal of <b>${fmtD(r.amount)} ${COIN}</b> was declined and the amount was refunded.`);
    }
    return { ok: true, pr: { reqId: r.req_id, userId: r.user_id, amount: r.amount, address: r.address } };
}

// =====================================================
// WEEKLY REFERRAL CONTEST
// Ranking = is contest ke shuru hone ke baad banaye gaye verified referrals (referrals table se)
// Top 10 ko prize. Admin "Reset & Pay" se payout + naya contest.
// =====================================================
const CT_PRIZES_BD = [1e9, 5e8, 2e8, 1e8, 7e7, 5e7, 3e7, 2e7, 1.5e7, 1.5e7];
const CT_PRIZES = CT_PRIZES_BD.map(x => x * U);
const CT_POOL_BD = CT_PRIZES_BD.reduce((a, b) => a + b, 0);
const newContestId = seq => 'rc' + seq + '_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const ctMask = id => { id = String(id); return id.length > 6 ? id.slice(0, 3) + '***' + id.slice(-3) : id; };
const ctLog = (action, contestId, info) =>
    q('INSERT INTO contest_log (at, admin, action, contest_id, info) VALUES ($1,$2,$3,$4,$5)',
        [Date.now(), String(ADMIN_USERNAME || 'admin'), action, String(contestId || ''), String(info || '').slice(0, 500)])
        .catch(e => console.log('ctLog error:', e.message));

function mapContest(r) {
    return { key: r.key, contestId: r.contest_id, seq: r.seq, status: r.status, startedAt: Number(r.started_at), payBy: r.pay_by, payAt: Number(r.pay_at), lastError: r.last_error };
}
async function ctEnsure() {
    await q(`INSERT INTO contest_state (key, contest_id, seq, status, started_at) VALUES ('main', $1, 1, 'LIVE', $2) ON CONFLICT (key) DO NOTHING`,
        [newContestId(1), Date.now()]);
    const r = await q(`SELECT * FROM contest_state WHERE key='main'`);
    return mapContest(r.rows[0]);
}

const rkCache = new Map();
async function refRanking(sinceMs, fresh) {
    const key = String(sinceMs);
    const c = rkCache.get(key);
    if (!fresh && c && Date.now() - c.at < 15000) return c.list;
    const r = await q(
        `SELECT referrer_id AS id, COUNT(*)::int AS count FROM referrals WHERE created_at >= $1
         GROUP BY referrer_id ORDER BY count DESC`, [sinceMs]);
    const list = r.rows.map(x => ({ id: String(x.id), count: x.count }));
    rkCache.set(key, { at: Date.now(), list });
    return list;
}

app.post('/api/refcontest', auth, wrap(async (req, res) => {
    const u = req.user;
    const st = await ctEnsure();
    const list = await refRanking(st.startedAt);
    const idx = list.findIndex(x => x.id === u.id);
    const mine = idx >= 0 ? list[idx].count : 0;
    const rank = idx >= 0 && mine > 0 ? idx + 1 : null;
    const top = list.slice(0, 10).filter(x => x.count > 0).map(x => ({ id: x.id === u.id ? x.id : ctMask(x.id), count: x.count }));
    res.json({ ok: true, contest: { mine, rank, top, prizes: CT_PRIZES_BD, status: st.status, contestId: st.contestId, startedAt: st.startedAt, poolBD: CT_POOL_BD } });
}));

async function ctPickWinners(st) {
    const list = await refRanking(st.startedAt, true);
    const cand = list.filter(x => x.count > 0).slice(0, 60);
    if (!cand.length) return [];
    const docs = await q('SELECT id, username, is_banned, sec_status FROM users WHERE id = ANY($1::text[])', [cand.map(x => x.id)]);
    const info = new Map(docs.rows.map(d => [d.id, d]));
    const out = [];
    for (const c of cand) {
        if (out.length >= CT_PRIZES.length) break;
        const d = info.get(c.id);
        if (!d || d.is_banned || d.sec_status === 'SECURITY_BLOCKED') continue;
        out.push({ rank: out.length + 1, userId: c.id, username: d.username || 'User', referrals: c.count, reward: CT_PRIZES[out.length] });
    }
    return out;
}

async function ctPayWinner(contestId, rank, adminName) {
    const res = await tx(async c => {
        const w = await c.query(
            `UPDATE contest_winners SET status='PAID', tx_id=$3, paid_at=$4, paid_by=$5, error=''
             WHERE contest_id=$1 AND rank=$2 AND status <> 'PAID' RETURNING *`,
            [contestId, rank, 'rc_' + contestId + '_' + rank, Date.now(), adminName]
        );
        if (!w.rows[0]) return null;
        await c.query('UPDATE users SET balance = balance + $2 WHERE id=$1', [w.rows[0].user_id, Number(w.rows[0].reward)]);
        return w.rows[0];
    });
    if (res) {
        sendMsg(res.user_id, `🏆 <b>Weekly Referral Contest Reward!</b>\n\n🥇 Your position: <b>#${res.rank}</b>\n💰 <b>${fmtD(res.reward)} ${COIN}</b> added to your balance!`)
            .then(r => { if (!r.ok) console.log('Contest notify failed:', r.description || ''); });
    }
}

async function ctPayAndReset(adminName) {
    const lock = await q(
        `UPDATE contest_state SET status='PAYING', pay_by=$1, pay_at=$2
         WHERE key='main' AND status IN ('LIVE','DISTRIBUTION_FAILED') RETURNING *`,
        [adminName, Date.now()]);
    if (!lock.rows[0]) return { ok: false, message: 'Payout already running (or no contest). Please wait.' };
    const st = mapContest(lock.rows[0]);
    const cid = st.contestId;
    await ctLog('PAY_AND_RESET_START', cid, 'by ' + adminName);
    try {
        const have = await q('SELECT COUNT(*)::int AS n FROM contest_winners WHERE contest_id=$1', [cid]);
        if (!have.rows[0].n) {
            for (const p of await ctPickWinners(st)) {
                await q(`INSERT INTO contest_winners (contest_id, rank, user_id, username, referrals, reward) VALUES ($1,$2,$3,$4,$5,$6)
                         ON CONFLICT DO NOTHING`, [cid, p.rank, p.userId, p.username, p.referrals, p.reward]);
            }
        }
        const todo = await q(`SELECT rank FROM contest_winners WHERE contest_id=$1 AND status <> 'PAID' ORDER BY rank`, [cid]);
        let failed = 0;
        for (const w of todo.rows) {
            try { await ctPayWinner(cid, w.rank, adminName); }
            catch (e) {
                failed++;
                await q('UPDATE contest_winners SET error=$3 WHERE contest_id=$1 AND rank=$2', [cid, w.rank, String(e.message).slice(0, 200)]);
            }
        }
        if (failed) {
            await q(`UPDATE contest_state SET status='DISTRIBUTION_FAILED', last_error=$2 WHERE key='main' AND contest_id=$1`, [cid, failed + ' payment(s) failed']);
            await ctLog('PAY_FAILED', cid, failed + ' failed');
            return { ok: false, message: `${failed} payment(s) failed. Nothing was paid twice. Press again to retry.` };
        }
        const winners = (await q('SELECT * FROM contest_winners WHERE contest_id=$1 ORDER BY rank', [cid])).rows;
        const list = await refRanking(st.startedAt, true);
        await q(
            `INSERT INTO contest_archive (contest_id, seq, started_at, ended_at, participants, total_paid, closed_by, leaderboard, winners)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
            [cid, st.seq, st.startedAt, Date.now(), list.length,
                winners.filter(w => w.status === 'PAID').reduce((t, w) => t + Number(w.reward), 0), adminName,
                JSON.stringify(list.slice(0, 10).map((x, i) => ({ rank: i + 1, userId: x.id, referrals: x.count }))),
                JSON.stringify(winners.map(w => ({ rank: w.rank, userId: w.user_id, username: w.username, referrals: w.referrals, reward: Number(w.reward), status: w.status, txId: w.tx_id })))]
        );
        const nextSeq = st.seq + 1;
        await q(`UPDATE contest_state SET contest_id=$2, seq=$3, status='LIVE', started_at=$4, pay_by='', pay_at=0, last_error=''
                 WHERE key='main' AND contest_id=$1`, [cid, newContestId(nextSeq), nextSeq, Date.now()]);
        const paid = (await q(`SELECT COUNT(*)::int AS n FROM contest_winners WHERE contest_id=$1 AND status='PAID'`, [cid])).rows[0].n;
        await ctLog('PAY_AND_RESET_DONE', cid, paid + ' winners paid');
        return { ok: true, message: paid ? `Done! ${paid} winner(s) paid. New weekly contest started.` : 'No eligible winners. New contest started.' };
    } catch (e) {
        await q(`UPDATE contest_state SET status='DISTRIBUTION_FAILED', last_error=$2 WHERE key='main' AND contest_id=$1`, [cid, String(e.message).slice(0, 200)]).catch(() => {});
        await ctLog('PAY_ERROR', cid, e.message);
        return { ok: false, message: 'Error: ' + e.message + '. Retry safely.' };
    }
}

app.post('/admin/contest/reset', checkAdmin, wrap(async (req, res) => {
    res.json(await ctPayAndReset(String(ADMIN_USERNAME || 'admin')));
}));

app.get('/admin/contest', checkAdmin, wrap(async (req, res) => {
    const st = await ctEnsure();
    const [list, winners, hist, logs] = await Promise.all([
        refRanking(st.startedAt, true),
        q('SELECT * FROM contest_winners WHERE contest_id=$1 ORDER BY rank', [st.contestId]),
        q('SELECT * FROM contest_archive ORDER BY seq DESC LIMIT 8'),
        q('SELECT * FROM contest_log ORDER BY at DESC LIMIT 10')
    ]);
    const picks = winners.rows.length ? [] : await ctPickWinners(st);
    const prevRows = winners.rows.length
        ? winners.rows.map(w => ({ rank: w.rank, userId: w.user_id, username: w.username, count: w.referrals, reward: Number(w.reward), status: w.status, err: w.error }))
        : picks.map(p => ({ rank: p.rank, userId: p.userId, username: p.username, count: p.referrals, reward: p.reward, status: 'WILL PAY', err: '' }));
    const totalPay = prevRows.reduce((t, r) => t + r.reward, 0);
    const canPay = st.status === 'LIVE' || st.status === 'DISTRIBUTION_FAILED';
    const btnLabel = st.status === 'DISTRIBUTION_FAILED' ? '🔁 Retry Payout &amp; Reset' : '🏆 Reset &amp; Pay Winners';
    const dt = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const nameRows = (await q('SELECT id, username FROM users WHERE id = ANY($1::text[])', [list.slice(0, 20).map(x => x.id)])).rows;
    const names = new Map(nameRows.map(x => [x.id, x.username]));

    const prevHtml = prevRows.length
        ? `<table><tr><th>Rank</th><th>User ID</th><th>Username</th><th>Referrals</th><th>Reward</th><th>Status</th></tr>${prevRows.map(r =>
            `<tr><td>${r.rank}</td><td><code>${esc(r.userId)}</code></td><td>${esc(r.username)}</td><td>${r.count}</td><td><b>${fmtD(r.reward)}</b></td><td>${esc(r.status)}${r.err ? ' <span style="color:#ef4444">(' + esc(r.err) + ')</span>' : ''}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">Abhi koi referral nahi is contest me.</p>';
    const lbHtml = list.length
        ? `<table><tr><th>#</th><th>User ID</th><th>Username</th><th>Verified referrals (is contest me)</th></tr>${list.slice(0, 20).map((x, i) =>
            `<tr><td>${i + 1}</td><td><code>${esc(x.id)}</code></td><td>${esc(names.get(x.id) || '')}</td><td><b>${x.count}</b></td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">Koi participant nahi.</p>';
    const histHtml = hist.rows.length
        ? `<table><tr><th>#</th><th>Period</th><th>Users</th><th>Winners</th><th>Paid</th></tr>${hist.rows.map(h =>
            `<tr><td>${h.seq}</td><td>${dt(Number(h.started_at))}<br>→ ${dt(Number(h.ended_at))}</td><td>${h.participants}</td><td>${(h.winners || []).filter(w => w.status === 'PAID').length}</td><td>${fmtD(Number(h.total_paid))} ${COIN}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No archived contests yet.</p>';
    const logHtml = logs.rows.length
        ? `<table><tr><th>Time</th><th>Action</th><th>Info</th></tr>${logs.rows.map(l => `<tr><td>${dt(Number(l.at))}</td><td>${esc(l.action)}</td><td>${esc(l.info)}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No activity yet.</p>';

    res.send(`<!DOCTYPE html><html><head><title>Weekly Referral Contest</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#19f5a5;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#1d2a40;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:18px;font-weight:bold;color:#19f5a5;margin-top:6px;word-break:break-all}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px;overflow-x:auto}.card h3{color:#19f5a5;margin:0 0 10px;font-size:15px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:14px;border-radius:10px;cursor:pointer;width:100%;font-size:15px}.b:disabled{opacity:.4;cursor:not-allowed}
table{width:100%;border-collapse:collapse;min-width:560px}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;white-space:nowrap}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🏆 Weekly Referral Contest</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
<div class="grid">
<div class="st"><small>Status</small><div>${esc(st.status)}</div></div>
<div class="st"><small>Contest</small><div>#${st.seq}</div></div>
<div class="st"><small>Started</small><div style="font-size:13px">${dt(st.startedAt)}</div></div>
<div class="st"><small>Participants</small><div>${list.length}</div></div>
<div class="st"><small>Prize Pool</small><div>${CT_POOL_BD.toLocaleString('en-US')}</div></div></div>
${st.lastError ? `<p style="color:#ef4444;font-size:12px;margin-bottom:10px">Last error: ${esc(st.lastError)}</p>` : ''}
<div class="card"><h3>💰 Reset &amp; Pay Winners</h3>
<p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Top 10 (is contest me sab se zyada verified referrals) ko prize milega. Banned / blocked users skip. Phir naya contest. Total payout: <b>${fmtD(totalPay)} ${COIN}</b>.</p>
<button class="b" id="payBtn" ${canPay ? '' : 'disabled'}>${canPay ? btnLabel : '⏳ Payout running...'}</button></div>
<div class="card"><h3>${winners.rows.length ? '🏅 Winners (payment status)' : '🏅 Winner Preview'}</h3>${prevHtml}</div>
<div class="card"><h3>📊 Leaderboard (Top 20)</h3>${lbHtml}</div>
<div class="card"><h3>🗂 Previous Contests</h3>${histHtml}</div>
<div class="card"><h3>📝 Activity</h3>${logHtml}</div>
<script>
document.getElementById('payBtn').addEventListener('click',async function(){
if(!confirm('Pay winners ${fmtD(totalPay)} ${COIN} and start a NEW contest? This cannot be undone.'))return;
this.disabled=true;this.innerText='Processing...';
try{const r=await fetch('/admin/contest/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const d=await r.json();alert(d.message||'Done')}catch(e){alert('Network error. Check again before retrying.')}
location.reload()});
</script></body></html>`);
}));

// ---------- TELEGRAM WEBHOOK ----------
app.post('/api/webhook', async (req, res) => {
    if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) return res.sendStatus(403);
    res.sendStatus(200);
    try {
        const update = req.body;
        if (update.message && update.message.text !== undefined) {
            const msg = update.message;
            const chatId = String(msg.chat.id);
            const text = msg.text || '';
            if (msg.chat.type !== 'private') return;

            const known = await getUser(chatId);
            if (known && known.isBanned) return sendMsg(chatId, '⚠️ <b>Access Denied:</b> Your account has been banned.');

            if (text.startsWith('/start')) {
                const m = text.match(/^\/start(?:@\w+)?\s+(?:ref_?)?(\d{1,20})\s*$/i);
                let referrer = m ? m[1] : null;
                if (referrer === chatId) referrer = null;
                if (referrer && !(await getUser(referrer))) referrer = null;

                const user = await upsertUser(chatId, displayName(msg.from));
                if (referrer && user && !user.referredBy && !user.isVerified) {
                    await q('UPDATE users SET referred_by=$2 WHERE id=$1 AND referred_by IS NULL', [chatId, referrer]);
                }
                const vs = await verifyUserNow(chatId);
                if (vs === 'OK') await sendWelcome(chatId, welcomeKb());
                else await sendJoinPrompt(chatId, vs === 'ERROR' ? 'Channel check abhi nahi ho saka. Thori der baad "Check / Verify" dabao.' : null);
            } else if (text === '/admin' && chatId === ADMIN_ID) {
                await sendMsg(chatId, '👑 <b>BabyDoge Bank Admin</b>',
                    PUBLIC_URL ? { inline_keyboard: [[{ text: '🔐 Admin Login Panel', url: `${PUBLIC_URL}/admin/login` }]] } : undefined);
            }
        } else if (update.callback_query) {
            const cq = update.callback_query;
            const chatId = String(cq.message.chat.id);
            const data = cq.data || '';
            if (data === 'check_verify') {
                const uid = String(cq.from.id);
                const vs = await verifyUserNow(uid);
                if (vs === 'OK') {
                    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Verified! Bot khul gaya.' });
                    return sendWelcome(uid, welcomeKb());
                }
                const txt = vs === 'ERROR' ? 'Abhi check nahi ho saka, dobara try karo.' : 'Dono channels abhi join nahi hain.';
                return tg('answerCallbackQuery', { callback_query_id: cq.id, text: txt, show_alert: true });
            }
            const m = data.match(/^(approve|reject)_(wd_[a-f0-9]+)$/);
            if (!m) return;
            if (chatId !== ADMIN_ID) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Unauthorized!' });
            const approve = m[1] === 'approve';
            const r = await resolveWithdraw(m[2], approve, '');
            if (!r.ok) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: String(r.message || 'Already handled!').slice(0, 190), show_alert: true });
            tg('editMessageText', {
                chat_id: chatId, message_id: cq.message.message_id, parse_mode: 'HTML',
                text: `${approve ? '✅ <b>Approved</b>' : '❌ <b>Rejected</b>'}\nUser ID: ${esc(r.pr.userId)}\nAmount: ${fmtD(r.pr.amount)} ${COIN}`
            });
            tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Done!' });
        }
    } catch (e) {
        console.log('Webhook error:', e);
    }
});

// ---------- ADMIN PANEL ----------
const sessions = new Map();
const attempts = new Map();
const parseCookies = h => Object.fromEntries(
    (h || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(p => [p[0], decodeURIComponent(p.slice(1).join('='))])
);
function safeEq(a, b) {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(str) {
    let bits = '';
    for (const c of str) { const i = B32.indexOf(c); if (i < 0) return null; bits += i.toString(2).padStart(5, '0'); }
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(bytes);
}
function b32encode(buf) {
    let bits = '', out = '';
    for (const b of buf) bits += b.toString(2).padStart(8, '0');
    for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
    return out;
}
function totpAt(key, step) {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', key).update(buf).digest();
    const o = h[h.length - 1] & 15;
    const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 1000000).padStart(6, '0');
}
const ADMIN_TOTP_SECRET = (process.env.ADMIN_TOTP_SECRET || '').replace(/[\s=-]/g, '').toUpperCase();
if (ADMIN_TOTP_SECRET && !(b32decode(ADMIN_TOTP_SECRET) || []).length) {
    console.error('❌ ADMIN_TOTP_SECRET invalid.');
    process.exit(1);
}
const TOTP_ON = !!ADMIN_TOTP_SECRET;
const setupSecret = b32encode(crypto.randomBytes(20));
let lastTotpStep = 0;
function verifyTotp(secret, code) {
    const key = b32decode(secret);
    code = String(code || '').replace(/\s/g, '');
    if (!key || !key.length || !/^\d{6}$/.test(code)) return false;
    const cur = Math.floor(Date.now() / 30000);
    for (let d = -1; d <= 1; d++) {
        const st = cur + d;
        if (st > lastTotpStep && safeEq(totpAt(key, st), code)) { lastTotpStep = st; return true; }
    }
    return false;
}
function checkAdmin(req, res, next) {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t && sessions.has(t) && sessions.get(t) > Date.now()) return next();
    if (req.method === 'GET') return res.redirect('/admin/login');
    return res.status(401).json({ ok: false, message: 'Not logged in' });
}

app.get('/admin/login', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><title>Admin Login</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#fff;display:flex;justify-content:center;align-items:center;height:100vh;margin:0}.c{background:#0c121d;border:1px solid #1d2a40;padding:30px;border-radius:16px;width:90%;max-width:360px;text-align:center}h2{color:#19f5a5}input{width:100%;padding:12px;margin-bottom:12px;background:#05080f;border:1px solid #2a3a55;color:#fff;border-radius:8px}button{width:100%;padding:12px;background:#19f5a5;color:#031410;font-weight:bold;border:none;border-radius:8px;cursor:pointer}</style></head>
<body><div class="c"><h2>🏦 BabyDoge Bank Admin</h2><form action="/admin/login" method="POST"><input name="username" placeholder="Username" required><input type="password" name="password" placeholder="Password" required>${TOTP_ON ? '<input name="code" placeholder="2FA Code (6 digits)" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required>' : ''}<button>Login</button></form></div></body></html>`);
});

app.post('/admin/login', (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60 * 1000) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 5) return res.status(429).send('Too many attempts. Try again in 15 minutes.');
    const { username = '', password = '', code = '' } = req.body;
    const passOk = safeEq(username, ADMIN_USERNAME) & safeEq(password, ADMIN_PASSWORD);
    const codeOk = !TOTP_ON || verifyTotp(ADMIN_TOTP_SECRET, code);
    if (passOk && codeOk) {
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, Date.now() + 24 * 3600 * 1000);
        res.setHeader('Set-Cookie', `admin_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${PUBLIC_URL.startsWith('https') ? '; Secure' : ''}`);
        return res.redirect('/admin/dashboard');
    }
    a.n++;
    attempts.set(ip, a);
    res.send(`<script>alert('Invalid Credentials!');location.href='/admin/login'</script>`);
});

app.get('/admin/2fa-setup', checkAdmin, (req, res) => {
    const label = encodeURIComponent('BabyDoge Bank Admin');
    const uri = `otpauth://totp/${label}?secret=${setupSecret}&issuer=${label}&digits=6&period=30`;
    const body = TOTP_ON
        ? `<h2>✅ 2FA is ON</h2>`
        : `<h2>🔐 2FA Setup</h2><p>Authenticator me key daalo:</p><p><code>${setupSecret}</code></p><p><a href="${uri}">Open in Authenticator</a></p><p>Render env me <code>ADMIN_TOTP_SECRET</code> = <code>${setupSecret}</code> set karke redeploy karo.</p>`;
    res.send(`<!DOCTYPE html><html><head><title>2FA</title><style>body{background:#05080f;color:#f3f4f6;font-family:'Segoe UI',sans-serif;padding:20px}code{color:#19f5a5}a{color:#19f5a5}</style></head><body>${body}<p><a href="/admin/dashboard">← Back</a></p></body></html>`);
});

app.get('/admin/logout', (req, res) => {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t) sessions.delete(t);
    res.setHeader('Set-Cookie', 'admin_session=; Path=/; HttpOnly; Max-Age=0');
    res.redirect('/admin/login');
});

// ---------- DASHBOARD HELPERS ----------
async function withdrawRisk(uid, address) {
    const now = Date.now();
    const kids = (await q(
        `SELECT u.created_at, u.ads_watched FROM referrals r JOIN users u ON u.id = r.referee_id WHERE r.referrer_id=$1 LIMIT 2000`,
        [String(uid)])).rows;
    const inactive = kids.filter(k => Number(k.ads_watched) <= 0).length;
    const ts = kids.map(k => Number(k.created_at)).filter(Boolean).sort((a, b) => a - b);
    const burst = ts.length >= 4 && (ts[ts.length - 1] - ts[0]) < 60 * 60 * 1000;
    const ads24h = (await q(`SELECT COUNT(*)::int AS n FROM ad_sessions WHERE user_id=$1 AND status='CLAIMED' AND claimed_at > $2`,
        [String(uid), now - 24 * 3600 * 1000])).rows[0].n;
    const walletUsers = address ? (await q('SELECT COUNT(*)::int AS n FROM users WHERE wallet=$1 AND id<>$2', [String(address).toLowerCase(), String(uid)])).rows[0].n : 0;
    const me = await getUser(uid);
    const ageH = me && me.createdAt ? Math.round((now - me.createdAt) / 3600000) : null;
    const flags = []; let score = 0;
    if (kids.length >= 4 && inactive / kids.length >= 0.6) { flags.push(`${inactive}/${kids.length} refs never watched an ad`); score += 2; }
    if (burst) { flags.push('all refs joined within 1h'); score += 3; }
    if (walletUsers >= 1) { flags.push(`wallet also used by ${walletUsers} other account(s)`); score += 3; }
    if (ads24h >= AD_DAILY_LIMIT) { flags.push(`${ads24h} ads in 24h`); score += 2; }
    if (ageH !== null && ageH < 24) { flags.push(`account only ${ageH}h old`); score += 2; }
    return { level: score >= 3 ? 'HIGH' : (score >= 1 ? 'MED' : 'LOW'), score, flags, ads24h };
}
const riskCell = r => `${r.level === 'HIGH' ? '🔴' : r.level === 'MED' ? '🟡' : '🟢'} <small>${esc((r.flags || []).join(', ') || 'clean')}${r.ads24h ? ' | ads24h: ' + r.ads24h : ''}</small>`;

// Shared admin page styles (tables scroll sideways instead of squeezing text)
const ADMIN_CSS = `*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#19f5a5;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:8px}
.lo{background:#ef4444;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold;display:inline-block;margin:2px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#19f5a5;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px}.card h3{color:#19f5a5;margin:0 0 10px;font-size:15px}
.tw{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
input,textarea{background:#05080f;border:1px solid #2a3a55;color:#fff;padding:10px;border-radius:8px;width:100%;font-size:14px}.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.row input{flex:1;min-width:120px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:9px 14px;border-radius:8px;cursor:pointer;margin:2px}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse;min-width:640px}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;white-space:nowrap}th{color:#7e8ba3}td small{white-space:normal}code{color:#19f5a5}.box{background:#05080f;padding:12px;border-radius:8px;border:1px solid #1d2a40;margin-top:10px;font-size:13px;line-height:1.8}
.pg{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;align-items:center}.pg a{background:#1d2a40;color:#fff;padding:6px 10px;border-radius:6px;text-decoration:none;font-size:12px}.pg a.on{background:#19f5a5;color:#031410;font-weight:bold}
.rq{background:#05080f;border:1px solid #1d2a40;border-radius:10px;padding:12px;margin-bottom:10px;word-break:break-word}.rq-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}.rq-top b{font-size:14px}.rq-amt{color:#19f5a5;font-weight:bold;font-size:15px}.rq-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0}.rq-grid small,.rq-wallet small{display:block;color:#7e8ba3;font-size:11px}.rq-grid b{font-size:13px}.rq-wallet{margin-bottom:8px}.rq-wallet code{word-break:break-all;font-size:12px}.rq-risk{font-size:12px;margin:6px 0}.rq-btns{display:flex;gap:6px;flex-wrap:wrap}.rq-btns .b{flex:1;min-width:90px}`;

// ---------- ADMIN DASHBOARD ----------
app.get('/admin/dashboard', checkAdmin, wrap(async (req, res) => {
    const agg = (await q(`SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE is_verified)::int AS verified,
            COALESCE(SUM(balance),0) AS bal, COALESCE(SUM(total_withdrawn),0) AS paid,
            COALESCE(SUM(ads_watched),0) AS ads,
            COUNT(*) FILTER (WHERE sec_status='SECURITY_BLOCKED')::int AS blocked,
            COUNT(*) FILTER (WHERE sec_review)::int AS review
        FROM users`)).rows[0];
    const pending = (await q(`SELECT w.*, u.username FROM withdrawals w LEFT JOIN users u ON u.id = w.user_id
        WHERE w.status='PENDING' ORDER BY w.created_at DESC`)).rows;
    const pendingAmt = pending.reduce((t, r) => t + Number(r.amount), 0);
    const whi = await tg('getWebhookInfo', {});
    const wh = whi.ok ? whi.result : {};
    const qs = String(req.query.search || '').trim().slice(0, 64);
    const found = qs ? await findUser(qs) : null;

    const pRisk = await Promise.all(pending.map(r => withdrawRisk(r.user_id, r.address).catch(() => ({ level: 'LOW', flags: [], ads24h: 0 }))));
    const pStats = await Promise.all(pending.map(r => userStats(r.user_id).catch(() => ({ refs: 0, ads: 0, totalWithdrawn: 0, paidCount: 0 }))));
    const reqRows = pending.map((r, i) => `<tr><td><b>${esc(r.username || 'User')}</b><br><code>${esc(r.user_id)}</code></td><td><b>${fmtD(r.amount)} ${COIN}</b></td><td>${pStats[i].refs}</td><td>${pStats[i].ads}</td><td>${fmtD(pStats[i].totalWithdrawn)} (${pStats[i].paidCount})</td><td><code>${esc(r.address)}</code></td><td>${riskCell(pRisk[i])}</td>
<td><button class="b g" data-act="req" data-do="approve" data-id="${esc(r.req_id)}">Approve</button> <button class="b r" data-act="req" data-do="reject" data-id="${esc(r.req_id)}">Reject</button> <button class="b r" data-act="blk" data-uid="${esc(r.user_id)}">Block</button></td></tr>`).join('');

    const reqCards = pending.map((r, i) => `<div class="rq">
<div class="rq-top"><div><b>${esc(r.username || 'User')}</b><br><code>${esc(r.user_id)}</code></div><div class="rq-amt">${fmtD(r.amount)} ${COIN}</div></div>
<div class="rq-grid"><div><small>Verified refs</small><b>${pStats[i].refs}</b></div><div><small>Ads watched</small><b>${pStats[i].ads}</b></div><div><small>Withdrawn (paid #)</small><b>${fmtD(pStats[i].totalWithdrawn)} (${pStats[i].paidCount})</b></div><div><small>Requested</small><b>${new Date(Number(r.created_at)).toISOString().slice(0, 16).replace('T', ' ')}</b></div></div>
<div class="rq-wallet"><small>Wallet (BEP-20)</small><code>${esc(r.address)}</code></div>
<div class="rq-risk">${riskCell(pRisk[i])}</div>
<div class="rq-btns"><button class="b g" data-act="req" data-do="approve" data-id="${esc(r.req_id)}">✅ Approve</button><button class="b r" data-act="req" data-do="reject" data-id="${esc(r.req_id)}">❌ Reject</button><button class="b r" data-act="blk" data-uid="${esc(r.user_id)}">🚫 Block</button></div>
</div>`).join('');

    let userBox = '';
    if (found) {
        const fs = await userStats(found.id).catch(() => ({ refs: 0 }));
        userBox = `<div class="box">
<p>👤 <b>${esc(found.username)}</b> | ID: <code>${esc(found.id)}</code></p>
<p>💰 Balance: <b>${fmtD(found.balance)} ${COIN}</b> | 📤 Withdrawn: <b>${fmtD(found.totalWithdrawn)} ${COIN}</b></p>
<p>✅ Verified: ${found.isVerified ? 'Yes' : 'No'} | 🚫 Banned: ${found.isBanned ? 'Yes' : 'No'} | 👥 Referrals: ${fs.refs} | Referred by: ${esc(found.referredBy || 'Direct')} | 🎬 Ads: ${found.adsWatched}</p>
<div class="row"><input type="number" step="any" id="amt" placeholder="Amount (${COIN})">
<button class="b g" data-act="bal" data-do="add" data-uid="${esc(found.id)}">+ Add</button>
<button class="b r" data-act="bal" data-do="cut" data-uid="${esc(found.id)}">- Cut</button>
<button class="b r" data-act="ban" data-do="ban" data-uid="${esc(found.id)}">Ban</button>
<button class="b g" data-act="ban" data-do="unban" data-uid="${esc(found.id)}">Unban</button>
<button class="b g" data-act="cref" data-uid="${esc(found.id)}">Credit Referral</button>
<button class="b" data-act="devreset" data-uid="${esc(found.id)}">Reset Device</button></div>
<div class="row"><input id="smsg" placeholder="Message to this user"><button class="b" data-act="msg" data-uid="${esc(found.id)}">Send</button></div></div>`;
    } else if (qs) userBox = '<p style="color:#ef4444">User not found!</p>';

    res.send(`<!DOCTYPE html><html><head><title>BabyDoge Bank Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${ADMIN_CSS}</style></head><body>
<div class="top"><h1>🏦 BabyDoge Bank Admin</h1><span><a class="lo" style="background:#60a5fa;color:#031410" href="/admin/users">👥 All Users</a><a class="lo" style="background:#60a5fa;color:#031410" href="/admin/ads-list">🎬 Ads List</a><a class="lo" style="background:#f59e0b;color:#031410" href="/admin/security">🛡 Security${agg.blocked ? ' (' + agg.blocked + ')' : ''}</a><a class="lo" style="background:#19f5a5;color:#031410" href="/admin/contest">🏆 Referral Contest</a><a class="lo" href="/admin/logout">Logout</a></span></div>
<p style="font-size:12px;margin-bottom:6px">${TOTP_ON ? '🔒 2FA: <b>ON</b>' : '⚠️ 2FA: <b style="color:#f59e0b">OFF</b> - <a href="/admin/2fa-setup" style="color:#19f5a5">Enable now</a>'} | 🛡 Anti-fraud: <b>${SECURITY_ON ? 'ON' : 'OFF'}</b> | 🗄 DB: <b>PostgreSQL</b></p>
<p style="font-size:12px;color:#7e8ba3;margin-bottom:12px;word-break:break-all">Webhook: <code>${esc(wh.url || 'NOT SET')}</code> | Pending: ${esc(wh.pending_update_count || 0)}${wh.last_error_message ? ' | <span style="color:#ef4444">Last error: ' + esc(wh.last_error_message) + '</span>' : ''} | Server: ${esc(PUBLIC_URL || 'PUBLIC_URL not set')} | Bot: @${esc(BOT_USERNAME)}</p>
<div class="grid">
<div class="st"><small>Total Users</small><div>${agg.total}</div></div>
<div class="st"><small>Verified</small><div>${agg.verified}</div></div>
<div class="st"><small>Users' Balance</small><div>${fmtD(agg.bal)} ${COIN}</div></div>
<div class="st"><small>Paid Out</small><div>${fmtD(agg.paid)} ${COIN}</div></div>
<div class="st"><small>Pending Requests</small><div>${pending.length} (${fmtD(pendingAmt)})</div></div>
<div class="st"><small>🎬 Total Ads</small><div>${Number(agg.ads).toLocaleString('en-US')}</div></div></div>
<div class="card"><h3>⏳ Pending Withdrawal Requests</h3>${pending.length ? `<button class="b g" style="width:100%;margin-bottom:10px" data-act="apprall">✅ Approve ALL (${pending.length})</button>${reqCards}` : '<p style="color:#7e8ba3;font-size:12px">No pending requests.</p>'}</div>
<div class="card"><h3>🔍 Search &amp; Manage User</h3><form method="GET" class="row"><input name="search" placeholder="Telegram ID or @username" value="${esc(qs)}"><button class="b">Search</button></form>${userBox}</div>
<div class="card"><h3>🛠 Referral Repair</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Verified users jinke referrer ko referral credit nahi mila, unhe ek click me theek karo.</p><button class="b g" style="width:100%" data-act="rep">Repair All Referrals</button></div>
<div class="card"><h3>📢 Broadcast</h3><input id="bcimg" placeholder="Image link (optional, direct i.ibb.co/...jpg)" style="width:100%;margin-bottom:10px"><textarea id="bc" rows="3" placeholder="Message to all users..."></textarea><button class="b" style="margin-top:10px;width:100%" data-act="bc">Send Broadcast</button></div>
<script>
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const d=await r.json();alert(d.message||'Done');return d}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-act]');if(!b)return;const a=b.dataset.act;let d;
if(a==='req')d=await post('/admin/action',{reqId:b.dataset.id,action:b.dataset.do});
else if(a==='apprall'){if(!confirm('Approve ALL pending? Pehle payments bhej do.'))return;d=await post('/admin/approveall',{})}
else if(a==='blk'){if(!confirm('Is user ko bot se bilkul block karna hai?'))return;d=await post('/admin/ads-list/block',{userId:b.dataset.uid,action:'block'})}
else if(a==='bal'){const amount=document.getElementById('amt').value;if(!amount)return alert('Enter amount');d=await post('/admin/balance',{userId:b.dataset.uid,amount,action:b.dataset.do})}
else if(a==='ban')d=await post('/admin/ban',{userId:b.dataset.uid,action:b.dataset.do});
else if(a==='cref')d=await post('/admin/creditref',{userId:b.dataset.uid});
else if(a==='msg'){const message=document.getElementById('smsg').value;if(!message)return;d=await post('/admin/msg',{userId:b.dataset.uid,message})}
else if(a==='devreset'){if(!confirm('Is user ka device lock hatana hai?'))return;d=await post('/admin/device/reset',{userId:b.dataset.uid})}
else if(a==='rep'){if(!confirm('Repair all missed referrals?'))return;d=await post('/admin/repairrefs',{})}
else if(a==='bc'){const message=document.getElementById('bc').value;const image=document.getElementById('bcimg').value.trim();if(!message&&!image)return;if(!confirm('Send to all users?'))return;d=await post('/admin/broadcast',{message,image})}
if(a!=='msg'&&a!=='bc')location.reload()});
</script></body></html>`);
}));

// ---------- ADMIN: ALL USERS (paged, nothing hidden) ----------
app.get('/admin/users', checkAdmin, wrap(async (req, res) => {
    const PER = 50;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const qs = String(req.query.q || '').trim().slice(0, 64).replace(/^@/, '');
    const where = qs ? 'WHERE id ILIKE $1 OR username ILIKE $1' : '';
    const pat = qs ? '%' + qs + '%' : null;
    const total = (await q(`SELECT COUNT(*)::int AS n FROM users ${where}`, pat ? [pat] : [])).rows[0].n;
    const pages = Math.max(1, Math.ceil(total / PER));
    const cur = Math.min(page, pages);
    const params = pat ? [pat, PER, (cur - 1) * PER] : [PER, (cur - 1) * PER];
    const rowsQ = await q(
        `SELECT id, username, is_verified, is_banned, balance, ads_watched, referred_by, created_at
         FROM users ${where} ORDER BY created_at DESC LIMIT $${pat ? 2 : 1} OFFSET $${pat ? 3 : 2}`, params);
    const verifiedAll = (await q('SELECT COUNT(*) FILTER (WHERE is_verified)::int AS v, COUNT(*)::int AS t FROM users')).rows[0];
    const dt = ms => ms ? new Date(Number(ms)).toISOString().slice(0, 10) : '-';
    const rowsHtml = rowsQ.rows.map((u, i) => `<tr><td>${(cur - 1) * PER + i + 1}</td><td><b>${esc(u.username || 'User')}</b></td><td><code>${esc(u.id)}</code></td>
<td>${u.is_verified ? '✅ Yes' : '❌ No'}</td><td>${u.is_banned ? '🚫 Yes' : 'No'}</td><td>${fmtD(u.balance)}</td><td>${u.ads_watched}</td><td>${u.referred_by ? '<code>' + esc(u.referred_by) + '</code>' : 'Direct'}</td><td>${dt(u.created_at)}</td></tr>`).join('');
    const pgLink = p => `/admin/users?page=${p}${qs ? '&q=' + encodeURIComponent(qs) : ''}`;
    let pg = '';
    for (let p = 1; p <= pages; p++) {
        if (pages > 12 && Math.abs(p - cur) > 2 && p !== 1 && p !== pages) { if (p === 2 || p === pages - 1) pg += '<span style="color:#7e8ba3">…</span>'; continue; }
        pg += `<a href="${pgLink(p)}" class="${p === cur ? 'on' : ''}">${p}</a>`;
    }
    res.send(`<!DOCTYPE html><html><head><title>All Users</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${ADMIN_CSS}</style></head><body>
<div class="top"><h1>👥 All Users</h1><span><a class="lo" style="background:#1d2a40" href="/admin/dashboard">← Dashboard</a></span></div>
<div class="grid">
<div class="st"><small>Total users</small><div>${verifiedAll.t}</div></div>
<div class="st"><small>Verified</small><div>${verifiedAll.v}</div></div>
<div class="st"><small>Showing (filter)</small><div>${total}</div></div>
<div class="st"><small>Page</small><div>${cur} / ${pages}</div></div></div>
<div class="card"><form method="GET" class="row"><input name="q" placeholder="Search ID or @username" value="${esc(qs)}"><button class="b">Search</button>${qs ? '<a class="b" style="text-decoration:none" href="/admin/users">Clear</a>' : ''}</form></div>
<div class="card"><div class="tw"><table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Verified</th><th>Banned</th><th>Balance</th><th>Ads</th><th>Referred by</th><th>Joined</th></tr>${rowsHtml || '<tr><td colspan="9">No users.</td></tr>'}</table></div>
<div class="pg">${pg}</div></div>
</body></html>`);
}));

app.post('/admin/action', checkAdmin, wrap(async (req, res) => {
    const { reqId, action } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.json({ ok: false, message: 'Invalid action' });
    const r = await resolveWithdraw(reqId, action === 'approve', '');
    if (!r.ok) return res.json({ ok: false, message: r.message });
    res.json({ ok: true, message: `Request ${action}d!` });
}));

app.post('/admin/approveall', checkAdmin, wrap(async (req, res) => {
    const list = (await q(`SELECT req_id FROM withdrawals WHERE status='PENDING' ORDER BY created_at`)).rows;
    if (!list.length) return res.json({ ok: false, message: 'No pending requests.' });
    res.json({ ok: true, message: `Approving ${list.length} request(s) in background. 1-2 minute baad refresh karo.` });
    (async () => {
        for (const p of list) {
            try { await resolveWithdraw(p.req_id, true, ''); } catch (e) { console.log('approveall error', p.req_id, e.message); }
            await sleep(3200);
        }
    })();
}));

app.post('/admin/balance', checkAdmin, wrap(async (req, res) => {
    const { userId, action } = req.body;
    const amt = toMicro(req.body.amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 1e9 * U) return res.json({ ok: false, message: 'Invalid amount' });
    const r = action === 'add'
        ? await q('UPDATE users SET balance = balance + $2 WHERE id=$1 RETURNING *', [String(userId), amt])
        : await q('UPDATE users SET balance = balance - $2 WHERE id=$1 AND balance >= $2 RETURNING *', [String(userId), amt]);
    if (!r.rows[0]) return res.json({ ok: false, message: 'User not found or balance too low' });
    const u = mapUser(r.rows[0]);
    sendMsg(u.id, action === 'add' ? `🎁 Admin added +${fmtD(amt)} ${COIN} to your balance!` : `⚠️ Admin deducted ${fmtD(amt)} ${COIN} from your balance.`);
    res.json({ ok: true, message: `Done. New balance: ${fmtD(u.balance)} ${COIN}` });
}));

app.post('/admin/ban', checkAdmin, wrap(async (req, res) => {
    const ban = req.body.action === 'ban';
    const r = await q('UPDATE users SET is_banned=$2 WHERE id=$1 RETURNING id', [String(req.body.userId), ban]);
    if (!r.rows[0]) return res.json({ ok: false, message: 'User not found' });
    sendMsg(String(req.body.userId), ban ? '🚫 <b>Account Banned</b> by admin.' : '✅ <b>Account Unbanned</b> by admin.');
    res.json({ ok: true, message: ban ? 'User banned' : 'User unbanned' });
}));

app.post('/admin/device/reset', checkAdmin, wrap(async (req, res) => {
    const userId = String(req.body.userId || '');
    const r = await q('DELETE FROM device_bindings WHERE user_id=$1', [userId]);
    await secLog(userId, 'ADMIN_DEVICE_RESET', { action: 'ADMIN_DEVICE_RESET', reason: 'by ' + String(ADMIN_USERNAME) });
    res.json({ ok: true, message: `Device reset. ${r.rowCount} device(s) removed.` });
}));

app.post('/admin/creditref', checkAdmin, wrap(async (req, res) => {
    const u = await getUser(req.body.userId);
    if (!u) return res.json({ ok: false, message: 'User not found' });
    if (!u.referredBy) return res.json({ ok: false, message: 'This user has no referrer.' });
    if (!u.isVerified) return res.json({ ok: false, message: 'User is not verified yet.' });
    const done = await creditReferral(u.id);
    res.json({ ok: done, message: done ? 'Referral credited.' : 'Nothing to credit (already credited).' });
}));

app.post('/admin/repairrefs', checkAdmin, wrap(async (req, res) => {
    const users = (await q(`SELECT id FROM users WHERE is_verified AND referred_by IS NOT NULL AND id NOT IN (SELECT referee_id FROM referrals)`)).rows;
    let n = 0;
    for (const x of users) { try { if (await creditReferral(x.id)) n++; } catch (e) { console.log('Repair error', x.id, e.message); } }
    res.json({ ok: true, message: `Repaired ${n} missed referral(s) out of ${users.length}.` });
}));

app.post('/admin/msg', checkAdmin, wrap(async (req, res) => {
    const u = await getUser(req.body.userId);
    if (!u) return res.json({ ok: false, message: 'User not found' });
    await sendMsg(u.id, `📩 Message from Admin:\n\n${String(req.body.message).slice(0, 3000)}`, undefined, false);
    res.json({ ok: true, message: 'Message sent!' });
}));

app.post('/admin/broadcast', checkAdmin, wrap(async (req, res) => {
    const message = String(req.body.message || '').slice(0, 3500);
    const image = String(req.body.image || '').trim();
    if (!message.trim() && !image) return res.json({ ok: false, message: 'Empty message' });
    if (image) {
        let u;
        try { u = new URL(image); } catch (e) { return res.json({ ok: false, message: 'Image link galat hai.' }); }
        if (!/^https?:$/.test(u.protocol)) return res.json({ ok: false, message: 'Image link http/https hona chahiye.' });
    }
    const ids = (await q('SELECT id FROM users WHERE NOT is_banned')).rows.map(r => r.id);
    if (!ids.length) return res.json({ ok: false, message: 'No users.' });
    const sendOne = id => image
        ? tg('sendPhoto', { chat_id: id, photo: image, ...(message && message.length <= 1000 ? { caption: message } : {}) })
        : sendMsg(id, message, undefined, false);
    res.json({ ok: true, message: `Broadcast started for ${ids.length} users.` });
    for (const id of ids) { await sendOne(id); await sleep(60); }
}));

// ---------- ADMIN: SECURITY ----------
app.post('/admin/security/action', checkAdmin, wrap(async (req, res) => {
    const userId = String(req.body.userId || '');
    const action = String(req.body.action || '');
    if (!userId || !['unblock', 'ban', 'clear', 'restrict'].includes(action)) return res.json({ ok: false, message: 'Invalid request' });
    const now = Date.now();
    let r;
    if (action === 'unblock') r = await q(`UPDATE users SET sec_status='OK', sec_reason='', sec_until=0, sec_score=0, sec_score_at=$2, sec_restrict_count=0, sec_review=FALSE WHERE id=$1 RETURNING id`, [userId, now]);
    else if (action === 'clear') r = await q('UPDATE users SET sec_review=FALSE WHERE id=$1 RETURNING id', [userId]);
    else if (action === 'ban') r = await q('UPDATE users SET is_banned=TRUE, sec_review=FALSE WHERE id=$1 RETURNING id', [userId]);
    else r = await q(`UPDATE users SET sec_status='RESTRICTED', sec_reason='ADMIN: manual restriction', sec_at=$2, sec_until=$3, sec_review=TRUE WHERE id=$1 RETURNING id`, [userId, now, now + AF.CFG.RESTRICT_MS]);
    if (!r.rows[0]) return res.json({ ok: false, message: 'User not found' });
    await secLog(userId, 'ADMIN_' + action.toUpperCase(), { action: 'ADMIN_' + action.toUpperCase(), reason: 'by ' + String(ADMIN_USERNAME) });
    res.json({ ok: true, message: `Done: ${action}` });
}));

app.get('/admin/security', checkAdmin, wrap(async (req, res) => {
    const now = Date.now(), d1 = now - 24 * 3600 * 1000;
    const [flagged, logs, byType] = await Promise.all([
        q(`SELECT id, username, sec_status, sec_reason, sec_at, sec_review, is_banned FROM users
           WHERE sec_status='SECURITY_BLOCKED' OR (sec_status='RESTRICTED' AND sec_until > $1) OR sec_review ORDER BY sec_at DESC LIMIT 100`, [now]),
        q('SELECT * FROM security_logs ORDER BY at DESC LIMIT 60'),
        q('SELECT type, COUNT(*)::int AS n FROM security_logs WHERE at > $1 GROUP BY type ORDER BY n DESC', [d1])
    ]);
    const dt = ms => ms ? new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '-';
    const flaggedHtml = flagged.rows.length ? `<div class="tw"><table><tr><th>User</th><th>Status</th><th>Reason</th><th>When</th><th>Action</th></tr>${flagged.rows.map(x =>
        `<tr><td><code>${esc(x.id)}</code><br>${esc(x.username)}${x.is_banned ? ' 🚫' : ''}</td><td>${esc(x.sec_status || 'OK')}</td><td>${esc(x.sec_reason || '-')}</td><td>${dt(x.sec_at)}</td><td><button class="b" data-uid="${esc(x.id)}" data-do="unblock">Unblock</button> <button class="b" data-uid="${esc(x.id)}" data-do="clear">Clear</button> <button class="b" data-uid="${esc(x.id)}" data-do="ban">Ban</button></td></tr>`).join('')}</table></div>` : '<p style="color:#7e8ba3">No flagged accounts.</p>';
    const logHtml = logs.rows.length ? `<div class="tw"><table><tr><th>Time</th><th>User</th><th>Type</th><th>Action</th><th>Reason</th></tr>${logs.rows.map(l =>
        `<tr><td>${dt(l.at)}</td><td><code>${esc(l.user_id)}</code></td><td>${esc(l.type)}</td><td>${esc(l.action)}</td><td>${esc(l.reason || '')}</td></tr>`).join('')}</table></div>` : '<p style="color:#7e8ba3">No events.</p>';
    const typeHtml = byType.rows.map(x => `<span style="margin-right:12px">${esc(x.type)}: <b>${x.n}</b></span>`).join('') || 'none';
    res.send(`<!DOCTYPE html><html><head><title>Security</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${ADMIN_CSS}h1{color:#f59e0b}</style></head><body>
<h1>🛡 Security (anti-fraud: ${SECURITY_ON ? 'ON' : 'OFF'})</h1><p><a href="/admin/dashboard" style="color:#19f5a5">← Dashboard</a></p>
<div class="card"><h3>24h by type</h3><p style="font-size:12px">${typeHtml}</p></div>
<div class="card"><h3>Flagged</h3>${flaggedHtml}</div>
<div class="card"><h3>Events</h3>${logHtml}</div>
<script>
document.addEventListener('click',async e=>{const b=e.target.closest('[data-uid]');if(!b)return;
if(b.dataset.do==='ban'&&!confirm('Permanently ban?'))return;
const r=await fetch('/admin/security/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:b.dataset.uid,action:b.dataset.do})});
const d=await r.json();alert(d.message||'Done');location.reload()});
</script></body></html>`);
}));

// ---------- ADMIN: ADS LIST + BLOCK ----------
app.get('/admin/ads-list', checkAdmin, wrap(async (req, res) => {
    const now = Date.now();
    const dayStart = Date.parse(utcDay());
    const tenAgo = now - 10 * 60 * 1000;
    const [users, todayRows, activeRows, totalRow, openRow] = await Promise.all([
        q('SELECT id, username, ads_watched, is_banned FROM users WHERE ads_watched > 0 ORDER BY ads_watched DESC LIMIT 300'),
        q(`SELECT user_id AS id, COUNT(*)::int AS n FROM ad_sessions WHERE status='CLAIMED' AND claimed_at >= $1 GROUP BY user_id`, [dayStart]),
        q(`SELECT user_id AS id, COUNT(*)::int AS n, MAX(claimed_at) AS last FROM ad_sessions WHERE status='CLAIMED' AND claimed_at > $1
           GROUP BY user_id ORDER BY n DESC LIMIT 200`, [tenAgo]),
        q('SELECT COALESCE(SUM(ads_watched),0) AS t FROM users'),
        q(`SELECT COUNT(*)::int AS n FROM ad_sessions WHERE status='OPEN' AND started_at > $1`, [now - AD_TOKEN_TTL_MS])
    ]);
    const todayMap = new Map(todayRows.rows.map(r => [r.id, r.n]));
    const activeIds = activeRows.rows.map(r => r.id);
    const actUsers = activeIds.length ? (await q('SELECT id, username, is_banned FROM users WHERE id = ANY($1::text[])', [activeIds])).rows : [];
    const nameOf = new Map(actUsers.map(x => [x.id, x.username]));
    const bannedOf = new Map(actUsers.map(x => [x.id, !!x.is_banned]));
    const btn = (id, banned) => '<input type="checkbox" class="sel" value="' + esc(id) + '"> ' + (banned
        ? '<button class="b g" data-uid="' + esc(id) + '" data-do="unblock">Unblock</button>'
        : '<button class="b r" data-uid="' + esc(id) + '" data-do="block">Block</button>');
    const rows = users.rows.map((u, i) =>
        '<tr><td>' + (i + 1) + '</td><td><b>' + esc(u.username || 'User') + '</b></td><td><code>' + esc(u.id) + '</code></td><td><b>' + u.ads_watched + '</b></td><td>' + (todayMap.get(u.id) || 0) + '</td><td>' + (u.is_banned ? '🚫 Blocked' : '✅ OK') + '</td><td>' + btn(u.id, u.is_banned) + '</td></tr>').join('');
    const activeHtml = activeRows.rows.length
        ? '<div class="tw"><table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Last 10 min ads</th><th>Last claim</th><th>Action</th></tr>' +
          activeRows.rows.map((r, i) => '<tr><td>' + (i + 1) + '</td><td><b>' + esc(nameOf.get(r.id) || 'User') + '</b></td><td><code>' + esc(r.id) + '</code></td><td><b>' + r.n + '</b></td><td>' + new Date(Number(r.last)).toISOString().slice(11, 19) + ' UTC</td><td>' + btn(r.id, bannedOf.get(r.id)) + '</td></tr>').join('') + '</table></div>'
        : '<p style="color:#7e8ba3;font-size:12px">Pichle 10 minute me koi active user nahi.</p>';
    res.send(`<!DOCTYPE html><html><head><title>Ads List</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${ADMIN_CSS}h1{color:#60a5fa}.card h3{color:#60a5fa}</style></head><body>
<h1>🎬 Ads List</h1><p><a href="/admin/dashboard" style="color:#19f5a5">← Dashboard</a> | Total ads: <b>${Number(totalRow.rows[0].t).toLocaleString('en-US')}</b> | Abhi ads dekh rahe: <b>${openRow.rows[0].n}</b></p>
<p style="font-size:12px;color:#7e8ba3">Ye list sirf wo users dikhati hai jinhone kam az kam 1 ad dekha ho. Poori user list ke liye <a href="/admin/users" style="color:#19f5a5">All Users</a> dekho.</p>
<div class="card"><h3>☑️ Multiple select</h3><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="b" data-sel="all">Sab select</button><button class="b" data-sel="none">Clear</button><button class="b r" data-bulk="block">Selected ko Block</button><button class="b g" data-bulk="unblock">Selected ko Unblock</button></div></div>
<div class="card"><h3>🟢 Active (pichle 10 minute)</h3>${activeHtml}</div>
<div class="card"><h3>Top 300 users (ad dekhne wale)</h3><div class="tw"><table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Total Ads</th><th>Aaj</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="7">Abhi tak koi ad nahi.</td></tr>'}</table></div></div>
<script>
document.addEventListener('click',async e=>{
  const sb=e.target.closest('[data-sel]');
  if(sb){const on=sb.dataset.sel==='all';document.querySelectorAll('.sel').forEach(x=>{x.checked=on});return}
  const bb=e.target.closest('[data-bulk]');
  if(bb){const ids=[...new Set([...document.querySelectorAll('.sel:checked')].map(x=>x.value))];if(!ids.length)return alert('Pehle users select karo');
    if(!confirm(ids.length+' user(s) ko '+bb.dataset.bulk+' karna hai?'))return;
    const r=await fetch('/admin/ads-list/bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userIds:ids,action:bb.dataset.bulk})});
    const d=await r.json();alert(d.message||'Done');location.reload();return}
  const b=e.target.closest('[data-uid]');if(!b)return;
  if(b.dataset.do==='block'&&!confirm('Is user ko bot se bilkul block karna hai?'))return;
  const r=await fetch('/admin/ads-list/block',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:b.dataset.uid,action:b.dataset.do})});
  const d=await r.json();alert(d.message||'Done');location.reload();
});
</script></body></html>`);
}));

app.post('/admin/ads-list/block', checkAdmin, wrap(async (req, res) => {
    const userId = String(req.body.userId || '').replace(/[^0-9]/g, '').slice(0, 20);
    const block = req.body.action === 'block';
    if (!userId) return res.json({ ok: false, message: 'User ID galat hai' });
    const r = await q('UPDATE users SET is_banned=$2 WHERE id=$1 RETURNING id', [userId, block]);
    if (!r.rows[0]) return res.json({ ok: false, message: 'User not found' });
    await secLog(userId, block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', { action: block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', reason: 'by ' + String(ADMIN_USERNAME) });
    sendMsg(userId, block ? '🚫 <b>Your account has been blocked by admin.</b>' : '✅ <b>Your account has been unblocked by admin.</b>');
    res.json({ ok: true, message: block ? 'User blocked (app + bot start band)' : 'User unblocked' });
}));

app.post('/admin/ads-list/bulk', checkAdmin, wrap(async (req, res) => {
    const block = req.body.action === 'block';
    const ids = (Array.isArray(req.body.userIds) ? req.body.userIds : []).map(x => String(x).replace(/[^0-9]/g, '').slice(0, 20)).filter(Boolean);
    const uniq = [...new Set(ids)].slice(0, 500);
    if (!uniq.length) return res.json({ ok: false, message: 'Koi user select nahi' });
    const r = await q('UPDATE users SET is_banned=$2 WHERE id = ANY($1::text[])', [uniq, block]);
    res.json({ ok: true, message: (block ? 'Blocked ' : 'Unblocked ') + r.rowCount + ' user(s).' });
    for (const id of uniq) {
        await secLog(id, block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', { action: block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', reason: 'bulk by ' + String(ADMIN_USERNAME) });
        await sendMsg(id, block ? '🚫 <b>Your account has been blocked by admin.</b>' : '✅ <b>Your account has been unblocked by admin.</b>');
        await sleep(60);
    }
}));

// ---------- HEALTH / PING / 404 ----------
app.get('/health', (req, res) => res.send(dbReady ? 'OK' : 'OK (database connecting)'));
app.get('/api/ping', (req, res) => res.json({ ok: true, db: dbReady, version: 'babydoge-bank-pg-v1' }));
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

// ---------- START ----------
const PORT = process.env.PORT || 3000;
const httpServer = app.listen(PORT, async () => {
    console.log(`Server running on port ${PORT}`);
    initDB();
    if (PUBLIC_URL.startsWith('https://')) {
        const r = await tg('setWebhook', { url: `${PUBLIC_URL}/api/webhook`, secret_token: WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'] });
        console.log(r.ok ? '✅ Telegram webhook set' : '❌ Webhook failed', r.description || '');
        setInterval(() => { fetch(PUBLIC_URL + '/health', { signal: AbortSignal.timeout(10000) }).catch(() => {}); }, 10 * 60 * 1000).unref();
    } else {
        console.log('⚠️ PUBLIC_URL (https) not set - webhook not configured.');
    }
});
httpServer.keepAliveTimeout = 65 * 1000;
httpServer.headersTimeout = 66 * 1000;
