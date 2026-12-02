const DAY = 86_400_000;
const MAX_ROWS = 20_000;
const PAGE = 50;
const BATCH = 500;
const COLUMNS = 'id, device_id AS deviceId, data_type AS dataType, value, UNIX_TIMESTAMP(recorded_at) * 1000 AS time';

function toReading(row) {
    return {
        deviceId: Number(row.deviceId),
        dataType: Number(row.dataType),
        value: Number(Number(row.value).toFixed(2)),
        time: Number(row.time)
    };
}

function createWebReadings(db) {
    async function devices() {
        const rows = await db.query(
            `SELECT d.device_id AS id,
                    (SELECT s.work FROM device_status_log s
                     WHERE s.device_id = d.device_id
                     ORDER BY s.recorded_at DESC, s.id DESC LIMIT 1) AS work
             FROM devices d WHERE d.device_id BETWEEN 1 AND 999 ORDER BY d.device_id`
        );
        return rows.map(({ id, work }) => ({
            id: Number(id),
            status: work == null ? 'unknown' : String(work).endsWith('9') ? 'offline' : 'online'
        }));
    }

    async function exists(id) {
        const rows = await db.query('SELECT device_id FROM devices WHERE device_id = ?', [id]);
        return rows.length > 0;
    }

    async function latest(id, types) {
        const queries = types.map(() => `(SELECT ${COLUMNS} FROM readings
            WHERE device_id = ? AND data_type = ?
              AND recorded_at IS NOT NULL AND value IS NOT NULL
            ORDER BY recorded_at DESC, id DESC LIMIT 1)`);
        const rows = await db.query(queries.join(' UNION ALL '), types.flatMap(type => [id, type]));
        return rows.map(toReading);
    }

    function select(scope, limit, direction, cursor, ceiling) {
        const conditions = ['device_id = ?', 'data_type = ?', 'recorded_at IS NOT NULL', 'value IS NOT NULL'];
        const args = [scope.deviceId, scope.dataType];
        if (scope.start !== undefined) {
            conditions.push('recorded_at >= FROM_UNIXTIME(? / 1000)', 'recorded_at < FROM_UNIXTIME(? / 1000)');
            args.push(scope.start, scope.end);
        }
        if (cursor) {
            const compare = direction === 'ASC' ? '>' : '<';
            conditions.push(`(recorded_at ${compare} FROM_UNIXTIME(? / 1000)
                OR (recorded_at = FROM_UNIXTIME(? / 1000) AND id ${compare} ?))`);
            args.push(cursor.time, cursor.time, cursor.id);
        }
        if (ceiling !== undefined) {
            conditions.push('id <= ?');
            args.push(ceiling);
        }
        return {
            where: conditions.join(' AND '),
            order: `ORDER BY recorded_at ${direction}, id ${direction} LIMIT ?`,
            args: [...args, limit]
        };
    }

    function rows(scope, limit, direction, cursor, ceiling) {
        const { where, order, args } = select(scope, limit, direction, cursor, ceiling);
        return db.query(`SELECT ${COLUMNS} FROM readings WHERE ${where} ${order}`, args);
    }

    async function chart(scope) {
        const data = await rows(scope, MAX_ROWS + 1, 'ASC');
        return { items: data.slice(0, MAX_ROWS).map(toReading), truncated: data.length > MAX_ROWS };
    }

    async function history(scope, cursor) {
        const data = await rows(scope, PAGE + 1, 'DESC', cursor);
        const last = data[PAGE - 1];
        return {
            items: data.slice(0, PAGE).map(toReading),
            nextCursor: data.length > PAGE ? `${last.time}.${last.id}` : null
        };
    }

    async function prepareExport(scope) {
        const [snapshot] = await db.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM readings');
        const ceiling = Number(snapshot.maxId);
        const { where, args } = select(scope, MAX_ROWS + 1, 'ASC', null, ceiling);
        const [result] = await db.query(
            `SELECT COUNT(*) AS count FROM (SELECT id FROM readings WHERE ${where} LIMIT ?) AS bounded`, args
        );
        return { ceiling, count: Number(result.count) };
    }

    async function* exportJson(scope, ceiling, summary, signal) {
        let cursor;
        yield '[\n';
        while (!signal.aborted) {
            const data = await rows(scope, BATCH, 'ASC', cursor, ceiling);
            if (signal.aborted || !data.length) break;
            if (summary.count + data.length > MAX_ROWS) throw new Error('export row limit exceeded');
            const prefix = summary.count ? ',\n' : '';
            summary.count += data.length;
            yield prefix + data.map(row => JSON.stringify(toReading(row))).join(',\n');
            if (data.length < BATCH) break;
            cursor = data[data.length - 1];
        }
        yield '\n]\n';
    }

    return { devices, exists, latest, chart, history, prepareExport, exportJson };
}

module.exports = { createWebReadings, DAY, MAX_ROWS };
