/**
 * The form a keyword is stored and looked up under.
 *
 * NFC because the same accented word arrives composed from one keyboard and
 * decomposed from another, and the two are different strings to SQLite.
 */
export function normalizeKeyword(term: string): string {
	return term.toLowerCase().normalize("NFC").trim();
}
