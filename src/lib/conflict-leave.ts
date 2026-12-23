import { beforeNavigate } from '$app/navigation';
import type { Autosave, NotSentReason } from './autosave';
import type { LocalKeeper } from './local-copies';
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

// What leaving loses besides a held version, for an editor whose page does not
// ask about unsaved text itself.
export type UnsavedOnLeave = {
	local: Pick<LocalKeeper<never>, 'writeNow' | 'kept'>;
	// A queue with no copy on this device (gallery captions).
	other?: () => Pick<Autosave, 'flush' | 'notSentReason' | 'hasUnsaved'> | undefined;
	// Fields in no save yet.
	unfinished?: () => LeaveQuestion | null;
};

// Asks before the writer goes elsewhere, the open item switching included,
// while the editor holds their own version. Call it while the component is
// set up. Before asking, the edits typed since the refusal are sent, held or
// not (autosave settle): the server keeps refused versions in History, so
// only edits that could not be sent are lost by leaving. With `unsaved`, also
// asks when leaving loses text neither sent nor kept on this device.
export function guardConflictLeaving(
	noun: string,
	holding: () => ConflictHolding,
	autosave: Pick<Autosave, 'settle' | 'flush' | 'notSentReason' | 'hasUnsaved' | 'isDirty'>,
	unsaved?: UnsavedOnLeave
): void {
	const loses = () =>
		!!unsaved &&
		(autosave.hasUnsaved() || !!unsaved.other?.()?.hasUnsaved() || !!unsaved.unfinished?.());
	// Closing the tab: with the edits kept in History and nothing left unsaved
	// the browser need not ask, and with no version held the editor's own
	// beforeunload handler answers.
	let closing = false;
	const asks = () => {
		const held = holding();
		if (closing) return held === 'conflict' || (held === 'kept' && autosave.hasUnsaved());
		return held !== null || loses();
	};
	const heldQuestion = async () => {
		if (!holding() && unsaved && autosave.hasUnsaved()) {
			// On the device the text comes back at the next open: no wait for the
			// server. A save on its way has written its copy already.
			if (autosave.isDirty()) unsaved.local.writeNow();
			if (!(await unsaved.local.kept())) {
				await autosave.flush();
				if (!holding() && autosave.hasUnsaved())
					return conflictLeaveQuestion(noun, 'kept', autosave.notSentReason());
			}
		}
		if (!holding()) return null;
		const sent = (await autosave.settle()) || autosave.notSentReason();
		// The send was taken and the editor holds nothing of its own now.
		const held = holding();
		return held ? conflictLeaveQuestion(noun, held, sent) : null;
	};
	const otherQuestion = async () => {
		const other = unsaved?.other?.();
		if (!other?.hasUnsaved()) return null;
		await other.flush();
		return other.hasUnsaved() ? conflictLeaveQuestion(noun, 'kept', other.notSentReason()) : null;
	};
	const holdsLeaving = leaveGuard(() => ({ unsaved: asks(), saving: false }), {
		askOnSamePath: true,
		prepare: async () => {
			const losses = [
				await heldQuestion(),
				await otherQuestion(),
				unsaved?.unfinished?.() ?? null
			].filter((question) => question !== null);
			if (losses.length < 2) return losses[0] ?? null;
			// One yes leaves for all of them, so it names them all.
			return {
				title: 'Leave without your latest edits?',
				body: [...new Set(losses.map((loss) => loss.body))].join(' '),
				confirmLabel: 'Leave without them'
			};
		}
	});
	beforeNavigate((navigation) => {
		closing = navigation.type === 'leave';
		holdsLeaving(navigation);
	});
}
