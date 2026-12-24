import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "../api";
import type { PromoteKeyword, Suggestion, TrackedApp } from "../api";
import { InfoTip } from "../components/info-tip";
import { useFormat } from "../format";
import { fmt, useT } from "../i18n";

/**
 * A suggestion the collector wrote, or null when we cannot read it.
 *
 * A payload this page does not understand is shown as itself rather than
 * hidden: the row is a real decision waiting on someone, and swallowing it
 * would leave the operator with a queue that silently disagrees with its own
 * count.
 */
function promotion(s: Suggestion): PromoteKeyword | null {
	if (s.type !== "promote_keyword") {
		return null;
	}
	try {
		const p = JSON.parse(s.payload) as Partial<PromoteKeyword> | null;
		// Every field the card prints, not the term alone: a payload missing its
		// storefront threw in render, and with no error boundary that blanked
		// the whole dashboard.
		return typeof p?.term === "string" &&
			typeof p.seed === "string" &&
			typeof p.storefront === "string"
			? (p as PromoteKeyword)
			: null;
	} catch {
		return null;
	}
}

const NO_APPS: TrackedApp[] = [];

/** What the last answer did, said where a screen reader will hear it. */
interface Outcome {
	failed: boolean;
	text: string;
}

export function Suggestions({ apps = NO_APPS }: { apps?: TrackedApp[] }) {
	const f = useFormat();
	const t = useT();
	const [rows, setRows] = useState<Suggestion[] | "failed" | null>(null);
	// A set: two answers can be in flight at once, and a single id let the
	// first one to settle re-enable the other row's buttons mid-request.
	const [busy, setBusy] = useState<ReadonlySet<number>>(new Set());
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const release = (id: number) =>
		setBusy((current) => new Set([...current].filter((held) => held !== id)));

	useEffect(() => {
		(async () => {
			try {
				setRows(await api.suggestions());
			} catch {
				// Not an empty queue: "nothing pending" would hide decisions that
				// are still waiting.
				setRows("failed");
			}
		})();
	}, []);

	// The row leaves the list on success, because the server has already moved it
	// out of "pending" and a re-fetch would cost a round trip to learn that.
	// No `finally`: the React compiler cannot lower one, and the two paths want
	// different things anyway. A row that left the list has no button to re-enable.
	const answer = async (
		id: number,
		term: string,
		status: "accepted" | "dismissed"
	) => {
		const settle = (text: string) => {
			setRows((current) =>
				Array.isArray(current) ? current.filter((s) => s.id !== id) : current
			);
			setOutcome({ failed: false, text: fmt(text, { term }) });
			// The button that had focus goes with its row; without this the
			// keyboard starts again from the top of the document.
			heading.current?.focus();
			release(id);
		};
		setBusy((current) => new Set([...current, id]));
		try {
			await api.answerSuggestion(id, status);
			settle(
				status === "accepted" ? t.suggestionTracked : t.suggestionDismissed
			);
		} catch (error) {
			// 404 is "not pending any more": another tab answered it, and a row
			// kept here could never be cleared.
			if (error instanceof ApiError && error.status === 404) {
				settle(t.suggestionGone);
				return;
			}
			// Leave the row in place, and say so: an answer that did not reach the
			// server must not look like one that did.
			setOutcome({ failed: true, text: fmt(t.suggestionFailed, { term }) });
			release(id);
		}
	};

	if (rows === null) {
		return <p className="empty">{t.loading}</p>;
	}
	if (rows === "failed") {
		return <p className="empty">{t.loadFailed}</p>;
	}
	// Readable promotions go in one table; anything else keeps its own card
	// with the raw payload, which is a decision too and must not be hidden.
	const promotions = rows.flatMap((s) => {
		const p = promotion(s);
		return p ? [{ id: s.id, p }] : [];
	});
	// The inbox holds every app's suggestions, whichever one the top bar shows.
	const severalApps = apps.length > 1;
	const appName = (id: number) =>
		apps.find((a) => a.id === id)?.current_name ?? fmt(t.appFallback, { id });
	const others = rows.filter((s) => promotion(s) === null);
	return (
		<>
			<header className="page-header">
				<div className="page-title">
					<h1 ref={heading} tabIndex={-1}>
						{t.suggestions}
					</h1>
					<InfoTip label={t.suggestions}>{t.suggestionsIntro}</InfoTip>
				</div>
			</header>
			{/* Always present, since a live region added with its text is not read. */}
			<output
				className={
					outcome?.failed ? "answer-note answer-failed" : "answer-note"
				}
			>
				{outcome?.text}
			</output>
			{rows.length === 0 && <p className="empty">{t.suggestionsEmpty}</p>}
			{/* One row per suggestion rather than a card with a sentence: the same
			    term comes back once per storefront, and as cards that was a page
			    of near-identical prose. Each row keeps its own answer, because
			    the server answers per suggestion. */}
			{promotions.length > 0 && (
				<section className="card table-card suggestion-table">
					<div className="table-scroll">
						<table className="suggestion-grid grid">
							<thead>
								<tr>
									<th>{t.keyword}</th>
									{severalApps && <th>{t.app}</th>}
									<th>
										{t.suggestedAlongside}
										<InfoTip label={t.suggestedAlongside}>
											{t.helpSuggestedAlongside}
										</InfoTip>
									</th>
									<th>{t.storefront}</th>
									<th className="col-actions">
										<span className="sr-only">{t.actions}</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{promotions.map(({ id, p }) => {
									const flag = f.flag(p.storefront);
									return (
										<tr key={id}>
											<td className="suggestion-term">{p.term}</td>
											{severalApps && (
												<td className="subtle" data-label={t.app}>
													{appName(p.appId)}
												</td>
											)}
											<td
												className="subtle suggestion-seed"
												data-label={t.suggestedAlongside}
											>
												{p.seed}
											</td>
											<td className="suggestion-store">
												{/* The flag decorates the code, never replaces it: a
												    platform with no flag glyphs draws the letters. */}
												<span className="storefront-code">
													{flag && <span aria-hidden="true">{flag}</span>}
													<abbr title={f.region(p.storefront)}>
														{p.storefront.toUpperCase()}
													</abbr>
												</span>
											</td>
											<td className="col-actions">
												<div className="suggestion-actions">
													<button
														className="button button-small"
														disabled={busy.has(id)}
														aria-label={fmt(t.dismissAria, {
															storefront: f.region(p.storefront),
															term: p.term,
														})}
														onClick={() => answer(id, p.term, "dismissed")}
														type="button"
													>
														<X aria-hidden="true" size={14} />
														{t.dismiss}
													</button>
													{/* Accepting spends crawl budget from here on, so it
													    says what it does rather than just "OK". */}
													<button
														className="button button-small button-primary"
														disabled={busy.has(id)}
														aria-label={fmt(t.trackKeywordAria, {
															storefront: f.region(p.storefront),
															term: p.term,
														})}
														onClick={() => answer(id, p.term, "accepted")}
														type="button"
													>
														<Plus aria-hidden="true" size={14} />
														{t.trackKeyword}
													</button>
												</div>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				</section>
			)}
			{others.map((s) => (
				<article className="card suggestion" key={s.id}>
					<h2 className="section-title">{s.type}</h2>
					<pre aria-label={t.suggestionPayload} className="suggestion-payload">
						{s.payload}
					</pre>
				</article>
			))}
		</>
	);
}
