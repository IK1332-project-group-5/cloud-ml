require("dotenv").config();
const { Pool } = require("pg");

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
}