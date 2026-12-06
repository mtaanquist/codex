// Cross-surface state for the narrate prompt in Write: a chapter's row menu
// and the command palette ask for it, and the story page renders NarrateModal
// with the chapter's name.

export const narrateModal = $state<{ open: boolean; chapterId: string | null }>({
	open: false,
	chapterId: null
});

// A chapter id narrates that chapter; null narrates the whole story.
export function openNarrate(chapterId: string | null): void {
	narrateModal.chapterId = chapterId;
	narrateModal.open = true;
}

export function closeNarrate(): void {
	narrateModal.open = false;
}
