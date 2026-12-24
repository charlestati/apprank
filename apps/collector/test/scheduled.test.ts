/* oxlint-disable vitest/require-top-level-describe, vitest/max-expects -- the daily-cron test asserts the whole
   task fan-out in one place; splitting it would re-run the same cron. */

import {
	createExecutionContext,
	createScheduledController,
	env,
	runInDurableObject,
} from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import worker from "../src/index";
import { setState } from "../src/lib/state";
import { latestCompleteWeekStart } from "../src/tasks/ads";
import { recomputeCadence } from "../src/tasks/cadence";
import {
	chartMarker,
	compactMarker,
	lookupMarker,
	reviewMarker,
} from "../src/tasks/pulls";
import type { Task } from "../src/tasks/types";
import { generateP8Pem } from "./helpers";

const APP_ID = 424_242;

// The scheduler's queue lives in Durable Object storage; inspect it directly
// rather than widening the production RPC surface for tests.
function schedulerStub() {
	return env.SCHEDULER.get(env.SCHEDULER.idFromName("singleton"));
}

function drainQueue(): Promise<Task[]> {
	return runInDurableObject(schedulerStub(), async (_instance, state) => {
		const tasks = (await state.storage.get<Task[]>("queue")) ?? [];
		await state.storage.put("queue", []);
		await state.storage.delete("loopFetches");
		await state.storage.deleteAlarm();
		return tasks;
	});
}

function alarmAt(): Promise<number | null> {
	return runInDurableObject(schedulerStub(), (_instance, state) =>
		state.storage.getAlarm()
	);
}

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM collector_state"),
		env.DB.prepare("DELETE FROM fetch_error"),
		env.DB.prepare("DELETE FROM asc_report_instance"),
		env.DB.prepare("DELETE FROM crawl_pair"),
		env.DB.prepare("DELETE FROM app_language"),
		// Miniflare's D1 enforces foreign keys, so children go before parents:
		// tracked_keyword points at app and would block the delete below.
		env.DB.prepare("DELETE FROM tracked_keyword"),
		env.DB.prepare("DELETE FROM tracked_app"),
		env.DB.prepare("DELETE FROM app"),
		env.DB.prepare(
			"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('fr', 'France', 1.0, 1)"
		),
		// storefront rows outlive a test, so retire anything an earlier one turned
		// on. Otherwise chart and ads counts depend on file order.
		env.DB.prepare("UPDATE storefront SET active = 0 WHERE code <> 'fr'"),
		env.DB.prepare(
			"INSERT OR IGNORE INTO locale (code, language) VALUES ('fr-FR', 'fr')"
		),
		env.DB.prepare(
			"INSERT OR IGNORE INTO storefront_locale (storefront_code, locale_code, is_default) VALUES ('fr', 'fr-FR', 1)"
		),
	]);
	await drainQueue();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	// An alarm left armed would tick after this file, against the D1 and the
	// fetch stub of whichever file runs next.
	await drainQueue();
});

// A Monday: the day the weekly Ads work is first due. Tests that assert the
// absence of that work fix the clock here, because on a real Sunday the
// weekday gate alone would make them pass.
const MONDAY = new Date("2026-09-07T03:00:00Z");

function daysAgo(n: number): string {
	return new Date(Date.now() - n * 24 * 3_600_000).toISOString().slice(0, 10);
}

async function runCron(cron: string, overrides: Record<string, unknown> = {}) {
	const controller = createScheduledController({
		cron,
		scheduledTime: new Date(),
	});
	const ctx = createExecutionContext();
	await worker.scheduled(controller, { ...env, ...overrides } as never, ctx);
}

function seedPacing() {
	return env.DB.prepare(
		"INSERT INTO collector_state (key, value, updated_at) VALUES ('pacing', ?, 0)"
	)
		.bind(
			JSON.stringify({
				lastErrorAt: 0,
				lastRollDay: "",
				pauseUntil: 0,
				ratePerMin: 4,
				windowErrorCount: 0,
			})
		)
		.run();
}

async function storedPacing() {
	const row = await env.DB.prepare(
		"SELECT value FROM collector_state WHERE key = 'pacing'"
	).first<{ value: string }>();
	return JSON.parse(row?.value ?? "{}") as {
		ratePerMin: number;
		lastRollDay: string;
	};
}

async function seedSeed() {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (9101, 'seed term', 'seed term', 'fr')"
		),
		env.DB.prepare(
			"INSERT INTO crawl_pair (keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (9101, 'fr', 'fr-FR', 1, 1, 24, 0)"
		),
		env.DB.prepare(
			"INSERT INTO tracked_keyword (user_id, app_id, keyword_id, created_at) VALUES ('admin', 424242, 9101, 0)"
		),
		env.DB.prepare(
			"INSERT INTO tracked_keyword_storefront (tracked_keyword_id, storefront_code, locale_code, created_at) SELECT id, 'fr', 'fr-FR', 0 FROM tracked_keyword WHERE keyword_id = 9101"
		),
	]);
}

describe("scheduled handler", () => {
	it("does nothing for a cron expression it does not own", async () => {
		await runCron("0 0 1 1 *");
		await expect(drainQueue()).resolves.toStrictEqual([]);
	});

	it("queues the nightly compaction on the daily cron", async () => {
		await runCron("0 3 * * *");
		const tasks = await drainQueue();
		const compact = tasks.find((t) => t.type === "compact");
		expect(compact).toBeDefined();
		const yesterday = new Date(Date.now() - 24 * 3_600_000)
			.toISOString()
			.slice(0, 10);
		expect(compact).toMatchObject({ date: yesterday });
	});

	it("catches up a missed compaction while its staging still exists", async () => {
		// Only yesterday was ever queued, so a day whose cron or compaction failed
		// expired out of staging a week later, never reaching rankings/v1.
		const keys = [3, 4, 9].map((n) => `staging/rankings/${daysAgo(n)}/1.json`);
		for (const key of keys) {
			await env.ARCHIVE.put(key, JSON.stringify({ storefront: "fr" }));
		}
		await setState(env.DB, compactMarker(daysAgo(4)), daysAgo(4));
		try {
			await runCron("0 3 * * *");
			const queued = await drainQueue();
			const dates = queued.flatMap((t) =>
				t.type === "compact" ? [t.date] : []
			);
			// Day 4 is already done, and day 9's staging has partly expired: a
			// compaction there would overwrite a whole day with a fragment.
			expect(dates.toSorted()).toStrictEqual([daysAgo(3), daysAgo(1)]);
		} finally {
			await env.ARCHIVE.delete(keys);
		}
	});

	it("skips the Apple API jobs while their secrets are unset", async () => {
		await runCron("0 3 * * *");
		const tasks = await drainQueue();
		expect(tasks.some((t) => t.type === "asc_poll")).toBeFalsy();
		expect(tasks.some((t) => t.type === "ads_pull")).toBeFalsy();
	});

	it("queues the ASC poll once its credentials exist", async () => {
		const { pem } = await generateP8Pem();
		await runCron("0 3 * * *", {
			ASC_ISSUER_ID: "issuer",
			ASC_KEY_ID: "key",
			ASC_PRIVATE_KEY: pem,
		});
		const tasks = await drainQueue();
		expect(tasks.some((t) => t.type === "asc_poll")).toBeTruthy();
	});

	it("derives lookup, review and chart pulls from the tracked apps in D1", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		const lookup = tasks.find((t) => t.type === "lookup_pull");
		expect(lookup).toMatchObject({
			queue: [{ appId: APP_ID, localeCode: "fr-FR", storefront: "fr" }],
		});
		const review = tasks.find((t) => t.type === "review_pull");
		expect(review).toMatchObject({
			queue: [{ appId: APP_ID, storefront: "fr" }],
		});
		const charts = tasks.find((t) => t.type === "chart_pull");
		// Two genre slots (the tracked app's own genre + storefront-wide) × three
		// charts. The genre is not hardcoded: an app in any category gets its own.
		expect((charts as { queue: unknown[] }).queue).toHaveLength(6);
	});

	it("queues only what today still lacks, so a second run resumes the drain", async () => {
		// The queue lives in a Durable Object local to the `wrangler dev` process
		// on the Actions runner, so a run that hits its timeout mid-drain takes
		// every unit it had not reached with it (2026-09-19: killed six minutes
		// into the step loop). The pulls that did land are marked, and the day's
		// fan-out is what has to notice.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);
		const today = new Date().toISOString().slice(0, 10);
		await setState(
			env.DB,
			lookupMarker({ appId: APP_ID, localeCode: "fr-FR", storefront: "fr" }),
			today
		);
		await setState(
			env.DB,
			chartMarker({ chart: "free", genreId: null, storefront: "fr" }),
			today
		);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		// The one lookup the day had is held, so the task has nothing left to do
		// and is not queued at all: an empty queue is a tick spent learning that.
		expect(tasks.some((t) => t.type === "lookup_pull")).toBeFalsy();
		// Reviews were never pulled, so they are queued as usual.
		expect(tasks.find((t) => t.type === "review_pull")).toMatchObject({
			queue: [{ appId: APP_ID, storefront: "fr" }],
		});
		// Five of six charts remain: the marked one, and only it, is gone.
		const charts = tasks.find((t) => t.type === "chart_pull") as {
			queue: { chart: string; genreId: number | null }[];
		};
		expect(charts.queue).toHaveLength(5);
		expect(
			charts.queue.some((c) => c.chart === "free" && c.genreId === null)
		).toBeFalsy();
	});

	it("still queues the day when the marker read fails", async () => {
		// Everything between building the day's work and enqueueing it is a D1
		// call, and on 2026-09-11 one of them threw and took the whole fan-out
		// with it. Renaming collector_state breaks the marker read and the chart
		// genres behind it; what must survive is the queue.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);
		await env.DB.exec(
			"ALTER TABLE collector_state RENAME TO collector_state_x"
		);
		try {
			await runCron("0 3 * * *");
		} finally {
			await env.DB.exec(
				"ALTER TABLE collector_state_x RENAME TO collector_state"
			);
		}
		const tasks = await drainQueue();

		// Unknown markers mean "nothing pulled yet", so the pulls are queued whole:
		// a duplicate fetch rewrites a row keyed by day, where losing the day is
		// permanent.
		expect(tasks.find((t) => t.type === "lookup_pull")).toMatchObject({
			queue: [{ appId: APP_ID, localeCode: "fr-FR", storefront: "fr" }],
		});
		expect(tasks.some((t) => t.type === "review_pull")).toBeTruthy();
		// Yesterday's compaction was on the list before any of this ran, and is
		// what used to be lost with it.
		expect(tasks.some((t) => t.type === "compact")).toBeTruthy();
	});

	it("ignores a marker from another day", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);
		await setState(
			env.DB,
			reviewMarker({ appId: APP_ID, storefront: "fr" }),
			"2020-01-01"
		);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		expect(tasks.find((t) => t.type === "review_pull")).toMatchObject({
			queue: [{ appId: APP_ID, storefront: "fr" }],
		});
	});

	it("pulls a storefront tracked by crawl pair alone, in the pair's locale", async () => {
		// Spain indexes Spanish, Catalan and English, never French, so the content
		// language can never reach it. Tracking it is a deliberate act: somebody
		// switched on a crawl pair. Before this was a union, that bought keyword
		// ranks and nothing else, permanently.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('es', 'Spain', 0.6, 1)"
			),
			env.DB.prepare("UPDATE storefront SET active = 1 WHERE code = 'es'"),
			env.DB.prepare(
				"INSERT OR IGNORE INTO locale (code, language) VALUES ('es-ES', 'es')"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront_locale (storefront_code, locale_code, is_default) VALUES ('es', 'es-ES', 1)"
			),
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (1, 'kw', 'kw', 'fr')"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO tracked_keyword (user_id, app_id, keyword_id, created_at) VALUES ('admin', ?, 1, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT OR IGNORE INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (1, 1, 'es', 'es-ES', 1, 1, 24, 0)"
			),
		]);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		const lookup = tasks.find((t) => t.type === "lookup_pull") as {
			queue: { appId: number; localeCode: string; storefront: string }[];
		};
		// France still arrives via the language join, in its own locale.
		expect(lookup.queue).toContainEqual({
			appId: APP_ID,
			localeCode: "fr-FR",
			storefront: "fr",
		});
		expect(lookup.queue).toContainEqual({
			appId: APP_ID,
			localeCode: "es-ES",
			storefront: "es",
		});
		const review = tasks.find((t) => t.type === "review_pull") as {
			queue: unknown[];
		};
		expect(review.queue).toContainEqual({ appId: APP_ID, storefront: "es" });
		const charts = tasks.find((t) => t.type === "chart_pull") as {
			queue: { storefront: string }[];
		};
		expect(charts.queue.some((c) => c.storefront === "es")).toBeTruthy();
	});

	it("uses the storefront's own default locale for a multi-language app", async () => {
		// app_language is a set with no primary, so a French *and* English app
		// matches both fr-FR and en-GB in France. Picking by name alone would take
		// en-GB and file the English listing as France's, and Apple does honour the
		// lang parameter where the app is really localised, so the stored metadata
		// would be wrong rather than merely mislabelled.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO locale (code, language) VALUES ('en-GB', 'en')"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront_locale (storefront_code, locale_code, is_default) VALUES ('fr', 'en-GB', 0)"
			),
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Bilingual App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr'), (?, 'en')"
			).bind(APP_ID, APP_ID),
		]);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		const lookup = tasks.find((t) => t.type === "lookup_pull") as {
			queue: { appId: number; localeCode: string; storefront: string }[];
		};
		expect(lookup.queue).toStrictEqual([
			{ appId: APP_ID, localeCode: "fr-FR", storefront: "fr" },
		]);
	});

	it("retiring a pair drops its storefront back out of the pulls", async () => {
		// ref_count is how a pair is retired without losing its history, so a
		// retired pair must stop pulling metadata too, or coverage only ever grows.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('es', 'Spain', 0.6, 1)"
			),
			env.DB.prepare("UPDATE storefront SET active = 1 WHERE code = 'es'"),
			env.DB.prepare(
				"INSERT OR IGNORE INTO locale (code, language) VALUES ('es-ES', 'es')"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront_locale (storefront_code, locale_code, is_default) VALUES ('es', 'es-ES', 1)"
			),
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (1, 'kw', 'kw', 'fr')"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO tracked_keyword (user_id, app_id, keyword_id, created_at) VALUES ('admin', ?, 1, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT OR IGNORE INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (1, 1, 'es', 'es-ES', 1, 0, 24, 0)"
			),
		]);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();

		const lookup = tasks.find((t) => t.type === "lookup_pull") as {
			queue: { storefront: string }[];
		};
		expect(lookup.queue.some((u) => u.storefront === "es")).toBeFalsy();
		expect(lookup.queue.some((u) => u.storefront === "fr")).toBeTruthy();
	});

	it("charts storefront-wide only until an app's genre is known", async () => {
		// A fresh deploy has looked nothing up yet, and under
		// COLLECTION_MODE=credentialed that lookup runs from the Actions runner
		// rather than this Worker, so primary_genre_id stays null for a while.
		// Guessing a category would write popularity for terms nobody tracks, so
		// the genre-keyed work is skipped and the storefront-wide chart, which
		// needs no genre, still runs.
		vi.useFakeTimers();
		vi.setSystemTime(MONDAY);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);

		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const tasks = await drainQueue();

		expect(tasks.some((t) => t.type === "ads_pull")).toBeFalsy();
		const charts = tasks.find((t) => t.type === "chart_pull");
		// One genre slot (storefront-wide) × three charts.
		expect((charts as { queue: unknown[] }).queue).toHaveLength(3);
	});

	it("budgets exactly the app-level pulls it queues", async () => {
		// The planner used to count charts its own way (pair storefronts times a
		// constant two genres) and came out at half of what was queued here.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront (code, name, weight, active) VALUES ('be', 'Belgium', 0.5, 1)"
			),
			env.DB.prepare("UPDATE storefront SET active = 1 WHERE code = 'be'"),
			env.DB.prepare(
				"INSERT OR IGNORE INTO storefront_locale (storefront_code, locale_code, is_default) VALUES ('be', 'fr-FR', 0)"
			),
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Second App', 6014, 0, 0)"
			).bind(APP_ID + 1),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID + 1),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID + 1),
		]);

		await runCron("0 3 * * *");
		const tasks = await drainQueue();
		const units = (type: string) =>
			(tasks.find((t) => t.type === type) as { queue: unknown[] }).queue.length;
		// Two apps × two storefronts, and two storefronts × (two genres + the
		// storefront-wide slot) × three charts.
		expect(units("lookup_pull")).toBe(4);
		expect(units("review_pull")).toBe(4);
		expect(units("chart_pull")).toBe(18);

		const plan = await recomputeCadence(env);
		expect(plan.capacity.overheadPerDay).toBe(
			units("lookup_pull") + units("review_pull") + units("chart_pull")
		);
	});

	it("queues no app-level pulls when nothing is tracked", async () => {
		await runCron("0 3 * * *");
		const tasks = await drainQueue();
		expect(tasks.some((t) => t.type === "lookup_pull")).toBeFalsy();
		expect(tasks.some((t) => t.type === "chart_pull")).toBeFalsy();
	});

	it("raises the learned crawl rate after a clean day the loop fetched on", async () => {
		await seedPacing();
		await runInDurableObject(schedulerStub(), (_instance, state) =>
			state.storage.put("loopFetches", 12)
		);
		await runCron("0 3 * * *");
		const pacing = await storedPacing();
		expect(pacing.ratePerMin).toBeCloseTo(4.4, 5);
		// The evidence is spent with the day it belonged to.
		await expect(
			runInDurableObject(schedulerStub(), (_instance, state) =>
				state.storage.get<number>("loopFetches")
			)
		).resolves.toBe(0);
	});

	it("holds the rate on a day the loop fetched nothing, and still closes it", async () => {
		// A credentialed-only deployment and the manually driven runner both end
		// every day with an empty tally. That is silence, not a clean day: the
		// rate used to climb 10% on each of them.
		await seedPacing();
		await runCron("0 3 * * *");
		const pacing = await storedPacing();
		expect(pacing.ratePerMin).toBe(4);
		expect(pacing.lastRollDay).toBe(new Date().toISOString().slice(0, 10));
	});

	it("still queues the day's work when the cadence recompute fails", async () => {
		// 2026-09-11: a dropped D1 connection inside the cadence recompute threw
		// before the fan-out, so nothing was queued and the day went uncollected.
		// Cadence only decides how often a pair is checked and is recomputed from
		// scratch tomorrow; collection is the part that cannot be backfilled.
		const db = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (query: string) => {
						if (query.includes("SET volatility")) {
							throw new Error("D1_ERROR: Network connection lost.");
						}
						return target.prepare(query);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		await runCron("0 3 * * *", { DB: db });

		const tasks = await drainQueue();
		expect(tasks.some((t) => t.type === "compact")).toBeTruthy();
		const err = await env.DB.prepare(
			"SELECT endpoint, error_class FROM fetch_error WHERE endpoint = 'daily:cadence'"
		).first<{ endpoint: string; error_class: string }>();
		expect(err?.error_class).toBe("task_threw");
	});

	it("flags an ASC date Apple never published while running the daily jobs", async () => {
		// What the last poll saw Apple list: the 29th is missing from it.
		await env.DB.prepare(
			"INSERT INTO collector_state (key, value, updated_at) VALUES (?, ?, 0)"
		)
			.bind(
				`asc:listed:${APP_ID}:R`,
				JSON.stringify({
					appId: String(APP_ID),
					dates: ["2026-08-28", "2026-08-30"],
					reportType: "R",
				})
			)
			.run();
		await runCron("0 3 * * *");
		const err = await env.DB.prepare(
			"SELECT error_class FROM fetch_error WHERE error_class = 'skipped_processing_date'"
		).first();
		expect(err).not.toBeNull();
	});

	it("arms the work loop from the watchdog cron when a pair is due", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (1, 'kw', 'kw', 'fr')"
			),
			env.DB.prepare(
				"INSERT INTO crawl_pair (id, keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (1, 1, 'fr', 'fr-FR', 1, 1, 24, 0)"
			),
		]);
		await runCron("*/10 * * * *");
		await expect(alarmAt()).resolves.not.toBeNull();
	});

	it("leaves the alarm unset when there is no work", async () => {
		await runCron("*/10 * * * *");
		await expect(alarmAt()).resolves.toBeNull();
	});
});

describe("collection mode", () => {
	it("queues no public-endpoint work on a credentialed-only deployment", async () => {
		// Cloudflare's egress is rejected by Apple's public endpoints, so queueing
		// lookups, reviews and charts there produces nothing but throttles, and
		// each one feeds the daily tally that halves the learned rate.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);
		await runCron("0 3 * * *", { COLLECTION_MODE: "credentialed" });
		const queued = await drainQueue();
		const types = queued.map((t) => t.type);
		expect(types).not.toContain("lookup_pull");
		expect(types).not.toContain("review_pull");
		expect(types).not.toContain("chart_pull");
		// Compaction is local work and must still run.
		expect(types).toContain("compact");
	});

	it("still queues them when the deployment can reach Apple", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (?, 'Tracked App', 6013, 0, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', ?, 0)"
			).bind(APP_ID),
			env.DB.prepare(
				"INSERT INTO app_language (app_id, language) VALUES (?, 'fr')"
			).bind(APP_ID),
		]);
		await runCron("0 3 * * *", { COLLECTION_MODE: "all" });
		const queued = await drainQueue();
		const types = queued.map((t) => t.type);
		expect(types).toContain("lookup_pull");
		expect(types).toContain("chart_pull");
	});
});

describe("ads weekly pulls", () => {
	const TUESDAY = new Date("2026-09-08T03:00:00Z");
	const SUNDAY = new Date("2026-09-13T03:00:00Z");

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.setSystemTime(MONDAY);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO genre (id, name, parent_id) VALUES (6013, 'Health & Fitness', NULL)"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO app (id, current_name, primary_genre_id, first_seen_at, last_seen_at) VALUES (424242, 'Tracked App', 6013, 0, 0)"
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO tracked_app (user_id, app_id, created_at) VALUES ('admin', 424242, 0)"
			),
		]);
	});

	it("queues the pull when the week has not been collected", async () => {
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toBeDefined();
	});

	it("skips a storefront whose week is already held", async () => {
		// Apple publishes WEEKLY_SUN_SAT: a second pull of the same week fetches
		// identical data and re-walks 500 terms per unit for nothing.
		await setState(
			env.DB,
			"ads:pulled:fr:HEALTH_FITNESS",
			latestCompleteWeekStart()
		);
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toBeUndefined();
	});

	it("still pulls once the published week moves on", async () => {
		await setState(env.DB, "ads:pulled:fr:HEALTH_FITNESS", "1999-01-03");
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toBeDefined();
	});

	it("asks again on Tuesday for a unit Monday did not land", async () => {
		// Monday-only meant one attempt a week: a cron that never fired, or a
		// unit that failed, lost the week, because by the next Monday the
		// published week had moved on. The marker is what makes a repeat free.
		vi.setSystemTime(TUESDAY);
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toMatchObject({
			queue: [{ category: "HEALTH_FITNESS", storefront: "fr" }],
			weekStart: latestCompleteWeekStart(TUESDAY),
		});
	});

	it("waits out the Sunday the published week rolls over on", async () => {
		// Sunday is the day `latestCompleteWeekStart` moves to a new week; Monday
		// is the first day Apple has been seen to hold it.
		vi.setSystemTime(SUNDAY);
		await seedSeed();
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toBeUndefined();
		expect(queued.find((t) => t.type === "ads_discover")).toBeUndefined();
	});

	it("queues discovery from the storefronts each user tracks", async () => {
		// Discovery only ran when someone triggered it by hand, so the suggestions
		// inbox stayed empty unless somebody remembered to.
		await seedSeed();
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_discover")).toMatchObject({
			seed: "seed term",
			storefront: "fr",
			userId: "admin",
		});
	});

	it("queues discovery once a week, and on Tuesday when Monday never ran", async () => {
		// One Ads request per seed: without a marker, running daily would spend
		// seven passes a week on associations Apple barely moves.
		await seedSeed();
		vi.setSystemTime(TUESDAY);
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const first = await drainQueue();
		expect(first.find((t) => t.type === "ads_discover")).toBeDefined();

		vi.setSystemTime(new Date("2026-09-09T03:00:00Z"));
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const second = await drainQueue();
		expect(second.find((t) => t.type === "ads_discover")).toBeUndefined();
	});

	it("queues the by-name pass on any day, for the keywords the week lacks", async () => {
		// Tuesday, with the genre pull and discovery already held for the week:
		// a week missing a storefront-wide answer for a tracked keyword is still
		// asked for, and nothing else is.
		vi.setSystemTime(TUESDAY);
		await setState(
			env.DB,
			"ads:pulled:fr:HEALTH_FITNESS",
			latestCompleteWeekStart(TUESDAY)
		);
		await setState(
			env.DB,
			"ads:discover:queued",
			latestCompleteWeekStart(TUESDAY)
		);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT OR IGNORE INTO keyword (id, text, normalized, language) VALUES (9102, 'plain term', 'plain term', 'fr')"
			),
			env.DB.prepare(
				"INSERT INTO crawl_pair (keyword_id, storefront_code, locale_code, tier, ref_count, interval_hours, next_due_at) VALUES (9102, 'fr', 'fr-FR', 1, 1, 24, 0)"
			),
		]);
		await runCron("0 3 * * *", { ADS_CLIENT_ID: "x" });
		const queued = await drainQueue();
		expect(queued.find((t) => t.type === "ads_pull")).toBeUndefined();
		expect(queued.find((t) => t.type === "ads_discover")).toBeUndefined();
		expect(queued.find((t) => t.type === "ads_terms")).toMatchObject({
			storefront: "fr",
			terms: ["plain term"],
		});
	});
});
