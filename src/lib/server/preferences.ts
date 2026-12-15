import { eq, sql } from 'drizzle-orm';
import { jsonbMergePatch } from './jsonb-patch.ts';
import type { Database } from './auth.ts';
import { stories, users } from './db/schema.ts';
import type { AutocompleteMode } from '#lib/editor-autocomplete';
import {
	DEFAULT_ACCENT,
	DEFAULT_SYSTEM_DARK,
	DEFAULT_SYSTEM_LIGHT,
	DEFAULT_THEME,
	isConcreteTheme,
	isTheme,
	normaliseAccent,
	type ConcreteTheme,
	type Theme
} from '#lib/appearance';
import { NOTIFICATION_KINDS, type NotificationMatrix } from '#lib/notifications';
import { isLibraryView, type LibraryView } from '#lib/dashboard';
import {
	clampLineSpacingCm,
	isLineSpacing,
	isPageFont,
	sanitiseFontName,
	type LineSpacing,
	type PageFont
} from '#lib/page-setup';

export type UserPreferences = {
	entityAutocomplete: AutocompleteMode;
	// Whether scene marks render inside the continuous story view's flow;
	// some authors treat scenes as atomic splits, not part of the reading.
	continuousSceneMarks: 'shown' | 'hidden';
	// Markdown shows the syntax as typed; rich hides it away from the
	// cursor, reading like formatted text. The stored document is markdown
	// either way.
	editingMode: 'markdown' | 'rich';
	// Spaces, paragraph breaks, and soft line breaks shown as faint glyphs in
	// the prose editors. Toggled from the formatting toolbar.
	nonPrintingMarks: 'shown' | 'hidden';
	// The command markers that ride in the prose (\center, \right, \justify,
	// \indent): hidden (the default) tucks them away except on the line being
	// edited, so the page reads as the finished formatting; shown dims them in
	// place. Click to show, like the non-printing marks.
	commandMarkers: 'shown' | 'hidden';
	// Browser-native spell-check squiggles in the prose editors.
	spellCheck: 'on' | 'off';
	// The language the prose is written in, as a BCP 47 tag, driving the
	// spell-check dictionary. Blank follows the browser's language.
	writingLanguage: string;
	// The writing streak on the insights page; not everyone wants the scorekeeping.
	sessionStreak: 'shown' | 'hidden';
	// A daily word target. 0 means no goal; the insights page shows progress
	// toward it when set.
	dailyWordGoal: number;
	// Per-kind notification channels (the bell and the email digest), both
	// on unless turned off.
	notifications: NotificationMatrix;
	// How the writing surface looks: the editor's own font and line spacing,
	// kept separate from page setup, which is the print/export typesetting.
	// The default alignment is not here; it rides with page setup because it
	// is content (a per-paragraph marker) that travels into the export.
	editorFont: PageFont;
	editorFontCustom: string;
	editorLineSpacing: LineSpacing;
	editorLineSpacingCm: number;
	// The colour theme and accent applied across the app.
	theme: Theme;
	// Which concrete palette "Follow system" resolves to on each side of the
	// OS light/dark preference.
	systemLightTheme: ConcreteTheme;
	systemDarkTheme: ConcreteTheme;
	accent: string;
	// How the library lays out its stories.
	libraryView: LibraryView;
};

// The editor-behaviour keys a story may override. Theme and accent stay
// account-wide: they style the whole app, not one story's editor.
const STORY_PREFERENCE_KEYS = [
	'entityAutocomplete',
	'continuousSceneMarks',
	'editingMode',
	'spellCheck',
	'writingLanguage'
] as const;
export type StoryPreferenceKey = (typeof STORY_PREFERENCE_KEYS)[number];

// Defaults applied to whatever is stored; unknown values fall back rather
// than break old sessions when an option is renamed.
// A plausible BCP 47 tag ("da", "en-GB", "pt-BR"); anything else falls
// back to following the browser.
const LANGUAGE_TAG = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

function normalise(raw: Record<string, unknown>): UserPreferences {
	const mode = raw.entityAutocomplete;
	const marks = raw.continuousSceneMarks;
	return {
		entityAutocomplete: mode === 'ghost' || mode === 'off' ? mode : 'popup',
		continuousSceneMarks: marks === 'hidden' ? 'hidden' : 'shown',
		// Rich is the default: markdown renders formatted with the syntax
		// hidden away from the cursor, which is what most writers expect.
		editingMode: raw.editingMode === 'markdown' ? 'markdown' : 'rich',
		// Off by default; the writer turns these on when they want to see them.
		nonPrintingMarks: raw.nonPrintingMarks === 'shown' ? 'shown' : 'hidden',
		// Hidden by default; the writer clicks to reveal the markers.
		commandMarkers: raw.commandMarkers === 'shown' ? 'shown' : 'hidden',
		spellCheck: raw.spellCheck === 'off' ? 'off' : 'on',
		writingLanguage:
			typeof raw.writingLanguage === 'string' && LANGUAGE_TAG.test(raw.writingLanguage)
				? raw.writingLanguage
				: '',
		editorFont: isPageFont(raw.editorFont) ? raw.editorFont : 'default',
		editorFontCustom: sanitiseFontName(raw.editorFontCustom),
		editorLineSpacing: isLineSpacing(raw.editorLineSpacing) ? raw.editorLineSpacing : 'normal',
		editorLineSpacingCm: clampLineSpacingCm(raw.editorLineSpacingCm),
		sessionStreak: raw.sessionStreak === 'hidden' ? 'hidden' : 'shown',
		dailyWordGoal: normaliseWordGoal(raw.dailyWordGoal),
		notifications: normaliseNotifications(raw.notifications),
		theme: isTheme(raw.theme) ? raw.theme : DEFAULT_THEME,
		systemLightTheme: isConcreteTheme(raw.systemLightTheme)
			? raw.systemLightTheme
			: DEFAULT_SYSTEM_LIGHT,
		systemDarkTheme: isConcreteTheme(raw.systemDarkTheme)
			? raw.systemDarkTheme
			: DEFAULT_SYSTEM_DARK,
		accent: raw.accent === undefined ? DEFAULT_ACCENT : normaliseAccent(raw.accent),
		libraryView: isLibraryView(raw.libraryView) ? raw.libraryView : 'covers'
	};
}

// A non-negative whole number of words, capped at a sane ceiling; anything
// else means no goal (0).
const MAX_WORD_GOAL = 100_000;
function normaliseWordGoal(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
	return Math.min(Math.floor(raw), MAX_WORD_GOAL);
}

// Both channels default on; only a stored false turns one off. Exported
// for the fan-out, which reads many users' raw preferences in one query.
export function normaliseNotifications(raw: unknown): NotificationMatrix {
	const stored = (raw ?? {}) as Record<string, { inApp?: unknown; email?: unknown }>;
	return Object.fromEntries(
		NOTIFICATION_KINDS.map((kind) => [
			kind,
			{ inApp: stored[kind]?.inApp !== false, email: stored[kind]?.email !== false }
		])
	) as NotificationMatrix;
}

export async function userPreferences(db: Database, userId: string): Promise<UserPreferences> {
	const [row] = await db
		.select({ preferences: users.preferences })
		.from(users)
		.where(eq(users.id, userId));
	return normalise((row?.preferences ?? {}) as Record<string, unknown>);
}

// The story's raw overrides, restricted to the overridable keys so stray
// data in the column cannot leak into other preferences.
export async function storyPreferenceOverrides(
	db: Database,
	storyId: string
): Promise<Record<string, unknown>> {
	const [row] = await db
		.select({ preferences: stories.preferences })
		.from(stories)
		.where(eq(stories.id, storyId));
	const raw = (row?.preferences ?? {}) as Record<string, unknown>;
	return Object.fromEntries(
		STORY_PREFERENCE_KEYS.filter((key) => key in raw).map((key) => [key, raw[key]])
	);
}

// The effective preferences while working in a story: the user's, with the
// story's overrides on top.
export async function storyPreferences(
	db: Database,
	userId: string,
	storyId: string
): Promise<UserPreferences> {
	const [row] = await db
		.select({ preferences: users.preferences })
		.from(users)
		.where(eq(users.id, userId));
	const userRaw = (row?.preferences ?? {}) as Record<string, unknown>;
	const overrides = await storyPreferenceOverrides(db, storyId);
	return normalise({ ...userRaw, ...overrides });
}

export async function savePreferences(
	db: Database,
	userId: string,
	patch: Partial<UserPreferences>
) {
	// A jsonb merge, so unknown preference keys survive.
	await db
		.update(users)
		.set({
			preferences: sql`${users.preferences} || ${JSON.stringify(patch)}::jsonb`
		})
		.where(eq(users.id, userId));
}

// Sets or clears a story's overrides: a value writes the key, null removes
// it so the story falls back to the account setting again.
export async function saveStoryPreferences(
	db: Database,
	storyId: string,
	patch: Partial<Record<StoryPreferenceKey, string | null>>
) {
	// Only the known override keys reach the jsonb patch.
	const filtered = Object.fromEntries(
		STORY_PREFERENCE_KEYS.filter((key) => patch[key] !== undefined).map((key) => [key, patch[key]])
	);
	await db
		.update(stories)
		.set({ preferences: jsonbMergePatch(stories.preferences, filtered) })
		.where(eq(stories.id, storyId));
}

// The library view, saved from the account page or the library's own switch.
// False when the value is not one of the views.
export async function saveLibraryView(
	db: Database,
	userId: string,
	view: unknown
): Promise<boolean> {
	if (!isLibraryView(view)) return false;
	await savePreferences(db, userId, { libraryView: view });
	return true;
}
