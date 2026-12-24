// Multi-series rank history on a calendar axis: y inverted (rank 1 at the
// top), one line per keyword, and four states kept visually distinct: ranked,
// ranked outside the top 200, never collected, and collected and failed.
//
// The axis is one slot per calendar day, not one slot per observed day. Pairs
// sit on a stretched cadence rung (1, 2, 3 or 7 days), so packing observations
// side by side drew a six-day step at the same width as an overnight one:
// every slope across a stretched stretch was wrong, and the gap the cadence
// created disappeared exactly where it had to be visible.

/* oxlint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-tabindex --
   role="img" is the correct semantic for an inline SVG graphic (an <img> tag
   cannot hold one), and the pointer and key handlers drive the same crosshair
   over an already aria-labelled graphic: the arrow keys exist precisely so the
   readout is not mouse-only. The graphic is deliberately in the tab order for
   the same reason: a value a sighted mouse user can read has to be reachable
   without a mouse, and there is no interactive element to hang that on. */

import { Tag, TriangleAlert } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";

import type { KeywordRow, MetadataMarker } from "../api";
import { useFormat } from "../format";
import { changedFields, fmt, plural, useT } from "../i18n";
import type { Dictionary } from "../i18n";
import { Hint } from "./info-tip";

// The viewBox is measured in CSS pixels, not in an arbitrary design unit, so
// one unit is one pixel at every container width. A fixed 960-unit box scaled
// to fit rendered the axis labels at 14 * (width / 960): oversized on a wide
// screen, under 10px in a narrow column, and never the size the token asks
// for. `FALLBACK_W` only covers the first paint, before the box is measured.
const FALLBACK_W = 960;
const H = 360;
// The right pad holds the direct labels: a reader should not have to travel to
// a legend to name a line.
const PAD = { bottom: 26, left: 56, right: 132, top: 32 };
// The rail labels sit further from the plot than the rank labels: the first
// day's marks are centred on the plot's edge and would touch ">200".
const RAIL_LABEL_GAP = 16;
/** The error rail's icon trigger, square, in pixels. */
const RAIL_HINT_SIZE = 18;
// Release pins live above the plot, not on it: at the old top pad the pin for a
// keyword sitting at rank 1 was drawn straight through its own line.
const MARKER_ROW = 13;
const MARKER_SIZE = 14;
/** Room for one tag and its numeral, when two releases share a day. */
const MARKER_STEP = 26;
const UNRANKED_SIZE = 7;
/** One square plus a pixel of air, for keywords sharing a day on the rail. */
const UNRANKED_STEP = 8;
// Rails below the plot floor, in pixels: one for observations that landed
// outside the top 200, one for days the fetch failed. 34px apart: closer, their
// two labels stacked into what read as one wrapped label, ">200 failed".
const RAIL_UNRANKED = 14;
const RAIL_ERROR = 48;
const PLOT_BOTTOM = H - PAD.bottom - 58;
const DAY_MS = 86_400_000;
const READOUT_LIMIT = 8;
/** Label line-height plus a little air, in pixels. */
const MIN_TICK_GAP = 18;
/** Direct labels are one 20px line each; below that they collide. */
const MIN_LABEL_GAP = 20;
/** Date ticks below this spacing start to abut at four-character labels. */
const MIN_DATE_TICK_PX = 110;
const LABEL_MAX_CHARS = 16;
const GRID_CANDIDATES = [1, 5, 10, 25, 50, 100, 150, 200];

/** A stable empty default: an inline [] would be a new reference every render. */
const NO_MARKERS: MetadataMarker[] = [];

export interface SeriesStyle {
	color: string;
	/** SVG dash pattern; "" is solid. Colour alone fails a colour-vision check. */
	dash: string;
}

interface Props {
	series: KeywordRow[];
	/** Inclusive calendar window to span. Defaults to the observed extent. */
	window?: { from: string; to: string } | null;
	/** Releases in the window: the anchors a rank move is read against. */
	markers?: MetadataMarker[];
	/** Id of an element describing the chart in prose, usually its caption. */
	describedBy?: string;
	styleOf: (pairId: number) => SeriesStyle;
	/** Series the rest of the page is pointing at; everything else greys out. */
	focusedPairId?: number | null;
	onFocus?: (pairId: number | null) => void;
	/**
	 * Release the reader is pointing at, by its place in `markers`; the other
	 * pins grey out. An index, not a date: two versions captured on one day share
	 * the date, and pointing at one lit both.
	 */
	focusedMarker?: number | null;
}

interface Segment {
	points: { x: number; y: number; depth: number }[];
}

function isoDay(t: number): string {
	return new Date(t).toISOString().slice(0, 10);
}

/** Every calendar day in the window, so a slot's width is always one day. */
function calendarDays(from: string, to: string): string[] {
	const start = Date.parse(from);
	const end = Date.parse(to);
	if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
		return [];
	}
	const days: string[] = [];
	for (let t = start; t <= end; t += DAY_MS) {
		days.push(isoDay(t));
	}
	return days;
}

/**
 * Grid ranks that fit, rather than every candidate below the ceiling.
 *
 * The scale is linear but the candidates are not, so on a 200-deep chart 1, 5
 * and 10 land within a few pixels of each other and their labels overlap. The
 * old filter only checked the *value* against the ceiling, which meant the
 * collision was a function of label size, and the axis was legible at 11px
 * purely by accident. Rank 1 is always kept: it is the line the whole chart is
 * read against.
 */
function gridRanksFor(maxRank: number, yOf: (r: number) => number): number[] {
	const kept: number[] = [];
	for (const r of GRID_CANDIDATES) {
		if (r > Math.max(10, maxRank)) {
			break;
		}
		const last = kept.at(-1);
		if (last === undefined || Math.abs(yOf(r) - yOf(last)) >= MIN_TICK_GAP) {
			kept.push(r);
		}
	}
	return kept;
}

/** Push direct labels apart so a tight cluster of ranks stays readable. */
function spreadLabels(
	wanted: { pairId: number; text: string; y: number; color: string }[]
): { pairId: number; text: string; y: number; color: string }[] {
	const sorted = wanted.toSorted((a, b) => a.y - b.y);
	let previous = Number.NEGATIVE_INFINITY;
	for (const label of sorted) {
		label.y = Math.max(label.y, previous + MIN_LABEL_GAP);
		previous = label.y;
	}
	// Anything pushed past the floor comes back up, keeping the same order.
	const overflow = (sorted.at(-1)?.y ?? 0) - PLOT_BOTTOM;
	if (overflow > 0) {
		for (const label of sorted) {
			label.y -= overflow;
		}
	}
	return sorted;
}

/** One series' value on the hovered day, in the same words in both readouts. */
function readoutValue(
	entry: {
		state: "ranked" | "unranked" | "failed";
		position: number | null;
		errorClass?: string;
	},
	t: Dictionary
): string {
	if (entry.state === "ranked") {
		return fmt(t.chartRank, { n: entry.position ?? "" });
	}
	// The error class is a closed vocabulary the data-health page groups on, so
	// it stays in its own words rather than being translated per language.
	return entry.state === "unranked"
		? t.notInTop200
		: fmt(t.chartNoData, { errorClass: entry.errorClass ?? "" });
}

/**
 * Pointing at a release greys the others and brings that one forward. Both
 * halves are needed: dimming alone does nothing when there is only one release,
 * which is the common case for a young install.
 */
function pinClass(base: string, state: "on" | "off" | "idle"): string {
	if (state === "off") {
		return `${base} marker-muted`;
	}
	return state === "on" ? `${base} marker-on` : base;
}

function markerTitle(
	marker: MetadataMarker,
	t: Dictionary,
	day: (iso: string) => string
): string {
	const what =
		marker.changed.length > 0
			? changedFields(t, marker.changed)
			: t.noFieldDiff;
	const version = marker.version
		? fmt(t.chartVersion, { version: marker.version })
		: "";
	return `${day(marker.date)}${version} · ${what}`;
}

/**
 * The day the axis actually starts, when that is later than the day the window
 * asked for; null when the window is fully covered. History cannot be
 * backfilled, so on a young install this is simply the day collection began.
 */
function laterStart(
	from: string | undefined,
	axis: string | undefined
): string | null {
	return from && axis && axis > from ? axis : null;
}

/**
 * Dot radius: a lone observation is drawn heavier, and marks that land on the
 * same point are drawn as concentric rings so none of them is hidden under
 * another. The rings are hollow, so their paint order does not matter.
 */
function dotRadius(pointsInSegment: number, depth: number): number {
	return (pointsInSegment === 1 ? 4 : 3) + depth * 3;
}

function truncate(text: string): string {
	return text.length > LABEL_MAX_CHARS
		? `${text.slice(0, LABEL_MAX_CHARS - 1)}…`
		: text;
}

export function RankSeriesChart({
	series,
	styleOf,
	window: bounds = null,
	markers = NO_MARKERS,
	focusedPairId = null,
	onFocus,
	describedBy,
	focusedMarker = null,
}: Props) {
	const t = useT();
	const f = useFormat();
	const [hover, setHover] = useState<number | null>(null);
	const [hoverSeries, setHoverSeries] = useState<number | null>(null);
	const hatchId = useId();
	// Only a series this chart draws can take the focus. The table reports
	// whatever row is under the pointer, and a keyword that is not on the chart
	// greyed every line there is without lighting one.
	const pointedAt = focusedPairId ?? hoverSeries;
	const active = series.some((s) => s.pairId === pointedAt) ? pointedAt : null;
	const [tipWidth, setTipWidth] = useState(0);
	const [w, setW] = useState(FALLBACK_W);

	// The chart is as wide as the card gives it, and its own coordinate space is
	// that width in pixels. Without this the graphic keeps its aspect ratio and
	// scales its type with it.
	//
	// A callback ref, not an effect on mount: the empty state renders no chart
	// at all, so an effect keyed on `[]` would run once against a null node and
	// never see the box that appears when the first report lands.
	const measure = useCallback((el: HTMLDivElement | null) => {
		if (!el) {
			return;
		}
		// Measured synchronously first: a ResizeObserver only reports on the next
		// frame, and a backgrounded tab has no next frame, so the chart would sit
		// at the fallback width until something forced a paint.
		setW(Math.round(el.getBoundingClientRect().width) || FALLBACK_W);
		// jsdom and happy-dom ship no ResizeObserver; the chart is then correct at
		// its first measurement and simply does not follow later resizes.
		if (typeof ResizeObserver === "undefined") {
			return;
		}
		const observer = new ResizeObserver(([entry]) => {
			const measured = entry?.contentRect.width ?? 0;
			if (measured > 0) {
				setW(Math.round(measured));
			}
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const dates = useMemo(() => {
		const observed = series.flatMap((s) => [
			...s.points.map((p) => p.date),
			...s.fetchErrors.map((e) => e.date),
		]);
		const sorted = observed.toSorted();
		const [first] = sorted;
		if (bounds) {
			// The axis stays a calendar, one slot per day, but it does not begin
			// before collection did. A fortnight-old install asked to draw ninety
			// days spent eighty-eight of them on empty rungs and packed every
			// observation into the last few pixels, where a series with a single
			// point is one dot against the right edge and reads as a broken chart.
			// Only the start moves: a trailing empty stretch means collection
			// stopped, which is exactly what has to stay visible.
			return calendarDays(
				laterStart(bounds.from, first) ?? bounds.from,
				bounds.to
			);
		}
		if (first === undefined) {
			return [];
		}
		return calendarDays(first, sorted.at(-1) as string);
	}, [series, bounds]);

	const { maxRank, x, y, lines } = useMemo(() => {
		const ranks = series.flatMap((s) =>
			s.points.map((p) => p.position).filter((p): p is number => p !== null)
		);
		const ceiling = Math.max(10, ...ranks);
		const xOf = (i: number) =>
			PAD.left +
			(i * (w - PAD.left - PAD.right)) / Math.max(1, dates.length - 1);
		const yOf = (r: number) =>
			PAD.top + ((r - 1) * (PLOT_BOTTOM - PAD.top)) / Math.max(1, ceiling - 1);

		const byDate = new Map(dates.map((d, i) => [d, i]));
		const built = series.map((s) => {
			const positions = new Map(s.points.map((p) => [p.date, p.position]));
			const segments: Segment[] = [];
			// Observed, but nowhere in the top 200. Data, not a hole, so it gets a
			// slot of its own instead of being drawn as an absence.
			const unranked: { i: number; offset: number }[] = [];
			// One mark per failed day, whatever number of classes it failed with:
			// the server groups by day and class, and two rects on one slot were
			// two elements with one key and one visible hatch.
			const failed = new Map<number, string[]>();
			let current: Segment["points"] = [];
			for (const [date, i] of byDate) {
				const pos = positions.get(date);
				if (pos === undefined || pos === null) {
					if (current.length > 0) {
						segments.push({ points: current });
					}
					current = [];
					if (pos === null) {
						unranked.push({ i, offset: 0 });
					}
				} else {
					current.push({ depth: 0, x: xOf(i), y: yOf(pos) });
				}
			}
			if (current.length > 0) {
				segments.push({ points: current });
			}
			for (const e of s.fetchErrors) {
				const i = byDate.get(e.date);
				if (i !== undefined && !positions.has(e.date)) {
					failed.set(i, [...(failed.get(i) ?? []), e.errorClass]);
				}
			}
			const failures = [...failed].map(([i, classes]) => ({
				errorClass: classes.join(", "),
				i,
			}));
			return { failures, row: s, segments, unranked };
		});

		// Four keywords at rank 1 on the same day are four dots on one pixel, and
		// only the last one painted is ever seen. Marks that share a point are
		// drawn as rings around it rather than nudged apart: a nudge would state a
		// date or a rank the data does not have. Depth is counted across every
		// series, hidden or greyed, so the rings do not resize under the pointer.
		const stacked = new Map<string, number>();
		for (const line of built) {
			for (const seg of line.segments) {
				for (const p of seg.points) {
					const key = `${p.x},${p.y}`;
					const depth = stacked.get(key) ?? 0;
					p.depth = depth;
					stacked.set(key, depth + 1);
				}
			}
		}

		// The rail has one row, so two keywords outside the top 200 on the same
		// day would land on the same pixel. They stack across the rail instead,
		// each a filled square in its own keyword's colour, centred on the rail.
		// The rail has no rank to misstate, so a vertical step says nothing false,
		// and each keyword stays readable by its colour. (They used to be hollow
		// frames around the first, which needed a legend nobody could parse.)
		// Counted across every series, so the stack holds still under the pointer.
		const railed = new Map<number, number>();
		for (const line of built) {
			for (const mark of line.unranked) {
				const depth = railed.get(mark.i) ?? 0;
				mark.offset = depth;
				railed.set(mark.i, depth + 1);
			}
		}
		for (const line of built) {
			for (const mark of line.unranked) {
				const count = railed.get(mark.i) ?? 1;
				mark.offset = (mark.offset - (count - 1) / 2) * UNRANKED_STEP;
			}
		}

		return { lines: built, maxRank: ceiling, x: xOf, y: yOf };
	}, [dates, series, w]);

	const labels = useMemo(() => {
		const wanted = lines.flatMap(({ row, segments }) => {
			const last = segments.at(-1)?.points.at(-1);
			return last
				? [
						{
							color: styleOf(row.pairId).color,
							pairId: row.pairId,
							text: truncate(row.keyword),
							y: last.y,
						},
					]
				: [];
		});
		return spreadLabels(wanted);
	}, [lines, styleOf]);

	if (dates.length === 0 || series.length === 0) {
		return <p className="empty">{t.noRankedObservations}</p>;
	}

	function onMove(e: React.MouseEvent<SVGSVGElement>) {
		const rect = e.currentTarget.getBoundingClientRect();
		const px = ((e.clientX - rect.left) / rect.width) * w;
		const i = Math.round(
			((px - PAD.left) / (w - PAD.left - PAD.right)) * (dates.length - 1)
		);
		setHover(Math.max(0, Math.min(dates.length - 1, i)));
	}

	function focus(pairId: number | null) {
		setHoverSeries(pairId);
		onFocus?.(pairId);
	}

	// The crosshair is the only way to read an exact value off the chart, so it
	// cannot be mouse-only: the arrow keys walk the same index, and the readout
	// is mirrored into a live region for anyone who cannot see the tooltip.
	function onKeyDown(e: React.KeyboardEvent<SVGSVGElement>) {
		const last = dates.length - 1;
		let step = 0;
		if (e.key === "ArrowLeft") {
			step = -1;
		} else if (e.key === "ArrowRight") {
			step = 1;
		}
		if (step !== 0) {
			e.preventDefault();
			// With no crosshair yet, either arrow puts it on the newest day, the
			// one a reader is most likely after. Stepping from that default as
			// well made the first ArrowLeft skip it.
			setHover((current) =>
				current === null
					? last
					: Math.max(0, Math.min(last, Math.min(current, last) + step))
			);
			return;
		}
		if (e.key === "Home" || e.key === "End") {
			e.preventDefault();
			setHover(e.key === "Home" ? 0 : last);
			return;
		}
		if (e.key === "Escape") {
			setHover(null);
		}
	}

	// Clamped on read: the dates can shrink under a held index (a shorter window,
	// a hidden series), and an index past the end would draw the crosshair off
	// the plot and read out nothing.
	const at = hover === null ? null : Math.min(hover, dates.length - 1);
	const hoveredDate = at === null ? null : dates[at];
	// Every state the hovered day can be in, named. A day with no row at all is
	// omitted: nothing was scheduled, and inventing "0" for it is the lie the
	// whole component exists to avoid.
	const readout =
		hoveredDate === null
			? []
			: series
					.map((s) => {
						const point = s.points.find((p) => p.date === hoveredDate);
						const failed = s.fetchErrors.filter((e) => e.date === hoveredDate);
						if (point) {
							return {
								position: point.position,
								row: s,
								state: point.position === null ? "unranked" : "ranked",
							} as const;
						}
						return failed.length > 0
							? ({
									errorClass: failed.map((e) => e.errorClass).join(", "),
									position: null,
									row: s,
									state: "failed",
								} as const)
							: null;
					})
					.filter((r) => r !== null)
					.toSorted(
						(a, b) =>
							(a.position ?? Number.POSITIVE_INFINITY) -
							(b.position ?? Number.POSITIVE_INFINITY)
					);

	// As many date ticks as the axis can hold without them touching. The old
	// rule was first, middle, last regardless of width, which left a 90-day
	// window with two labelled months and no way to place anything between.
	const plotW = w - PAD.left - PAD.right;
	const tickStep = Math.max(
		1,
		Math.ceil(
			(dates.length - 1) / Math.max(1, Math.floor(plotW / MIN_DATE_TICK_PX))
		)
	);
	const tickIndexes = [
		...Array.from(
			{ length: Math.floor((dates.length - 1) / tickStep) + 1 },
			(_, n) => n * tickStep
		),
		dates.length - 1,
	].filter(
		(v, i, a) =>
			a.indexOf(v) === i &&
			// The last tick is pinned to the window end, so a step landing just
			// short of it would print two labels on top of each other.
			(v === dates.length - 1 || dates.length - 1 - v >= tickStep / 2)
	);

	// Non-null only when the window asked for days that predate collection.

	const errorRailY = PLOT_BOTTOM + RAIL_ERROR;
	const unrankedRailY = PLOT_BOTTOM + RAIL_UNRANKED;
	const slot = Math.max(3, plotW / dates.length);

	return (
		<div className="chart" ref={measure}>
			<svg
				aria-label={fmt(t.chartAria, {
					days: plural(t, dates.length, "nDay", "nDays"),
					from: f.day(dates[0] ?? ""),
					keywords: plural(t, series.length, "nKeyword", "nKeywords"),
					to: f.day(dates.at(-1) ?? ""),
				})}
				onBlur={() => setHover(null)}
				onMouseLeave={() => {
					setHover(null);
					focus(null);
				}}
				aria-describedby={describedBy}
				onKeyDown={onKeyDown}
				onMouseMove={onMove}
				role="img"
				tabIndex={0}
				height={H}
				viewBox={`0 0 ${w} ${H}`}
				width={w}
			>
				<defs>
					<pattern
						height="6"
						id={hatchId}
						patternTransform="rotate(45)"
						patternUnits="userSpaceOnUse"
						width="6"
					>
						<line className="hatch-line" x1="0" x2="0" y1="0" y2="6" />
					</pattern>
				</defs>
				{gridRanksFor(maxRank, y).map((r) => (
					<g key={r}>
						<line
							className="grid-line"
							x1={PAD.left}
							x2={w - PAD.right}
							y1={y(r)}
							y2={y(r)}
						/>
						<text
							className="axis-label"
							textAnchor="end"
							x={PAD.left - 8}
							y={y(r) + 4}
						>
							{r}
						</text>
					</g>
				))}
				{/* The axis says what it counts, above its numbers rather than turned
            on its side: rotated text is read by tilting the head. Clear of a
            release tag on the first day, which hangs left of the plot. */}
				<text
					className="axis-title"
					textAnchor="end"
					x={PAD.left - MARKER_SIZE - 4}
					y={PAD.top - 16}
				>
					{t.axisRank}
				</text>
				{/* The two rails are always drawn, labelled, even when empty: a reader
            has to be able to tell "nothing failed" from "failures not shown". */}
				<line
					className="rail-line"
					x1={PAD.left}
					x2={w - PAD.right}
					y1={unrankedRailY}
					y2={unrankedRailY}
				/>
				{/* Each rail draws its own line. With one line, the error rail's label
            hung under the other's and the two read as one wrapped label. */}
				<line
					className="rail-line"
					x1={PAD.left}
					x2={w - PAD.right}
					y1={errorRailY}
					y2={errorRailY}
				/>
				<text
					className="axis-label"
					textAnchor="end"
					x={PAD.left - RAIL_LABEL_GAP}
					y={unrankedRailY + 4}
				>
					{t.railUnranked}
				</text>
				{tickIndexes.map((i) => (
					<text
						className="axis-label"
						key={dates[i]}
						textAnchor="middle"
						x={x(i)}
						y={H - 6}
					>
						{f.dayShort(dates[i] ?? "")}
					</text>
				))}
				{markers.map((marker, n) => {
					const i = dates.indexOf(marker.date);
					// A tag says "release" where a bare numeral said "footnote", and the
					// numeral beside it is what keys the pin to its line in the caption:
					// three releases in a fortnight are otherwise indistinguishable, and
					// a marker you cannot attribute anchors nothing.
					// The same contrast the series legend uses, so the two keys behave
					// alike.
					let state: "on" | "off" | "idle" = "idle";
					if (focusedMarker !== null) {
						state = focusedMarker === n ? "on" : "off";
					}
					// Two versions captured on one day share a slot. The rule stays on
					// the day, which is the fact; the tag and numeral step aside so
					// both can be read and pointed at.
					const shift =
						markers.slice(0, n).filter((m) => m.date === marker.date).length *
						MARKER_STEP;
					return i === -1 ? null : (
						<g key={`${marker.date}-${n}`}>
							<line
								className={pinClass("marker-line", state)}
								x1={x(i)}
								x2={x(i)}
								y1={MARKER_ROW + 8}
								y2={PLOT_BOTTOM}
							/>
							<Tag
								className={pinClass("marker-pin", state)}
								height={MARKER_SIZE}
								width={MARKER_SIZE}
								x={x(i) - MARKER_SIZE + shift}
								y={MARKER_ROW - MARKER_SIZE / 2}
							>
								<title>{markerTitle(marker, t, f.day)}</title>
							</Tag>
							<text
								className={pinClass("marker-index", state)}
								textAnchor="start"
								x={x(i) + 2 + shift}
								y={MARKER_ROW + 4}
							>
								{n + 1}
							</text>
						</g>
					);
				})}
				{at !== null && (
					<line
						className="crosshair"
						x1={x(at)}
						x2={x(at)}
						y1={PAD.top}
						y2={PLOT_BOTTOM}
					/>
				)}
				{lines.map(({ row, segments, unranked, failures }) => {
					const style = styleOf(row.pairId);
					const muted = active !== null && active !== row.pairId;
					const stroke = muted ? "var(--ds-chart-neutral)" : style.color;
					return (
						<g
							className={muted ? "series series-muted" : "series"}
							key={row.pairId}
							onMouseEnter={() => focus(row.pairId)}
						>
							{segments.map((seg, i) => (
								<g key={`${row.pairId}-${i}`}>
									{/* One observation is not a line. A two-coordinate polyline
                      is what SVG needs before it paints anything, so a lone
                      day, which is every day of a freshly tracked keyword,
                      would otherwise be drawn as nothing at all: its dot
                      carries the whole series and is sized to say so. */}
									{seg.points.length > 1 ? (
										<polyline
											className="series-line"
											points={seg.points.map((p) => `${p.x},${p.y}`).join(" ")}
											stroke={stroke}
											strokeDasharray={style.dash || undefined}
										/>
									) : null}
									{/* A muted line recedes; a muted lone observation has no line
									    to recede into, so dropping its dot removed the whole
									    series, which is every pair on a stretched cadence. */}
									{muted && seg.points.length > 1
										? null
										: seg.points.map((p) => (
												<circle
													className={
														p.depth > 0 ? "series-dot-ring" : "series-dot"
													}
													cx={p.x}
													cy={p.y}
													fill={p.depth > 0 ? "none" : stroke}
													key={`${p.x}-${p.y}`}
													r={dotRadius(seg.points.length, p.depth)}
													stroke={p.depth > 0 ? stroke : undefined}
												/>
											))}
								</g>
							))}
							{unranked.map(({ i, offset }) => {
								const side = UNRANKED_SIZE;
								return (
									<rect
										className="unranked-mark"
										fill={stroke}
										height={side}
										key={`u-${i}`}
										width={side}
										x={x(i) - side / 2}
										y={unrankedRailY + offset - side / 2}
									>
										<title>
											{fmt(t.railUnrankedTitle, {
												date: f.day(dates[i] ?? ""),
												keyword: row.keyword,
											})}
										</title>
									</rect>
								);
							})}
							{failures.map(({ i, errorClass }) => (
								// Clamped to the plot. A slot is the full width of a day, so
								// on a four-day axis it is some 270px, and the first one
								// centred on its tick started ninety pixels off-canvas and
								// drew straight through the rail's own label.
								<rect
									className="error-mark"
									fill={`url(#${hatchId})`}
									height="9"
									key={`e-${i}`}
									width={
										Math.min(x(i) + slot / 2, w - PAD.right) -
										Math.max(PAD.left, x(i) - slot / 2)
									}
									x={Math.max(PAD.left, x(i) - slot / 2)}
									y={errorRailY - 4.5}
								>
									<title>
										{fmt(t.railErrorTitle, {
											date: f.day(dates[i] ?? ""),
											errorClass,
											keyword: row.keyword,
										})}
									</title>
								</rect>
							))}
						</g>
					);
				})}
				{labels.map((label) => (
					<text
						className={
							active !== null && active !== label.pairId
								? "series-label series-label-muted"
								: "series-label"
						}
						dominantBaseline="middle"
						fill={
							active !== null && active !== label.pairId
								? "var(--ds-text-subtlest)"
								: label.color
						}
						key={label.pairId}
						x={w - PAD.right + 8}
						y={label.y}
					>
						{label.text}
					</text>
				))}
			</svg>
			{/* The error rail's label is a mark with its explanation behind it, an
          HTML trigger laid over the chart where the word was: an SVG <title>
          answers neither touch nor the keyboard. */}
			<div
				className="rail-hint"
				style={{
					left: `${PAD.left - RAIL_LABEL_GAP - RAIL_HINT_SIZE}px`,
					top: `${errorRailY - RAIL_HINT_SIZE / 2}px`,
				}}
			>
				<Hint
					className="rail-hint-trigger"
					label={t.railError}
					mark={<TriangleAlert size={RAIL_HINT_SIZE - 4} />}
				>
					{t.railErrorHelp}
				</Hint>
			</div>
			{/* The rails' marks explained where a sighted reader sees them. The
          caption says it too, but only to a screen reader, and a <title> on
          each mark answers neither touch nor the keyboard. */}
			<ul className="rail-key">
				<li>
					<svg aria-hidden="true" height="14" width="10">
						<rect
							className="rail-key-mark"
							height="7"
							width="7"
							x="1.5"
							y="3.5"
						/>
					</svg>
					{t.railKeyUnranked}
				</li>
			</ul>
			{/* The same readout as the tooltip, for a reader who cannot see it. It is
          polite, not assertive: walking the axis with the arrow keys should not
          interrupt whatever is already being announced. */}
			<div aria-live="polite" className="sr-only">
				{hoveredDate && readout.length > 0
					? `${f.day(hoveredDate)}: ${readout
							.slice(0, READOUT_LIMIT)
							.map((r) => `${r.row.keyword} ${readoutValue(r, t)}`)
							.join("; ")}`
					: ""}
			</div>
			{hoveredDate && readout.length > 0 && (
				<div
					className="chart-tip"
					// Measured, so the box can be kept inside the chart: centred on
					// the crosshair with no clamp, half of it hung off the left edge
					// on the first days, which in a single-column layout is off-screen.
					ref={(el) => {
						if (el) {
							setTipWidth(el.offsetWidth);
						}
					}}
					style={{
						left: `${Math.max(
							tipWidth / 2,
							Math.min(w - tipWidth / 2, x(at ?? 0))
						)}px`,
					}}
				>
					<div className="chart-tip-date">{f.day(hoveredDate)}</div>
					{readout.slice(0, READOUT_LIMIT).map((r) => (
						<div className="chart-tip-row" key={r.row.pairId}>
							<span
								className="swatch"
								style={{ background: styleOf(r.row.pairId).color }}
							/>
							<span className="chart-tip-name">{r.row.keyword}</span>
							<span className="chart-tip-rank">{readoutValue(r, t)}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
