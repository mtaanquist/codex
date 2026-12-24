// Whether text is a day as YYYY-MM-DD that exists: 2026-02-31 reads back as another one, or none.
export function isCalendarDay(text: string): boolean {
	const day = new Date(`${text}T00:00:00Z`);
	return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}
