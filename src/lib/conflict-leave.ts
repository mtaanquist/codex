import { beforeNavigate } from '$app/navigation';
import type { Autosave, NotSentReason } from './autosave';
import { leaveGuard, type LeaveQuestion } from './saved-form.svelte';

// What an editor holds of the writer's own version after a save was refused
// because what it edits changed in another window: 'conflict' while the
// writer has not chosen yet, 'kept' once they loaded the newer version and
// their own edits wait to be put back, null when neither.
export type ConflictHolding = 'conflict' | 'kept' | null;

// The leave question for a holding, from whether the edits typed since were
// sent (true) or why not.
export function conflictLeaveQuestion(
	noun: string,
	holding: 'conflict' | 'kept',
	sent: true | NotSentReason
): LeaveQuestion {
	if (sent === true) {
		return holding === 'conflict'
			? {
					title: 'Leave your edits in History?',
					body: `This ${noun} was changed in another window, so your edits here were not saved over it. If you leave, they stay in History, where you can restore them.`,
					confirmLabel: 'Leave'
				}
			: {
					title: 'Leave without putting your edits back?',
					body: `This ${noun} shows the newer version from another window. Your earlier edits from this window stay in History, where you can restore them.`,
					confirmLabel: 'Leave'
				};
	}
	const lead =
		holding === 'conflict'
			? `This ${noun} was changed in another window, and your latest edits here`
			: 'Your latest edits here';
	const why =
		sent === 'refused'
			? 'could not be saved as they are, for example because a text is too long.'
			: sent === 'retry'
				? 'were not saved yet. Wait a moment, then try again.'
				: sent === 'reload'
					? 'were not saved yet, because Codex has been updated and the page needs reloading.'
					: 'could not be sent. Check your connection.';
	return {
		title: 'Leave without your latest edits?',
		body: `${lead} ${why} If you leave now, they are lost. Cancel to stay on the ${noun}.`,
		confirmLabel: 'Leave without them'
	};
}

// Asks before the writer goes elsewhere, the open item switching included,
// while the editor holds their own version. Call it while the component is
// set up. Before asking, the edits typed since the refusal are sent, held or
// not (autosave settle): the server keeps refused versions in History, so
// only edits that could not be sent are lost by leaving.
export function guardConflictLeaving(
	noun: string,
	holding: () => ConflictHolding,
	autosave: Pick<Autosave, 'settle' | 'notSentReason' | 'hasUnsaved'>
): void {
	const holdsLeaving = leaveGuard(() => ({ unsaved: holding() !== null, saving: false }), {
		askOnSamePath: true,
		prepare: async () => {
			const sent = (await autosave.settle()) || autosave.notSentReason();
			// The send was taken and the editor holds nothing of its own now.
			const held = holding();
			return held ? conflictLeaveQuestion(noun, held, sent) : null;
		}
	});
	beforeNavigate((navigation) => {
		// Closing the tab with the edits kept in History and nothing left
		// unsaved loses nothing, so the browser need not ask.
		if (navigation.type === 'leave' && holding() === 'kept' && !autosave.hasUnsaved()) return;
		holdsLeaving(navigation);
	});
}
