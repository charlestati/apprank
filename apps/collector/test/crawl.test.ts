/* oxlint-disable vitest/require-top-level-describe -- file-wide hooks belong at the top of the file, not nested in one describe. */

import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { pickDuePair, crawlPair } from "../src/tasks/crawl";
import { fakeSearchResponse, stubFetch } from "./helpers";

const TRACKED_APP = 424_242;

async function seedPairs() {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('fr', 'France', 1.0, 1)"
		),
		env.DB.prepare(
			"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('lu', 'Luxembourg', 0.3, 1)"
		),
		env.DB.prepare(
			"INSERT OR IGNORE INTO locale (code, language) VALUES ('fr-FR', 'fr')"
		),
		env.DB.prepare(
			"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (1, 'example keyword', 'example keyword', 'fr')"
		),
		env.DB.prepare(
			"INSERT OR IGNORE INTO app (id, current_name, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 0, 0)"
		).bind(TRACKED_APP),
		env.DB.prepare(
			"INSERT OR IGNORE INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
		).bind(TRACKED_APP),
	]);
}

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM rank_entry"),
		env.DB.prepare("DELETE FROM ranking"),
		env.DB.prepare("DELETE FROM fetch_error"),
		env.DB.prepare("DELETE FROM crawl_pair"),
		env.DB.prepare("DELETE FROM app_metadata_version"),
		env.DB.prepare("DELETE FROM tracked_app"),
		env.DB.prepare("DELETE FROM app"),
		env.DB.prepare("DELETE FROM keyword"),
	]);
	await seedPairs();
});

// Spies come off here and not at the end of each test: restored inline, after
// the assertions, a failed assertion left the archive mocked for every test
// that followed, and one failure read as twenty.
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function insertPair(
	id: number,
	overrides: Partial<{
		storefront: string;
		refCount: number;
		tier: number;
		nextDue: number;
		interval: number;
		burstUntil: number | null;
	}> = {}
) {
	const {
		burstUntil = null,
		interval = 24,
		nextDue = 0,
		refCount = 1,
		storefront = "fr",
		tier = 1,
	} = overrides;
	await env.DB.prepare(
		"INSERT INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at, burst_until) VALUES (?, 1, ?, 'fr-FR', ?, ?, ?, ?, ?)"
	)
		.bind(id, storefront, tier, refCount, interval, nextDue, burstUntil)
		.run();
}

describe(pickDuePair, () => {
	it("returns null when nothing is due", async () => {
		await insertPair(1, { nextDue: Date.now() + 3_600_000 });
		await expect(pickDuePair(env.DB)).resolves.toBeNull();
	});

	it("ignores retired pairs so their history is kept but never re-crawled", async () => {
		await insertPair(1, { refCount: 0 });
		await expect(pickDuePair(env.DB)).resolves.toBeNull();
	});

	it("ignores Tier-2 pairs: the global sweep never competes for the Tier-1 budget", async () => {
		await insertPair(1, { tier: 2 });
		await expect(pickDuePair(env.DB)).resolves.toBeNull();
	});

	it("prefers the heavier market when two pairs are equally overdue", async () => {
		await insertPair(1, { nextDue: 0, storefront: "lu" });
		await insertPair(2, { nextDue: 0, storefront: "fr" });
		const pair = await pickDuePair(env.DB);
		expect(pair?.id).toBe(2);
		expect(pair?.keyword_text).toBe("example keyword");
	});

	it("lets a burst window jump the queue after a metadata change", async () => {
		const now = Date.now();
		await env.DB.prepare(
			"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (2, 'second keyword', 'second keyword', 'fr')"
		).run();
		await insertPair(1, {
			burstUntil: now + 86_400_000,
			nextDue: now - 3_600_000,
		});
		await env.DB.prepare(
			"INSERT INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (2, 2, 'fr', 'fr-FR', 1, 1, 24, ?)"
		)
			.bind(now - 3_600_000)
			.run();
		const due = await pickDuePair(env.DB, now);
		expect(due?.id).toBe(1);
	});
});

describe(crawlPair, () => {
	const pair = {
		id: 1,
		interval_hours: 24,
		keyword_text: "example keyword",
		locale_code: "fr-FR",
		storefront_code: "fr",
		weight: 1,
	};

	it("archives to R2 before it records anything in D1", async () => {
		// R2 is the source of truth and D1 the view, so the order is the
		// guarantee: interrupted between the two, a spare object is harmless
		// while a ranking row whose body was never archived cannot be repaired,
		// because Apple will not serve that result page again.
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(200)));

		const order: string[] = [];
		vi.spyOn(env.ARCHIVE, "put").mockImplementation(((key: string) => {
			if (String(key).startsWith("staging/rankings/")) {
				order.push("archive");
			}
			return Promise.resolve(null);
		}) as never);
		// The put is mocked away, so nothing is really there to read back.
		vi.spyOn(env.ARCHIVE, "head").mockResolvedValue({} as never);
		const batch = vi
			.spyOn(env.DB, "batch")
			.mockImplementation(async (stmts: unknown) => {
				order.push("d1");
				batch.mockRestore();
				const out = await env.DB.batch(stmts as never);
				return out as never;
			});

		await crawlPair(env, pair, 3);

		expect(order[0]).toBe("archive");
		expect(order).toContain("d1");
	});

	it("records no ranking when the archive does not persist", async () => {
		// A `put` that resolves is not proof the object landed: through the
		// remote-binding proxy the rank crawl runs behind, one resolved silently
		// without persisting and left a ranking row that `rebuild-d1` could never
		// reproduce. A visible gap is the correct outcome.
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(200)));

		vi.spyOn(env.ARCHIVE, "put").mockResolvedValue(null as never);
		vi.spyOn(env.ARCHIVE, "head").mockResolvedValue(null);

		await crawlPair(env, pair, 3);

		const ranking = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM ranking WHERE pair_id = 1"
		).first<{ n: number }>();
		expect(ranking?.n).toBe(0);

		const error = await env.DB.prepare(
			"SELECT error_class FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string }>();
		expect(error?.error_class).toBe("task_threw");
	});

	it("persists the full 200-deep ordered list plus indexed top-10 rows", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(200)));
		const { throttled } = await crawlPair(env, pair, 3);
		expect(throttled).toBeFalsy();

		const ranking = await env.DB.prepare(
			"SELECT result_count, result_ids, http_status, valid FROM ranking WHERE pair_id = 1"
		).first<{
			result_count: number;
			result_ids: string;
			http_status: number;
			valid: number;
		}>();
		expect(ranking?.result_count).toBe(200);
		expect(JSON.parse(ranking?.result_ids ?? "[]")).toHaveLength(200);
		expect(ranking?.valid).toBe(1);

		const entries = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM rank_entry"
		).first<{ n: number }>();
		expect(entries?.n).toBe(10);
	});

	it("also indexes a tracked app found deep in the results", async () => {
		await insertPair(1);
		const body = fakeSearchResponse(50);
		// Put the tracked app at position 47, the depth that tells us when a climb
		// started.
		body.results[46] = { ...body.results[46], trackId: TRACKED_APP } as never;
		stubFetch(() => Response.json(body));
		await crawlPair(env, pair, 3);
		const row = await env.DB.prepare(
			"SELECT position FROM rank_entry WHERE app_id = ?"
		)
			.bind(TRACKED_APP)
			.first<{ position: number }>();
		expect(row?.position).toBe(47);
	});

	it("writes ranking and rank_entry in one batch, so a D1 failure leaves no half-indexed day", async () => {
		// The remote binding has died between two round-trips in production and
		// left a ranking row with no rank_entry rows. Counting batch calls is the
		// only observable proof that the two tables share a transaction.
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(20)));
		let batches = 0;
		const db = new Proxy(env.DB, {
			get(target, prop, receiver) {
				if (prop === "batch") {
					return (stmts: D1PreparedStatement[]) => {
						batches += 1;
						return target.batch(stmts);
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await crawlPair({ ...env, DB: db }, pair, 3);
		expect(batches).toBe(1);
		const entries = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM rank_entry re JOIN ranking r ON r.id = re.ranking_id WHERE r.pair_id = 1"
		).first<{ n: number }>();
		expect(entries?.n).toBe(10);
	});

	it("is idempotent: a re-run replaces the day's observation, never duplicates it", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(5)));
		await crawlPair(env, pair, 3);
		await crawlPair(env, pair, 3);
		const rows = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM ranking WHERE pair_id = 1"
		).first<{ n: number }>();
		expect(rows?.n).toBe(1);
		const entries = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM rank_entry"
		).first<{ n: number }>();
		expect(entries?.n).toBe(5);
	});

	it("stages the normalised observation for the nightly archive merge", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(3)));
		await crawlPair(env, pair, 3);
		const date = new Date().toISOString().slice(0, 10);
		const staged = await env.ARCHIVE.get(`staging/rankings/${date}/1.json`);
		const body = JSON.parse((await staged?.text()) ?? "{}");
		expect(body.storefront).toBe("fr");
		expect(body.keyword).toBe("example keyword");
		expect(body.resultIds).toStrictEqual([100, 101, 102]);
		expect(body.collectorVersion).toBeTruthy();
	});

	it("advances next_due_at to the next collection window", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(1)));
		await crawlPair(env, pair, 3);
		const row = await env.DB.prepare(
			"SELECT next_due_at, last_fetched_at FROM crawl_pair WHERE id = 1"
		).first<{ next_due_at: number; last_fetched_at: number }>();
		expect(row?.next_due_at).toBeGreaterThan(Date.now());
		expect(row?.last_fetched_at).toBeGreaterThan(0);
		expect(new Date(row?.next_due_at ?? 0).getUTCHours()).toBe(3);
	});

	it("pushes a weekly pair a further day out", async () => {
		await insertPair(1, { interval: 168 });
		stubFetch(() => Response.json(fakeSearchResponse(1)));
		await crawlPair(env, { ...pair, interval_hours: 168 }, 3);
		const row = await env.DB.prepare(
			"SELECT next_due_at FROM crawl_pair WHERE id = 1"
		).first<{ next_due_at: number }>();
		// 7-day cadence ⇒ at least six extra days beyond tomorrow's window.
		expect((row?.next_due_at ?? 0) - Date.now()).toBeGreaterThan(
			5 * 24 * 3_600_000
		);
	});

	it("never writes an observation for a throttled fetch", async () => {
		await insertPair(1);
		stubFetch(() =>
			Response.json({ resultCount: 0, results: [] }, { status: 403 })
		);
		const { throttled } = await crawlPair(env, pair, 3);
		expect(throttled).toBeTruthy();
		const ranking = await env.DB.prepare(
			"SELECT id FROM ranking WHERE pair_id = 1"
		).first();
		expect(ranking).toBeNull();
		const err = await env.DB.prepare(
			"SELECT error_class, r2_key FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string; r2_key: string }>();
		expect(err?.error_class).toBe("throttled");
		// The throttle body is archived verbatim for later forensics.
		await expect(env.ARCHIVE.get(err?.r2_key ?? "")).resolves.not.toBeNull();
	});

	it("still reports the throttle when the verbatim body cannot be archived", async () => {
		// The throttle is the signal that parks the loop (invariant 4). Losing it
		// because the forensic copy of the body failed to store would leave the
		// crawler pushing at a bucket Apple has already closed.
		await insertPair(1);
		stubFetch(() =>
			Response.json({ resultCount: 0, results: [] }, { status: 403 })
		);
		vi.spyOn(env.ARCHIVE, "put").mockRejectedValue(
			new Error("Network connection lost.")
		);

		const { throttled } = await crawlPair(env, pair, 3);

		expect(throttled).toBeTruthy();
		const err = await env.DB.prepare(
			"SELECT error_class, r2_key FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string; r2_key: string | null }>();
		expect(err?.error_class).toBe("throttled");
		// No key, because there is no object: r2_key must never name one that is
		// not there.
		expect(err?.r2_key).toBeNull();
	});

	it("keeps the observation when the one-in-ten sample cannot be archived", async () => {
		// The sample exists for parser-bug recovery and R2 expires it at 21 days.
		// The ranking it accompanies is the thing that cannot be re-fetched, so a
		// failed sample must cost nothing.
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(12)));
		vi.spyOn(Math, "random").mockReturnValue(0);
		const realPut = env.ARCHIVE.put.bind(env.ARCHIVE);
		vi.spyOn(env.ARCHIVE, "put").mockImplementation(((
			key: string,
			body: string
		) =>
			String(key).startsWith("verbatim/")
				? Promise.reject(new Error("Network connection lost."))
				: realPut(key, body)) as never);

		const { throttled } = await crawlPair(env, pair, 3);

		expect(throttled).toBeFalsy();
		const ranking = await env.DB.prepare(
			"SELECT result_count, r2_key FROM ranking WHERE pair_id = 1"
		).first<{ result_count: number; r2_key: string | null }>();
		expect(ranking?.result_count).toBe(12);
		expect(ranking?.r2_key).toBeNull();
	});

	it("records a server error, reschedules the pair and writes no observation", async () => {
		await insertPair(1);
		stubFetch(() => new Response("boom", { status: 500 }));
		const { throttled } = await crawlPair(env, pair, 3);
		expect(throttled).toBeFalsy();
		await expect(
			env.DB.prepare("SELECT id FROM ranking WHERE pair_id = 1").first()
		).resolves.toBeNull();
		const err = await env.DB.prepare(
			"SELECT error_class FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string }>();
		expect(err?.error_class).toBe("http_error");
		const row = await env.DB.prepare(
			"SELECT next_due_at FROM crawl_pair WHERE id = 1"
		).first<{ next_due_at: number }>();
		expect(row?.next_due_at).toBeGreaterThan(Date.now());
	});

	it("rejects a 200 whose body is not a search response", async () => {
		await insertPair(1);
		stubFetch(() => Response.json({ unexpected: true }));
		await crawlPair(env, pair, 3);
		const err = await env.DB.prepare(
			"SELECT error_class FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string }>();
		expect(err?.error_class).toBe("invalid_body");
	});

	// The other half of the 403 rule. A genuine 200 with no results is Apple
	// saying nothing matches, which is an observation and has to be stored as
	// one: dropping it would leave a gap where there is an answer.
	it("stores a 200 with no results as an observation, with its provenance", async () => {
		await insertPair(1);
		stubFetch(() => Response.json({ resultCount: 0, results: [] }));
		const { throttled } = await crawlPair(env, pair, 3);
		expect(throttled).toBeFalsy();
		const ranking = await env.DB.prepare(
			"SELECT http_status, result_count, result_ids, valid, response_ms, collector_version FROM ranking WHERE pair_id = 1"
		).first<{
			http_status: number;
			result_count: number;
			result_ids: string;
			valid: number;
			response_ms: number | null;
			collector_version: string;
		}>();
		expect(ranking).toMatchObject({
			http_status: 200,
			result_count: 0,
			result_ids: "[]",
			valid: 1,
		});
		expect(ranking?.response_ms).toBeGreaterThanOrEqual(0);
		expect(ranking?.collector_version).toMatch(/\S/u);
		await expect(
			env.DB.prepare("SELECT COUNT(*) AS n FROM fetch_error").first()
		).resolves.toStrictEqual({ n: 0 });
	});

	// An HTML error page served with a 200 is not an HTTP error. Filed as one it
	// sat on the health page as http_error beside a status of 200.
	it("classes a 200 that is not JSON as an invalid body", async () => {
		await insertPair(1);
		stubFetch(() => new Response("<html>Service Unavailable</html>"));
		await crawlPair(env, pair, 3);
		const err = await env.DB.prepare(
			"SELECT error_class, http_status FROM fetch_error ORDER BY id DESC LIMIT 1"
		).first<{ error_class: string; http_status: number }>();
		expect(err).toStrictEqual({
			error_class: "invalid_body",
			http_status: 200,
		});
		await expect(
			env.DB.prepare("SELECT id FROM ranking WHERE pair_id = 1").first()
		).resolves.toBeNull();
	});

	it("samples successful responses verbatim about one time in ten", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(2)));
		vi.spyOn(Math, "random").mockReturnValue(0.01);
		await crawlPair(env, pair, 3);
		const row = await env.DB.prepare(
			"SELECT r2_key FROM ranking WHERE pair_id = 1"
		).first<{ r2_key: string | null }>();
		expect(row?.r2_key).toMatch(/\.json\.gz$/u);
		const object = await env.ARCHIVE.get(row?.r2_key ?? "");
		expect(object?.httpMetadata?.contentType).toBe("application/gzip");
		// Gzipped for size, but still the body Apple sent, byte for byte.
		const text = await new Response(
			object?.body.pipeThrough(new DecompressionStream("gzip"))
		).text();
		expect(JSON.parse(text)).toStrictEqual(fakeSearchResponse(2));
	});

	it("keeps no verbatim copy for the other nine in ten", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(2)));
		vi.spyOn(Math, "random").mockReturnValue(0.9);
		await crawlPair(env, pair, 3);
		const row = await env.DB.prepare(
			"SELECT r2_key FROM ranking WHERE pair_id = 1"
		).first<{ r2_key: string | null }>();
		expect(row?.r2_key).toBeNull();
	});
});

describe("write economy", () => {
	it("refuses to re-crawl a pair already observed today", async () => {
		// The ranking table is unique on (pair_id, observed_date), so a second
		// crawl of the same day overwrites its own row: no new history, a full
		// write set spent. Without this guard five manual re-runs cost ~25,000
		// writes against a 100,000/day budget.
		await insertPair(1);
		await env.DB.prepare(
			"INSERT INTO ranking (pair_id, observed_date, fetched_at, http_status, result_count, result_ids, collector_version, valid) VALUES (1, ?, 0, 200, 5, '[]', 'test', 1)"
		)
			.bind(new Date().toISOString().slice(0, 10))
			.run();
		await expect(pickDuePair(env.DB)).resolves.toBeNull();
	});

	it("still offers a pair whose only observation is from another day", async () => {
		await insertPair(1);
		await env.DB.prepare(
			"INSERT INTO ranking (pair_id, observed_date, fetched_at, http_status, result_count, result_ids, collector_version, valid) VALUES (1, '2020-01-01', 0, 200, 5, '[]', 'test', 1)"
		).run();
		await expect(pickDuePair(env.DB)).resolves.not.toBeNull();
	});
});

describe("metadata write economy", () => {
	const pair = {
		id: 1,
		interval_hours: 24,
		keyword_text: "example keyword",
		locale_code: "fr-FR",
		storefront_code: "fr",
		weight: 1,
	};

	it("writes no new metadata rows when the page is unchanged", async () => {
		// app_metadata_version dedupes on content_hash, but its key is
		// AUTOINCREMENT, so an ignored insert still costs a write, because SQLite
		// touches sqlite_sequence regardless. Crawling an unchanged board must not
		// spend a write per app to store nothing.
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(12)));
		await crawlPair(env, pair, 3);
		const first = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM app_metadata_version"
		).first<{ n: number }>();
		expect(first?.n).toBeGreaterThan(0);

		// A second crawl of the identical page, on a fresh day so the same-day
		// guard does not short-circuit it.
		// rank_entry references ranking and Miniflare enforces foreign keys.
		await env.DB.batch([
			env.DB.prepare("DELETE FROM rank_entry"),
			env.DB.prepare("DELETE FROM ranking"),
		]);
		stubFetch(() => Response.json(fakeSearchResponse(12)));
		await crawlPair(env, pair, 3);
		const second = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM app_metadata_version"
		).first<{ n: number }>();
		expect(second?.n).toBe(first?.n);
	});

	it("still records a version when the metadata actually changes", async () => {
		await insertPair(1);
		stubFetch(() => Response.json(fakeSearchResponse(12)));
		await crawlPair(env, pair, 3);
		const before = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM app_metadata_version"
		).first<{ n: number }>();

		// rank_entry references ranking and Miniflare enforces foreign keys.
		await env.DB.batch([
			env.DB.prepare("DELETE FROM rank_entry"),
			env.DB.prepare("DELETE FROM ranking"),
		]);
		const changed = fakeSearchResponse(12);
		changed.results[0] = { ...changed.results[0], version: "9.9.9" } as never;
		stubFetch(() => Response.json(changed));
		await crawlPair(env, pair, 3);
		const after = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM app_metadata_version"
		).first<{ n: number }>();
		expect(after?.n).toBe((before?.n ?? 0) + 1);
	});
});

describe("what a crawl leaves behind for the pairs around it", () => {
	const pair = {
		id: 1,
		interval_hours: 24,
		keyword_text: "example keyword",
		locale_code: "fr-FR",
		storefront_code: "fr",
		weight: 1,
	};

	it("lets another due pair go first after a throttle", async () => {
		// Left at the head of the queue, a search Apple refuses every time was
		// the only one ever tried, whatever the pause.
		await insertPair(1, { nextDue: 0 });
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (2, 'second keyword', 'second keyword', 'fr')"
			),
			env.DB.prepare(
				"INSERT INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (2, 2, 'fr', 'fr-FR', 1, 1, 24, ?)"
			).bind(Date.now() - 1000),
		]);
		stubFetch(() =>
			Response.json({ resultCount: 0, results: [] }, { status: 403 })
		);
		await expect(crawlPair(env, pair, 3)).resolves.toStrictEqual({
			stored: false,
			throttled: true,
		});
		await expect(pickDuePair(env.DB)).resolves.toMatchObject({ id: 2 });
	});

	it("says an unreadable answer stored nothing", async () => {
		await insertPair(1);
		stubFetch(() => new Response("<html>", { status: 502 }));
		await expect(crawlPair(env, pair, 3)).resolves.toStrictEqual({
			stored: false,
			throttled: false,
		});
	});

	it("bursts the cadence when it is the first to see a tracked app's new version", async () => {
		// The runner crawls before it looks anything up, so by the time the lookup
		// ran the version was already stored and its burst never fired.
		await insertPair(1, { interval: 168 });
		await env.DB.batch([
			env.DB.prepare("DELETE FROM app_metadata_version WHERE app_id = 100"),
			env.DB.prepare(
				"INSERT OR IGNORE INTO app (id, current_name, first_seen_at, last_seen_at) VALUES (100, 'Ours', 0, 0)"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', 100, 0)"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO tracked_keyword (user_id, app_id, keyword_id, created_at) VALUES ('admin', 100, 1, 0)"
			),
		]);
		stubFetch(() => Response.json(fakeSearchResponse(3, 100)));
		await expect(crawlPair(env, pair, 3)).resolves.toStrictEqual({
			stored: true,
			throttled: false,
		});
		const row = await env.DB.prepare(
			"SELECT burst_until, interval_hours FROM crawl_pair WHERE id = 1"
		).first<{ burst_until: number; interval_hours: number }>();
		expect(row?.interval_hours).toBe(24);
		expect(row?.burst_until).toBeGreaterThan(Date.now());
		await env.DB.batch([
			env.DB.prepare("DELETE FROM tracked_keyword WHERE app_id = 100"),
			env.DB.prepare("DELETE FROM tracked_app WHERE app_id = 100"),
		]);
	});
});
