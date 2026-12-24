// Whether text is a day as YYYY-MM-DD that exists: 2026-02-31 reads back as another one, or none.
// Postgres has no year 0.
export function isCalendarDay(text: string): boolean {
	const day = new Date(`${text}T00:00:00Z`);
	return (
		!text.startsWith('0000') &&
		!Number.isNaN(day.getTime()) &&
		day.toISOString().slice(0, 10) === text
	);
}
