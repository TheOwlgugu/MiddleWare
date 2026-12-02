const express = require('express');
const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { isIP } = require('node:net');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { TYPES } = require('../core/reading');
const { createWebReadings, DAY, MAX_ROWS } = require('../core/web-readings');

const deriveKey = promisify(scrypt);
const COOKIE = '__Host-iot_session';
const SESSION_MS = 8 * 3_600_000;
const BAN_MS = 600_000;
const WINDOW_MS = 10_000;
const TYPE_IDS = Object.keys(TYPES).map(Number).filter(id => TYPES[id].store !== false);
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };

function clientIp(req) {
    const address = req.socket.remoteAddress;
    const forwarded = req.get('X-Real-IP');
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
    return local && forwarded && isIP(forwarded) ? forwarded : address;
}

function sessionToken(req) {
    const match = (req.headers.cookie || '').match(/(?:^|;\s*)__Host-iot_session=([0-9a-f]{64})(?:;|$)/);
    return match?.[1];
}

function integer(value, min, max) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function limited(res, milliseconds, error) {
    return res.set('Retry-After', String(Math.max(1, Math.ceil(milliseconds / 1000))))
        .status(429).json({ error });
}

function createWebRouter({ config, db, log }) {
    const router = express.Router();
    const passwordHash = /^([0-9a-f]{32}):([0-9a-f]{128})$/i.exec(config.passwordHash);
    let origin;
    try {
        const url = new URL(config.origin);
        if (url.origin === config.origin && url.protocol === 'https:') origin = url.origin;
        if (url.origin === config.origin && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) {
            origin = url.origin;
        }
    } catch {
        // Web 模块仅在配置完整时启用。
    }
    if (!origin || !config.username || !passwordHash) {
        if (config.origin || config.username || config.passwordHash) log.warn('【Web】登录配置不完整，接口未启用');
        router.use((req, res) => res.status(503).json({ error: '网站接口尚未启用。' }));
        return router;
    }

    const [, salt, expected] = passwordHash;
    const storedKey = Buffer.from(expected, 'hex');
    const readings = createWebReadings(db);
    const sessions = new Map();
    const failures = new Map();
    const pendingLogins = new Set();
    let loginWindow = { until: 0, count: 0 };
    let queryWindow = { until: 0, count: 0 };
    let queriesInFlight = 0;
    let lastExport = 0;
    let exporting = false;

    router.use((req, res, next) => {
        const started = Date.now();
        const fields = { requestId: randomBytes(8).toString('hex'), operation: req.method };
        res.locals.webLog = fields;
        res.set('Cache-Control', 'no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.once('close', () => {
            const status = res.writableFinished ? res.statusCode : 499;
            const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
            log[level]('【Web】请求', { ...fields, status, elapsedMs: Date.now() - started });
        });
        if (req.method === 'POST' && req.get('Origin') !== origin) {
            return res.status(403).json({ error: '请求来源不匹配。' });
        }
        next();
    });

    function authenticated(req) {
        return (sessions.get(sessionToken(req)) || 0) > Date.now();
    }

    router.post('/login', express.json({ limit: '2kb' }), async (req, res) => {
        const ip = clientIp(req);
        Object.assign(res.locals.webLog, { operation: 'login', ip });
        const now = Date.now();
        for (const [key, entry] of failures) {
            if (entry.until <= now) failures.delete(key);
        }
        const failure = failures.get(ip);
        if (failure?.count >= 3) return limited(res, failure.until - now, '尝试次数过多，请稍后登录。');
        if (now >= loginWindow.until) loginWindow = { until: now + 60_000, count: 0 };
        if (loginWindow.count >= 30) return limited(res, loginWindow.until - now, '登录请求过多。');
        if (pendingLogins.size >= 2 || pendingLogins.has(ip)) return limited(res, 1000, '请稍后再试。');
        const { username, password } = req.body || {};
        if (typeof username !== 'string' || typeof password !== 'string' || username.length > 128 || password.length > 256) {
            return res.status(400).json({ error: '请填写有效的用户名和密码。' });
        }
        loginWindow.count++;
        pendingLogins.add(ip);
        try {
            const actual = await deriveKey(password, Buffer.from(salt, 'hex'), 64);
            if (!timingSafeEqual(actual, storedKey) || username !== config.username) {
                const count = (failure?.count || 0) + 1;
                failures.set(ip, { count, until: Date.now() + BAN_MS });
                if (count >= 3) return limited(res, BAN_MS, '尝试次数过多，请 10 分钟后再试。');
                return res.status(401).json({ error: '用户名或密码错误。' });
            }
            failures.delete(ip);
            sessions.delete(sessionToken(req));
            for (const [token, expires] of sessions) {
                if (expires <= now) sessions.delete(token);
            }
            if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
            const token = randomBytes(32).toString('hex');
            sessions.set(token, Date.now() + SESSION_MS);
            res.cookie(COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_MS }).json({ authenticated: true });
        } finally {
            pendingLogins.delete(ip);
        }
    });

    router.get('/session', (req, res) => {
        res.locals.webLog.operation = 'session';
        res.json({ authenticated: authenticated(req) });
    });

    router.post('/logout', (req, res) => {
        res.locals.webLog.operation = 'logout';
        sessions.delete(sessionToken(req));
        res.clearCookie(COOKIE, COOKIE_OPTIONS).status(204).end();
    });

    function secure(operation, handler) {
        return async (req, res) => {
            const fields = res.locals.webLog;
            fields.operation = operation;
            if (!authenticated(req)) return res.status(401).json({ error: '请先登录。' });
            if (operation === 'export') return handler(req, res, fields);
            const now = Date.now();
            if (now >= queryWindow.until) queryWindow = { until: now + WINDOW_MS, count: 0 };
            if (queryWindow.count >= 30) return limited(res, queryWindow.until - now, '查询请求过多。');
            if (queriesInFlight >= 4) return limited(res, 1000, '查询处理中，请稍后再试。');
            queryWindow.count++;
            queriesInFlight++;
            try {
                await handler(req, res, fields);
            } finally {
                queriesInFlight--;
            }
        };
    }

    function deviceScope(operation, { metric = false, range }, handler) {
        return secure(operation, async (req, res, fields) => {
            const deviceId = integer(req.params.id, 1, 999);
            const dataType = metric ? integer(req.query.type, 0, 99) : undefined;
            const start = range ? integer(req.query.start, 0, 4_102_444_800_000) : undefined;
            const end = range ? integer(req.query.end, 0, 4_102_444_800_000) : undefined;
            if (deviceId === null || (metric && !TYPE_IDS.includes(dataType)) ||
                (range && (start === null || end === null || end <= start || end - start > range))) {
                return res.status(400).json({ error: '设备、指标或时间范围无效。' });
            }
            const scope = { deviceId, dataType, start, end };
            Object.assign(fields, scope);
            // 导出冷却先于数据库访问，在导出处理函数里检查登记状态。
            if (operation !== 'export' && !await readings.exists(deviceId)) {
                return res.status(404).json({ error: '设备未登记。' });
            }
            return handler(req, res, scope, fields);
        });
    }

    router.get('/devices', secure('devices', async (req, res, fields) => {
        const items = await readings.devices();
        fields.rows = items.length;
        res.json({ items });
    }));

    router.get('/devices/:id/latest', deviceScope('latest', {}, async (req, res, scope, fields) => {
        const items = await readings.latest(scope.deviceId, TYPE_IDS);
        fields.rows = items.length;
        res.json({ items });
    }));

    router.get('/devices/:id/chart', deviceScope('chart', { metric: true, range: DAY }, async (req, res, scope, fields) => {
        const result = await readings.chart(scope);
        fields.rows = result.items.length;
        res.json(result);
    }));

    router.get('/devices/:id/history', deviceScope('history', { metric: true }, async (req, res, scope, fields) => {
        const cursor = req.query.cursor;
        const parts = typeof cursor === 'string' && /^(\d{1,13})\.(\d{1,10})$/.exec(cursor);
        if (cursor !== undefined && !parts) return res.status(400).json({ error: '分页游标无效。' });
        const result = await readings.history(scope, parts ? { time: Number(parts[1]), id: Number(parts[2]) } : null);
        fields.rows = result.items.length;
        res.json(result);
    }));

    router.get('/devices/:id/export', deviceScope('export', { metric: true, range: 7 * DAY }, async (req, res, scope, fields) => {
        const gap = lastExport + WINDOW_MS - Date.now();
        if (exporting || gap > 0) return limited(res, gap, '下载处理中或冷却中。');
        exporting = true;
        lastExport = Date.now();
        const controller = new AbortController();
        const cancel = () => {
            if (!res.writableFinished) controller.abort();
        };
        res.once('close', cancel);
        try {
            if (!await readings.exists(scope.deviceId)) return res.status(404).json({ error: '设备未登记。' });
            const { ceiling, count } = await readings.prepareExport(scope);
            if (controller.signal.aborted) return;
            fields.rows = count;
            if (count > MAX_ROWS) return res.status(413).json({ error: '超过 20,000 条，请缩小时间范围。' });
            const summary = { count: 0 };
            const stamp = time => new Date(time + 8 * 3_600_000).toISOString().slice(0, 16).replaceAll('-', '').replace('T', '-').replace(':', '');
            const filename = `${String(scope.deviceId).padStart(3, '0')}_${TYPES[scope.dataType].name}_${stamp(scope.start)}至${stamp(scope.end)}.json`;
            fields.exportResult = 'interrupted';
            res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
            res.type('application/json');
            const stream = Readable.from(readings.exportJson(scope, ceiling, summary, controller.signal));
            res.once('finish', () => {
                fields.rows = summary.count;
                fields.exportResult = 'completed';
            });
            await pipeline(stream, res, { signal: controller.signal });
        } catch (error) {
            if (!controller.signal.aborted) throw error;
            if (error.code !== 'ABORT_ERR' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                log.error('【Web】导出中断', { requestId: fields.requestId });
            }
        } finally {
            res.off('close', cancel);
            exporting = false;
        }
    }));

    router.use((req, res) => res.status(404).json({ error: '接口不存在。' }));
    router.use((err, req, res, next) => {
        if (res.headersSent || res.destroyed) return next(err);
        if (err.status === 400 || err.status === 413) return res.status(err.status).json({ error: '请求内容无效。' });
        log.error('【Web】处理失败', { requestId: res.locals.webLog?.requestId, code: err.code });
        res.status(500).json({ error: '暂时无法处理请求，请稍后再试。' });
    });
    return router;
}

module.exports = { createWebRouter };
