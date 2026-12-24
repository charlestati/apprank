// Tier 1 keyword-rank crawl: one (keyword, storefront, locale) pair per tick.
//
// Persistence per observation (all idempotent, because alarms are
// at-least-once):
//   R2 staging/rankings/{date}/{pairId}.json      normalised observation
//   R2 verbatim/{date}/{fetchId}-{throttled,error}.json   failure bodies
//   R2 verbatim/{date}/{fetchId}.json.gz          1-in-10 success sample
// D1 ranking (UNIQUE pair_id+date), rank_entry (top-10 + tracked apps), app +
// app_metadata_version (top-10 + tracked only; full 200-depth app metadata is
// recoverable from the archive in batch, not worth 200 rows of writes per
// fetch) crawl_pair.next_due_at advanced to tomorrow's window

import { searchUrl, fetchClassified } from "@apprank/core/apple/itunes";
import {
	validateSearchResponse,
	extractRanking,
	normalizeApp,
} from "@apprank/core/normalize/itunes";

import type { Env } from "../env";
import { COLLECTOR_VERSION } from "../env";
import { GZIP_METADATA, gzip, putArchived, tryPut } from "../lib/archive";
import { burstStmt } from "../lib/burst";
import { recordFetchError } from "../lib/state";

/** How long a pair that met a throttle, or a passing fault, stands aside. */
export const CRAWL_RETRY_MS = 30 * 60_000;

export interface DuePair {
	id: number;
	keyword_text: string;
	storefront_code: string;
	locale_code: string;
	weight: number;
	interval_hours: number;
}

export async function pickDuePair(
	db: D1Database,
	now = Date.now()
): Promise<DuePair | null> {
	// Priority v1: overdue-age × market weight × burst multiplier. The full
	// volatility/threshold formula arrives with the daily recompute job.
	const row = await db
		.prepare(
			`SELECT cp.id, k.text AS keyword_text, cp.storefront_code, cp.locale_code, s.weight, cp.interval_hours
       FROM crawl_pair cp
       JOIN keyword k ON k.id = cp.keyword_id
       JOIN storefront s ON s.code = cp.storefront_code
       WHERE cp.ref_count > 0 AND cp.tier = 1 AND cp.next_due_at <= ?1
         -- The ranking table is unique on (pair_id, observed_date), so a
         -- second crawl of the same UTC day overwrites the row it already
         -- wrote: no new history, ~30 row-writes spent. Anything that moves
         -- next_due_at backwards -- a reseed, a manual re-run -- would
         -- otherwise re-crawl the whole set. Coverage is unaffected: the pair
         -- is still due, it just becomes collectable once the day turns.
         AND NOT EXISTS (
           SELECT 1 FROM ranking r
           WHERE r.pair_id = cp.id AND r.observed_date = ?2
         )
       ORDER BY (?1 - cp.next_due_at) * s.weight *
                (CASE WHEN cp.burst_until IS NOT NULL AND cp.burst_until > ?1 THEN 3 ELSE 1 END) DESC
       LIMIT 1`
		)
		.bind(now, new Date(now).toISOString().slice(0, 10))
		.first<DuePair>();
	return row ?? null;
}

function todayUtc(): string {
	return new Date().toISOString().slice(0, 10);
}

/** Next due: tomorrow at the window start (03:00 UTC), respecting interval_hours. */
function nextDue(intervalHours: number, windowStartHour: number): number {
	const next = new Date();
	next.setUTCHours(windowStartHour, 0, 0, 0);
	if (next.getTime() <= Date.now()) {
		next.setUTCDate(next.getUTCDate() + 1);
	}
	// interval_hours > 24 (weekly cadence etc.) pushes further out in whole days.
	const extraDays = Math.max(0, Math.round(intervalHours / 24) - 1);
	return next.getTime() + extraDays * 24 * 3_600_000;
}

/**
 * Write to R2 and prove it landed.
 *
 * The rank crawl runs through `wrangler dev` with remote bindings, and a `put`
 * that resolves there is not proof of durability: on 2026-09-02 pair 309's
 * observation was recorded in D1 with no object behind it, during a stretch
 * where the binding proxy was answering "Network connection lost" and
 * "Connection timed out". R2 is the rebuild source, so an unarchived
 * observation is the one loss no later run can repair, and Apple will not serve
 * that page again. See lib/archive for how the two writes differ.
 */
/**
 * `throttled` tells the caller to back off. `stored` says whether an
 * observation landed: a refused, unreadable or unarchivable answer returns
 * normally, because the loop must go on, and a caller that counted that as a
 * crawl reported a day with no ranks as a success.
 */
export async function crawlPair(
	env: Env,
	pair: DuePair,
	windowStartHour: number
): Promise<{ stored: boolean; throttled: boolean }> {
	const url = searchUrl(
		pair.keyword_text,
		pair.storefront_code,
		pair.locale_code
	);
	const date = todayUtc();
	const outcome = await fetchClassified(url);
	const fetchId = `${date}-p${pair.id}-${Date.now()}`;

	if (outcome.kind === "throttled") {
		const key = `verbatim/${date}/${fetchId}-throttled.json`;
		const archived = await tryPut(env, key, outcome.bodyText);
		await recordFetchError(env.DB, {
			endpoint: "itunes:search",
			errorClass: "throttled",
			httpStatus: outcome.status,
			params: `${pair.keyword_text}|${pair.storefront_code}|${pair.locale_code}`,
			r2Key: archived ? key : undefined,
			responseMs: outcome.responseMs,
		});
		// Behind the other due pairs once the pause ends. Left first in line, a
		// search Apple refuses every time would be the only one ever tried.
		await env.DB.prepare("UPDATE crawl_pair SET next_due_at = ? WHERE id = ?")
			.bind(Date.now() + CRAWL_RETRY_MS, pair.id)
			.run();
		return { stored: false, throttled: true };
	}

	if (outcome.kind === "error" || !validateSearchResponse(outcome.json)) {
		const key = `verbatim/${date}/${fetchId}-error.json`;
		const archived = await tryPut(
			env,
			key,
			outcome.bodyText.slice(0, 4_000_000)
		);
		await recordFetchError(env.DB, {
			endpoint: "itunes:search",
			errorClass:
				outcome.kind === "error" ? outcome.errorClass : "invalid_body",
			httpStatus: outcome.status,
			params: `${pair.keyword_text}|${pair.storefront_code}|${pair.locale_code}`,
			r2Key: archived ? key : undefined,
			responseMs: outcome.responseMs,
		});
		// Not throttling: reschedule the pair for tomorrow rather than wedging
		// today.
		await env.DB.prepare("UPDATE crawl_pair SET next_due_at = ? WHERE id = ?")
			.bind(nextDue(pair.interval_hours, windowStartHour), pair.id)
			.run();
		return { stored: false, throttled: false };
	}

	const { json } = outcome;
	const { resultIds, resultCount } = extractRanking(json);

	// Verbatim sample: 1-in-10 successes, for parser-bug recovery (R2 lifecycle
	// expires these at 21 days). Best-effort on purpose, and the column records
	// only a sample that actually landed. Gzipped, because a 200-result page is
	// ~1.5 MB and the samples were 88% of the bucket; failure bodies above stay
	// plain, being a few hundred bytes and read by hand.
	const sampled =
		Math.random() < 0.1 ? `verbatim/${date}/${fetchId}.json.gz` : null;
	const r2Key =
		sampled &&
		(await tryPut(env, sampled, await gzip(outcome.bodyText), GZIP_METADATA))
			? sampled
			: null;

	// Tracked apps in this response (beyond the top 10).
	const trackedRows = await env.DB.prepare(
		"SELECT DISTINCT app_id FROM tracked_app"
	).all<{ app_id: number }>();
	const trackedIds = new Set(trackedRows.results.map((r) => r.app_id));
	const interesting = json.results.filter(
		(r, i) => i < 10 || trackedIds.has(r.trackId)
	);

	const now = Date.now();
	const stmts: D1PreparedStatement[] = [];

	// app_metadata_version dedupes on content_hash, but INSERT OR IGNORE is not
	// free on a table with an AUTOINCREMENT key: SQLite touches sqlite_sequence
	// even when the row is ignored, so D1 charges a write per app per pair per
	// day for metadata that almost never changes. One read of the hashes we
	// already hold replaces eleven of those writes, and reads are the resource
	// this product has to spare.
	const ids = interesting.map((r) => r.trackId);
	const known = new Set<string>();
	if (ids.length > 0) {
		const rows = await env.DB.prepare(
			`SELECT app_id, content_hash FROM app_metadata_version
       WHERE app_id IN (${ids.map(() => "?").join(",")})`
		)
			.bind(...ids)
			.all<{ app_id: number; content_hash: string }>();
		for (const r of rows.results) {
			known.add(`${r.app_id}:${r.content_hash}`);
		}
	}

	for (const result of interesting) {
		const napp = await normalizeApp(result);
		stmts.push(
			env.DB.prepare(
				`INSERT INTO app (id, bundle_id, current_name, developer_id, developer_name, primary_genre_id, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET bundle_id = excluded.bundle_id, current_name = excluded.current_name,
           developer_id = excluded.developer_id, developer_name = excluded.developer_name,
           primary_genre_id = excluded.primary_genre_id, last_seen_at = excluded.last_seen_at
         -- Without this, every top-10 app on every pair was a guaranteed
         -- row-write each day, because last_seen_at always differs. It is
         -- written and never read, so it alone must not cost anything.
         WHERE bundle_id IS NOT excluded.bundle_id
            OR current_name IS NOT excluded.current_name
            OR developer_id IS NOT excluded.developer_id
            OR developer_name IS NOT excluded.developer_name
            OR primary_genre_id IS NOT excluded.primary_genre_id`
			).bind(
				napp.id,
				napp.bundleId,
				napp.name,
				napp.developerId,
				napp.developerName,
				napp.primaryGenreId,
				now,
				now
			)
		);
		const m = napp.metadata;
		if (known.has(`${napp.id}:${m.contentHash}`)) {
			continue;
		}
		stmts.push(
			env.DB.prepare(
				`INSERT OR IGNORE INTO app_metadata_version
           (app_id, captured_at, source, title, subtitle, description_hash, version, price, currency, has_iap,
            genre_ids, rating_count, rating_avg, screenshot_urls_hash, icon_url, release_notes_hash, content_hash)
         VALUES (?, ?, 'itunes-search', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
			).bind(
				napp.id,
				now,
				m.title,
				m.subtitle,
				m.descriptionHash,
				m.version,
				m.price,
				m.currency,
				m.genreIds,
				m.ratingCount,
				m.ratingAvg,
				m.screenshotUrlsHash,
				m.iconUrl,
				m.releaseNotesHash,
				m.contentHash
			)
		);
		if (trackedIds.has(napp.id)) {
			stmts.push(burstStmt(env.DB, napp.id, now));
		}
	}

	// Archive before recording. R2 is the source of truth and D1 the view, so an
	// interruption between the two must leave a spare object, never an
	// observation whose body can no longer be fetched: Apple will not serve this
	// page again. A re-run overwrites the object harmlessly.
	// Staging is compacted into daily NDJSON overnight.
	try {
		await putArchived(
			env,
			`staging/rankings/${date}/${pair.id}.json`,
			JSON.stringify({
				collectorVersion: COLLECTOR_VERSION,
				date,
				fetchedAt: now,
				httpStatus: outcome.status,
				keyword: pair.keyword_text,
				locale: pair.locale_code,
				pairId: pair.id,
				responseMs: outcome.responseMs,
				resultCount,
				resultIds,
				storefront: pair.storefront_code,
			})
		);
	} catch (error) {
		// Record nothing. A `ranking` row whose archive is missing is worse than
		// no row: it reads as a collected day, and `rebuild-d1` cannot reproduce
		// it. Leave the gap visible and move the pair on, as the http_error branch
		// does, so one unwritable object cannot wedge the rest of the window.
		await recordFetchError(env.DB, {
			endpoint: "itunes:search",
			errorClass: "task_threw",
			httpStatus: outcome.status,
			message:
				error instanceof Error ? error.message.slice(0, 1200) : "unknown",
			params: `${pair.keyword_text}|${pair.storefront_code}|${pair.locale_code}`,
			responseMs: outcome.responseMs,
		});
		await env.DB.prepare("UPDATE crawl_pair SET next_due_at = ? WHERE id = ?")
			.bind(nextDue(pair.interval_hours, windowStartHour), pair.id)
			.run();
		return { stored: false, throttled: false };
	}

	stmts.push(
		env.DB.prepare(
			`INSERT INTO ranking (pair_id, observed_date, fetched_at, http_status, response_ms, result_count, result_ids, collector_version, r2_key, valid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(pair_id, observed_date) DO UPDATE SET fetched_at = excluded.fetched_at,
         http_status = excluded.http_status, response_ms = excluded.response_ms,
         result_count = excluded.result_count, result_ids = excluded.result_ids,
         collector_version = excluded.collector_version, r2_key = excluded.r2_key, valid = 1`
		).bind(
			pair.id,
			date,
			now,
			outcome.status,
			outcome.responseMs,
			resultCount,
			JSON.stringify(resultIds),
			COLLECTOR_VERSION,
			r2Key
		),
		env.DB.prepare(
			"UPDATE crawl_pair SET last_fetched_at = ?, next_due_at = ? WHERE id = ?"
		).bind(now, nextDue(pair.interval_hours, windowStartHour), pair.id)
	);

	// rank_entry goes into the same batch as ranking, never a second round-trip.
	// The remote D1 binding under wrangler dev has died between the two, and the
	// split left a ranking row with no index rows: the pair's next_due_at had
	// already advanced, so nothing revisited it, and the day's chart read as a
	// gap that verify.sh then flagged. A batch is one transaction, so either both
	// land or neither, and the pair simply stays due. The ranking id is not known
	// until that transaction runs, hence the subquery on the natural key.
	const wanted = json.results
		.map((r, i) => ({ appId: r.trackId, position: i + 1 }))
		.filter((e, i) => i < 10 || trackedIds.has(e.appId));
	const rankingId =
		"(SELECT id FROM ranking WHERE pair_id = ? AND observed_date = ?)";

	// Rewrite only when the indexed page actually moved. A board that holds its
	// order, the common case between two consecutive re-runs, would otherwise
	// cost a delete plus eleven inserts for an identical result. This read runs
	// before the batch, so a failure here writes nothing at all.
	const existing = await env.DB.prepare(
		`SELECT position, app_id FROM rank_entry WHERE ranking_id = ${rankingId} ORDER BY position`
	)
		.bind(pair.id, date)
		.all<{ position: number; app_id: number }>();
	const same =
		existing.results.length === wanted.length &&
		existing.results.every(
			(e, i) =>
				e.position === wanted[i]?.position && e.app_id === wanted[i]?.appId
		);
	if (!same) {
		stmts.push(
			env.DB.prepare(
				`DELETE FROM rank_entry WHERE ranking_id = ${rankingId}`
			).bind(pair.id, date)
		);
		for (const e of wanted) {
			stmts.push(
				env.DB.prepare(
					`INSERT OR IGNORE INTO rank_entry (ranking_id, position, app_id) VALUES (${rankingId}, ?, ?)`
				).bind(pair.id, date, e.position, e.appId)
			);
		}
	}
	await env.DB.batch(stmts);

	return { stored: true, throttled: false };
}
