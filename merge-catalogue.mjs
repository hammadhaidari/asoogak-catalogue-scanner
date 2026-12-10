import fs from 'node:fs';
import path from 'node:path';

// A title must be re-proven within 3 days or it leaves the catalogue (was 14 days, so dead titles lingered for two weeks
// whenever re-checks were inconclusive). Re-checks run every 24h, so 3 days absorbs a couple of failed runs.
const POSITIVE_RETAIN_MS = 3 * 24 * 3600000;
const NEGATIVE_RETAIN_MS = 72 * 3600000;
const DEEP_VERSION = 2;
// Hygiene floor: any positive verdict minted before 2026-12-10T06:01:40Z was verified with Android ONEROOM_UA
// (which falsely certified bcdn/bcdn4 titles that return 427/428 on Samsung TV). Evict them immediately.
export const MIN_CLEAN_POSITIVE_AT = 1796882500000;
const AVAILABILITY_API = (process.env.AVAILABILITY_API || '').trim();
const EXISTING_CATALOGUE_URL = (process.env.EXISTING_CATALOGUE_URL || '').trim();
const STATE_URL = (process.env.STATE_URL || '').trim();
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR || '.';
const OUTPUT_DIR = process.env.OUTPUT_DIR || 'dist';

async function fetchJsonSafe(url) {
    if (!url) return null;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) return null;
        return await res.json();
    } catch (e) {
        return null;
    }
}

async function fetchCloudflareCatalogue(baseUrl) {
    if (!baseUrl) return { records: {}, items: [] };
    const records = {};
    const items = [];
    let after = '';
    const seen = new Set();
    try {
        for (let pageCount = 0; pageCount < 60; pageCount++) {
            const url = baseUrl + '/catalogue' + (after ? '?after=' + encodeURIComponent(after) : '');
            const data = await fetchJsonSafe(url);
            if (!data || !data.records) break;
            Object.assign(records, data.records);
            if (Array.isArray(data.items)) items.push(...data.items);
            if (!data.paginated || !data.after || seen.has(data.after)) break;
            seen.add(data.after);
            after = data.after;
        }
    } catch (e) {}
    return { records, items };
}

function findShardFiles(dir) {
    const results = [];
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findShardFiles(full));
        } else if (/^shard-output-\d+\.json$/.test(entry.name)) {
            results.push(full);
        }
    }
    return results;
}

export function mergeCatalogueSources(sources, now = Date.now(), minCleanPositiveAt = 0) {
    const mergedRecords = {};
    const mergedItemsMap = new Map();
    const isDeep = value => Number(value && (value.v || value.verified_v)) >= DEEP_VERSION;
    const versionOf = value => Number(value && (value.v || value.verified_v)) || 0;
    const retained = rec => {
        const age = now - rec.at;
        if (age < 0) return false;
        if (rec.ok && minCleanPositiveAt > 0 && rec.at < minCleanPositiveAt) return false;
        return age < (rec.ok ? POSITIVE_RETAIN_MS : NEGATIVE_RETAIN_MS);
    };

    for (const src of sources) {
        if (!src) continue;
        for (const [key, rec] of Object.entries(src.records || {})) {
            if (!rec || typeof rec.ok !== 'boolean' || !Number.isFinite(rec.at)) continue;
            const recV = versionOf(rec);
            const next = { ok: rec.ok, at: rec.at, ...(recV >= DEEP_VERSION ? { v: recV } : {}) };
            const prev = mergedRecords[key];
            const prevV = versionOf(prev);
            // A retained newer-version deep verdict outranks older/shallow verdicts, so a fixed checker (e.g. v3)
            // immediately supersedes stale false negatives from an older checker (v2) and shallow manifest checks.
            const nextWins = !prev ||
                (isDeep(next) && !isDeep(prev) && retained(next)) ||
                (isDeep(next) && isDeep(prev) && recV > prevV && retained(next)) ||
                (recV === prevV && next.at >= prev.at) ||
                (recV < prevV && !retained(prev) && next.at >= prev.at);
            if (nextWins) mergedRecords[key] = next;
        }
        for (const item of (src.items || [])) {
            if (!item || !item.id || !['movie', 'tv'].includes(item.media_type)) continue;
            const key = item.media_type + ':' + item.id;
            const prev = mergedItemsMap.get(key);
            const nextV = versionOf(item);
            const prevV = versionOf(prev);
            const nextWins = !prev ||
                (isDeep(item) && !isDeep(prev)) ||
                (nextV > prevV) ||
                (nextV === prevV && (item.availability_at || 0) >= (prev.availability_at || 0));
            if (nextWins) mergedItemsMap.set(key, { ...item });
        }
    }

    // Prune expired records
    const activeRecords = {};
    let episodeVerdicts = 0;
    for (const [key, rec] of Object.entries(mergedRecords)) {
        if (!retained(rec)) continue;
        activeRecords[key] = rec;
        if (key.includes(':s') && rec.ok) episodeVerdicts++;
    }

    // Build active verified items list (evicting any item whose latest verdict is ok: false or expired)
    const activeItems = [];
    let movieCount = 0;
    let tvCount = 0;
    let deepCount = 0;
    for (const [key, item] of mergedItemsMap.entries()) {
        const verdict = activeRecords[key];
        if (!verdict || !verdict.ok) continue;
        // A deep-verified series lists only its proven seasons; one with none proven is not playable at all.
        if (item.media_type === 'tv' && isDeep(item) && (!Array.isArray(item.playable_seasons) || !item.playable_seasons.length)) continue;
        item.availability_at = verdict.at;
        activeItems.push(item);
        if (isDeep(item)) deepCount++;
        if (item.media_type === 'movie') movieCount++;
        else if (item.media_type === 'tv') tvCount++;
    }

    activeItems.sort((a, b) => (b.popularity || 0) - (a.popularity || 0) || a.id - b.id);

    return {
        updatedAt: now,
        paginated: false,
        totalPlayable: activeItems.length,
        movieCount,
        tvCount,
        deepVerified: deepCount,
        episodeVerdicts,
        records: activeRecords,
        items: activeItems
    };
}

/* added_at = when a title first became playable on AsooGak (drives the TV's "New on AsooGak" row). It survives every
   merge; titles already listed before this field existed get 1 ("long-standing") so they never flood the row, and only
   titles that genuinely join the catalogue (or return after being evicted) are stamped with their verification time. */
export function stampAddedAt(items, previousItems) {
    const previous = new Map();
    for (const item of (Array.isArray(previousItems) ? previousItems : [])) {
        if (item && item.id && item.media_type) previous.set(item.media_type + ':' + item.id, Number(item.added_at) || 1);
    }
    for (const item of items) {
        const key = item.media_type + ':' + item.id;
        item.added_at = previous.has(key) ? previous.get(key) : (Number(item.added_at) || item.availability_at || Date.now());
    }
    return items;
}

/* How old the proof behind what the TV lists really is. This, not the re-check backlog, is the number that decides how
   many dead titles anyone sees: hot = the most popular titles (what rails and search surface first). */
export function proofAgeStats(items, now = Date.now(), hotPopularity = Number(process.env.HOT_POPULARITY || 15)) {
    const HOUR = 3600000;
    const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
    const ages = [], hot = [];
    for (const item of items) {
        const age = Math.max(0, now - (Number(item.availability_at) || 0)) / HOUR;
        ages.push(age);
        if ((Number(item.popularity) || 0) >= hotPopularity) hot.push(age);
    }
    ages.sort((a, b) => a - b);
    hot.sort((a, b) => a - b);
    const round = value => Math.round(value * 10) / 10;
    return {
        p50h: round(pct(ages, 0.5)), p95h: round(pct(ages, 0.95)), maxh: round(ages.at(-1) || 0),
        over24h: ages.filter(age => age > 24).length, over48h: ages.filter(age => age > 48).length,
        hotTitles: hot.length, hotP50h: round(pct(hot, 0.5)), hotP95h: round(pct(hot, 0.95)), hotMaxh: round(hot.at(-1) || 0)
    };
}

export function detectCollapseAnomaly({ existingCount = 0, nextCount = 0, runStats = {} }) {
    if (existingCount < 500) return null;
    const evicted = Number(runStats.evicted) || 0;
    const failed = Number(runStats.failed) || 0;
    const reasons = runStats.reasons || {};
    const authFailures = (Number(reasons['file-403']) || 0) + (Number(reasons['manifest-403']) || 0) +
        (Number(reasons['segment-403']) || 0) + (Number(reasons['file-401']) || 0) +
        (Number(reasons['manifest-401']) || 0) + (Number(reasons['segment-401']) || 0);
    if (evicted > Math.max(150, existingCount * 0.12)) {
        return `Run would evict ${evicted} listed titles (>12% of ${existingCount}); discarding this run's negative verdicts to protect the catalogue.`;
    }
    if (nextCount < existingCount * 0.85) {
        return `Catalogue would shrink from ${existingCount} to ${nextCount} (>15% drop in one run); discarding this run's negative verdicts.`;
    }
    if (authFailures >= 100 && evicted >= 60 && failed > 0 && (authFailures / failed) >= 0.45 && nextCount < existingCount * 0.92) {
        return `CDN 401/403 spike (${authFailures} auth failures, ${evicted} evictions); discarding this run's negative verdicts to prevent catalogue collapse.`;
    }
    return null;
}

export function stripNegativeShardVerdicts(shardPayloads) {
    return (Array.isArray(shardPayloads) ? shardPayloads : []).map(payload => {
        if (!payload || typeof payload !== 'object') return payload;
        const positiveRecords = {};
        for (const [k, rec] of Object.entries(payload.records || {})) {
            if (rec && rec.ok === true) positiveRecords[k] = rec;
        }
        return { ...payload, records: positiveRecords };
    });
}

async function main() {
    const now = Date.now();
    const existingGitHub = await fetchJsonSafe(EXISTING_CATALOGUE_URL);
    const prevState = (await fetchJsonSafe(STATE_URL)) || { shardCursors: {} };
    const cloudflareData = await fetchCloudflareCatalogue(AVAILABILITY_API);

    const shardFiles = findShardFiles(ARTIFACTS_DIR);
    const shardPayloads = [];
    const shardCursors = { ...(prevState.shardCursors || {}) };
    const runStats = { shardsMerged: shardFiles.length, checked: 0, verified: 0, failed: 0, rechecked: 0, proactive: 0, evicted: 0, episodesVerified: 0, seasonsChecked: 0, seasonsDead: 0, rateLimited: 0, recheckBacklog: 0, recheckLeft: 0, overdueLeft: 0, movieTasks: 0, movieWorkMs: 0, tvTasks: 0, tvWorkMs: 0, reasons: {} };

    for (const file of shardFiles) {
        try {
            const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
            shardPayloads.push(payload);
            if (Number.isInteger(payload.shard) && Number.isFinite(payload.nextCursor)) {
                shardCursors[payload.shard] = payload.nextCursor;
            }
            if (payload.stats) {
                for (const name of ['checked', 'verified', 'failed', 'rechecked', 'proactive', 'evicted', 'episodesVerified', 'seasonsChecked', 'seasonsDead', 'rateLimited', 'recheckBacklog', 'recheckLeft', 'overdueLeft', 'movieTasks', 'movieWorkMs', 'tvTasks', 'tvWorkMs']) {
                    runStats[name] += Number(payload.stats[name]) || 0;
                }
                for (const [reason, count] of Object.entries(payload.stats.reasons || {})) runStats.reasons[reason] = (runStats.reasons[reason] || 0) + (Number(count) || 0);
            }
        } catch (e) {}
    }

    let plan = null;
    try { plan = JSON.parse(process.env.PLAN_JSON || 'null'); } catch (e) {}
    const existingCleanItems = Array.isArray(existingGitHub && existingGitHub.items)
        ? existingGitHub.items.filter(i => (Number(i && i.availability_at) || 0) >= MIN_CLEAN_POSITIVE_AT)
        : [];
    const existingCount = existingCleanItems.length;
    let merged = mergeCatalogueSources([cloudflareData, existingGitHub, ...shardPayloads], now, MIN_CLEAN_POSITIVE_AT);
    const anomaly = detectCollapseAnomaly({ existingCount, nextCount: merged.totalPlayable, runStats });
    if (anomaly) {
        console.error('ANOMALY: ' + anomaly);
        const safeMerged = mergeCatalogueSources([cloudflareData, existingGitHub, ...stripNegativeShardVerdicts(shardPayloads)], now, MIN_CLEAN_POSITIVE_AT);
        // If even retaining positive verdicts would still lose >15% due to age expiry during a prolonged outage,
        // keep the previous snapshot's clean items alive until the upstream CDN/auth recovers.
        if (existingGitHub && safeMerged.totalPlayable < existingCount * 0.85) {
            const refreshedExisting = {
                ...existingGitHub,
                records: Object.fromEntries(Object.entries(existingGitHub.records || {}).map(([k, r]) => [k, r && r.ok && r.at >= MIN_CLEAN_POSITIVE_AT ? { ...r, at: Math.max(r.at, now - (POSITIVE_RETAIN_MS - 12 * 3600000)) } : r]))
            };
            merged = mergeCatalogueSources([cloudflareData, refreshedExisting, ...stripNegativeShardVerdicts(shardPayloads)], now, MIN_CLEAN_POSITIVE_AT);
        } else {
            merged = safeMerged;
        }
    }
    stampAddedAt(merged.items, existingGitHub && existingGitHub.items);
    const proofAge = proofAgeStats(merged.items, now);

    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUTPUT_DIR, 'catalogue.json'), JSON.stringify(merged));
    fs.writeFileSync(path.join(OUTPUT_DIR, 'scanner-state.json'), JSON.stringify({
        updatedAt: now,
        shardCursors,
        totalPlayable: merged.totalPlayable,
        movieCount: merged.movieCount,
        tvCount: merged.tvCount,
        deepVerified: merged.deepVerified,
        episodeVerdicts: merged.episodeVerdicts,
        proofAge,
        anomaly,
        // Catch-up health: overdueLeft > 0 for several runs in a row means re-verification is falling behind.
        lastRun: runStats,
        // Rolling history + learned per-title costs feed plan.mjs (auto-scaling) and the watchdog issue.
        costs: plan && plan.costs ? plan.costs : (prevState.costs || null),
        plan: plan || null,
        history: [...(Array.isArray(prevState.history) ? prevState.history : []), {
            at: now, shards: runStats.shardsMerged, checked: runStats.checked, rechecked: runStats.rechecked, proactive: runStats.proactive,
            evicted: runStats.evicted, recheckLeft: runStats.recheckLeft, overdueLeft: runStats.overdueLeft,
            total: merged.totalPlayable, deep: merged.deepVerified,
            p50h: proofAge.p50h, p95h: proofAge.p95h, hotP95h: proofAge.hotP95h, over24h: proofAge.over24h
        }].slice(-48)
    }, null, 2));

    console.log(`Merged catalogue ready: ${merged.totalPlayable} playable titles (${merged.movieCount} movies, ${merged.tvCount} series, ${merged.deepVerified} deep-verified, ${merged.episodeVerdicts} verified episodes). Re-check backlog ${runStats.recheckBacklog}, left ${runStats.recheckLeft}. Proof age: median ${proofAge.p50h}h, p95 ${proofAge.p95h}h, popular p95 ${proofAge.hotP95h}h, ${proofAge.over24h} older than 24h.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().catch(err => {
        console.error(err);
        process.exit(1);
    });
}
