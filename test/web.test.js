const assert = require('node:assert/strict');
const { scryptSync } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { createWebRouter } = require('../adapters/web');

const password = 'web-test-password';
const salt = Buffer.alloc(16, 7);
const origin = 'https://sensors.example.test';

async function fixture(t, query) {
    const app = express();
    const logs = [];
    const record = (message, fields) => logs.push({ message, ...fields });
    app.use('/web-api', createWebRouter({
        config: { origin, username: 'tester', passwordHash: salt.toString('hex') + ':' + scryptSync(password, salt, 64).toString('hex') },
        db: { query },
        log: { info: record, warn: record, error: record }
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = 'http://127.0.0.1:' + server.address().port + '/web-api';
    function login(value, ip = '192.0.2.10', source = origin) {
        return fetch(url + '/login', {
            method: 'POST',
            headers: { Origin: source, 'X-Real-IP': ip, 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'tester', password: value })
        });
    }
    return { url, login, logs };
}

test('Web login requires the site origin, blocks three failures per IP, and logout invalidates the session', async t => {
    const { url, login, logs } = await fixture(t, () => assert.fail('unexpected database access'));
    assert.equal((await fetch(url + '/devices')).status, 401);
    assert.equal((await login(password, undefined, 'https://other.example.test')).status, 403);
    assert.equal((await login('bad')).status, 401);
    assert.equal((await login('bad')).status, 401);
    const banned = await login('bad');
    assert.equal(banned.status, 429);
    assert.equal(banned.headers.get('Retry-After'), '600');
    assert.equal((await login(password)).status, 429);
    const success = await login(password, '192.0.2.11');
    assert.equal(success.status, 200);
    const setCookie = success.headers.get('Set-Cookie');
    assert.match(setCookie, /HttpOnly; Secure; SameSite=Lax/);
    const headers = { Cookie: setCookie.split(';')[0], Origin: origin };
    assert.deepEqual(await (await fetch(url + '/session', { headers })).json(), { authenticated: true });
    assert.equal((await fetch(url + '/logout', { method: 'POST', headers })).status, 204);
    assert.equal((await fetch(url + '/devices', { headers })).status, 401);
    assert.equal(JSON.stringify(logs).includes(password), false);
    assert.equal(JSON.stringify(logs).includes(headers.Cookie), false);
});

test('Web history uses both sort keys and export enforces the row limit and download cooldown', async t => {
    const time = 1_796_140_800_000;
    const deviceId = 3;
    const dataType = 0;
    const { url, login, logs } = await fixture(t, async (sql, args) => {
        if (sql.includes('FROM devices d')) return [{ id: deviceId, work: null }];
        if (sql.startsWith('SELECT device_id FROM devices')) return [{ device_id: deviceId }];
        if (sql.includes('MAX(id)')) return [{ maxId: 501 }];
        if (sql.includes('COUNT(*)')) return [{ count: 501 }];
        if (sql.includes('ORDER BY recorded_at DESC')) {
            const startId = args.length === 3 ? 100 : args.at(-2) - 1;
            return Array.from({ length: Math.min(startId, 51) }, (_, i) => ({ id: startId - i, deviceId, dataType, value: 1, time }));
        }
        if (sql.includes('ORDER BY recorded_at ASC')) {
            const startId = args.length === 6 ? 1 : args.at(-3) + 1;
            return Array.from({ length: startId === 1 ? 500 : 1 }, (_, i) => ({ id: startId + i, deviceId, dataType, value: 1, time }));
        }
        assert.fail('unexpected query');
    });
    const response = await login(password);
    const headers = { Cookie: response.headers.get('Set-Cookie').split(';')[0] };
    assert.deepEqual(await (await fetch(url + '/devices', { headers })).json(), { items: [{ id: deviceId, status: 'unknown' }] });
    const path = url + '/devices/003';
    const history = await (await fetch(path + '/history?type=0', { headers })).json();
    assert.equal(history.items.length, 50);
    assert.equal(history.nextCursor, time + '.51');
    const older = await (await fetch(path + '/history?type=0&cursor=' + history.nextCursor, { headers })).json();
    assert.equal(older.items.length, 50);
    assert.equal(older.nextCursor, null);
    const exportPath = path + '/export?type=0&start=' + time + '&end=' + (time + 1000);
    const exported = await fetch(exportPath, { headers });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('Content-Disposition'), /^attachment;/);
    assert.equal((await exported.json()).length, 501);
    const repeat = await fetch(exportPath, { headers });
    assert.equal(repeat.status, 429);
    assert.ok(Number(repeat.headers.get('Retry-After')) > 0);
    assert.ok(logs.some(log => log.operation === 'export' && log.exportResult === 'completed' && log.rows === 501));

    const second = await fixture(t, async sql => {
        if (sql.startsWith('SELECT device_id FROM devices')) return [{ device_id: deviceId }];
        if (sql.includes('MAX(id)')) return [{ maxId: 20_001 }];
        if (sql.includes('COUNT(*)')) return [{ count: 20_001 }];
        assert.fail('oversize export must not start streaming');
    });
    const other = await second.login(password);
    const otherHeaders = { Cookie: other.headers.get('Set-Cookie').split(';')[0] };
    assert.equal((await fetch(exportPath.replace(url, second.url), { headers: otherHeaders })).status, 413);
});
