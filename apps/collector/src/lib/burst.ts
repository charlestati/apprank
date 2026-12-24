const BURST_MS = 14 * 24 * 3_600_000;

/**
 * Daily cadence for a fortnight on every pair an app is tracked against, after
 * its listing changed: the days when a rank move means something.
 *
 * Both writers of `app_metadata_version` queue it. The crawl reaches a release
 * first, since the runner crawls before it looks anything up, so a burst tied to
 * the lookup alone found the new version already stored and never fired.
 */
export function burstStmt(
	db: D1Database,
	appId: number,
	now: number
): D1PreparedStatement {
	return db
		.prepare(
			`UPDATE crawl_pair SET burst_until = ?, interval_hours = 24
       WHERE ref_count > 0 AND keyword_id IN (SELECT keyword_id FROM tracked_keyword WHERE app_id = ?)`
		)
		.bind(now + BURST_MS, appId);
}
