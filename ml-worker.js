require("dotenv").config();
const { Pool } = require("pg");

const POLL_MS = Number(process.env.POLL_MS);
const WINDOW_SIZE = Number(process.env.WINDOW_SIZE);
const MIN_TRIP_ROWS = Number(process.env.MIN_TRIP_ROWS);
const MAX_TRIP_ROWS = Number(process.env.MAX_TRIP_ROWS);
const MIN_TRIPS_TO_TRAIN = Number(process.env.MIN_TRIPS_TO_TRAIN);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
});

function segmentTrips(rows) {
    const trips = [];
    let i = 0;

    while (i < rows.length) {
        while (i < rows.length && rows[i].moving !== true) i++;
        if (i >= rows.length) break;

        const startIdx = i;
        while (i < rows.length && rows[i].moving === true) i++;
        const endIdx = i - 1;

        const startId = rows[startIdx].id;
        const endId = rows[endIdx].id;
        const durationRows = endId - startId + 1;

        let startFloor = null;
        for (let k = startIdx; k <= endIdx; k++) {
            const f = rows[k].floor;
            if (f !== null && f !== undefined) { startFloor = f; break; }
        }

        let endFloor = null;
        for (let k = endIdx; k >= startIdx; k--) {
            const f = rows[k].floor;
            if (f !== null && f !== undefined) { endFloor = f; break; }
        }

        trips.push({ startId, endId, durationRows, startFloor, endFloor });
    }

    return trips;
}

function smoothMovingMajority(rows, windowSize = 3) {
    if (windowSize < 1 || windowSize % 2 === 0) {
        throw new Error("windowSize must be an odd integer >= 1");
    }
    const half = Math.floor(windowSize / 2);

    const output = rows.map(r => ({ ...r }));

    for (let i = 0; i < rows.length; i++) {
        let trueCount = 0;
        let count = 0;

        for (let j = i - half; j <= i + half; j++) {
            if (j < 0 || j >= rows.length) continue;
            count++;
            if (rows[j].moving === true) trueCount++;
        }

        output[i].moving = trueCount > (count / 2);
    }

    return output;
}

function keepValidTrips(trips) {
    return trips.filter(
        (t) =>
            t.startFloor !== null &&
            t.endFloor !== null &&
            t.startFloor !== t.endFloor &&
            t.durationRows >= MIN_TRIP_ROWS &&
            t.durationRows <= MAX_TRIP_ROWS
    );
};

async function extractTripsFromDatabase({ windowSize = WINDOW_SIZE } = {}) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const cursorRow = await client.query(
            "SELECT value FROM ml_state WHERE key='last_processed_id' FOR UPDATE"
        );
        const lastProcessedRow = Number(cursorRow.rows[0].value);

        const telemetryRes = await client.query(
            `SELECT id, moving, floor
            FROM telemetry
            WHERE id > $1
            ORDER BY id ASC`,
            [lastProcessedRow]
        );

        const rows = telemetryRes.rows;

        if (rows.length === 0) {
            await client.query("COMMIT");
            return { tripsInserted: 0, lastProcessedRow };
        };

        const smoothedRows = smoothMovingMajority(rows, windowSize);
        const trips = keepValidTrips(segmentTrips(smoothedRows));

        let inserted = 0;

        for (const t of trips) {
            const r = await client.query(
                `INSERT INTO trips (start_telemetry_id, end_telemetry_id, start_floor, end_floor, duration)
                VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (start_telemetry_id, end_telemetry_id) DO NOTHING`,
                [t.startId, t.endId, t.startFloor, t.endFloor, t.durationRows]
            );
            inserted += r.rowCount;
        };

        const newLastRow = rows[rows.length - 1].id;
        await client.query(
            "UPDATE ml_state SET value=$1 WHERE key='last_processed_id'",
            [newLastRow]
        );

        await client.query("COMMIT");
        return { tripsInserted: inserted, lastProcessedRow };
    } catch (error) {
        await client.query("ROLLBACK");
        console.log(error);
        throw error;
    } finally {
        client.release();
    }
};

async function linearModel() {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        const mlStateRes = await client.query(
            "SELECT value FROM ml_state WHERE key='last_trained_trip_id'"
        );
        const lastTrainedTripId = Number(mlStateRes.rows[0].value);

        const maxTripsRes = await client.query(
            "SELECT COALESCE(MAX(id), 0) AS max_id FROM trips"
        );
        const maxTripId = Number(maxTripsRes.rows[0].max_id);

        if (maxTripId <= lastTrainedTripId) {
            await client.query("COMMIT");
            return { trained: false, reason: "no_new_trips", lastTrainedTripId, maxTripId };
        };

        // Training data: x = absolute floor difference, y = duration of trip
        const dataRes = await client.query(
            `SELECT ABS(end_floor - start_floor) AS x,
            duration::double precision AS y
            FROM trips
            WHERE start_floor <> end_floor
            AND duration BETWEEN $1 AND $2`,
            [MIN_TRIP_ROWS, MAX_TRIP_ROWS]
        );

        const data = dataRes.rows;
        const n = data.length;

        if (n < MIN_TRIPS_TO_TRAIN) {
            await client.query("COMMIT");
            return { trained: false, reason: "not_enough_trips", n, minTrips: MIN_TRIPS_TO_TRAIN };
        };

        // Calculate means for x and y
        let sumX = 0;
        let sumY = 0;
        for (const r of data) {
            sumX += Number(r.x);
            sumY += Number(r.y);
        }
        const meanX = sumX / n;
        const meanY = sumY / n;

        // Use least squares to find beta1 and beta0
        let sxx = 0;
        let sxy = 0;
        for (const r of data) {
            const dx = Number(r.x) - meanX;
            const dy = Number(r.y) - meanY;
            sxx += dx * dx;
            sxy += dx * dy;
        }

        if (sxx === 0) {
            await client.query("COMMIT");
            return { trained: false, reason: "sxx_zero_need_varied_floor_diffs" };
        }

        const beta1 = sxy / sxx;
        const beta0 = meanY - beta1 * meanX;

        // Find sigma and R^2
        let sse = 0;
        let sst = 0;
        for (const r of data) {
            const x = Number(r.x);
            const y = Number(r.y);
            const yhat = beta0 + beta1 * x;
            const err = y - yhat;
            sse += err * err;

            const dy = y - meanY;
            sst += dy * dy;
        }
        const sigma = Math.sqrt(sse / Math.max(1, n - 2));
        const r2 = sst > 0 ? 1 - sse / sst : null;


        await client.query(
            `INSERT INTO linear_travel_model (beta0, beta1, sigma, r2, n)
            VALUES ($1, $2, $3, $4, $5)`,
            [beta0, beta1, sigma, r2, n]
        );

        await client.query(
            "UPDATE ml_state SET value=$1 WHERE key='last_trained_trip_id'",
            [maxTripId]
        );

        await client.query("COMMIT");
        return { trained: true, beta0, beta1, sigma, r2, n, trainedUpToTripId: maxTripId };
    } catch (error) {
        await client.query("ROLLBACK");
        console.log(error);
        throw error;
    } finally {
        client.release();
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
    console.table({
        POLL_MS,
        WINDOW_SIZE,
        MIN_TRIP_ROWS,
        MAX_TRIP_ROWS,
        MIN_TRIPS_TO_TRAIN
    });

    await pool.query("SELECT 1");
    console.log("Connection to database successful.");

    while (true) {
        const ts = new Date().toISOString();
        try {
            const extracted = await extractTripsFromDatabase({ windowSize: WINDOW_SIZE });
            console.log(`[${ts}] extractTripsFromDb:`, extracted);

            const trained = await linearModel();
            console.log(`[${ts}] trainLinearModel:`, trained);
        } catch (error) {
            console.log(`[${ts}] ML Worker loop error:`, error);
        }

        await sleep(POLL_MS);
    }
};

process.on("SIGINT", async () => {
    console.log("Shutting down...");
    try {
        await pool.end();
    } finally {
        process.exit(0);
    }
});

main().catch((e) => {
    console.error("Fatal error:", e);
    process.exit(1);
});

