import { db } from './db';
import { saveStoryLlmOverride } from './llm/config';
import { ownedStory } from './story-access';

type StoryEvent = { params: { id: string }; locals: App.Locals };

const setEnabled = (enabled: false | null) => async (event: StoryEvent) => {
	const { story } = await ownedStory(event.params.id, event.locals.user!.id);
	await saveStoryLlmOverride(db, story.id, { enabled });
	return { scope: 'assistant-mute' };
};

// The Assistant tab's per-story mute, on the Write, Plan and Review pages (the
// tab stays to un-mute). A story can only subtract; the account master stays
// the kill switch. The gate re-renders on the returned scope.
export const muteActions = {
	muteAssistant: setEnabled(false),
	unmuteAssistant: setEnabled(null)
};
