import { beforeNavigate } from '$app/navigation';
import { leaveGuard } from './saved-form.svelte';

// For an editor whose save was refused because what it edits changed in
// another window: asks before the writer goes elsewhere, the open item
// switching included. Call it while the component is set up. held says
// whether the editor holds the writer's own version (the refused edits, or
// the edits kept after loading the newer version). send sends the edits
// typed since the refusal, held or not (autosave settle): true when the
// server has them (it keeps refused versions in History), false when they
// could not be sent, and leaving would lose them.
export function guardConflictLeaving(
	noun: string,
	held: () => boolean,
	send: () => Promise<boolean>
): void {
	const holdsLeaving = leaveGuard(() => ({ unsaved: held(), saving: false }), {
		askOnSamePath: true,
		prepare: async () =>
			(await send())
				? {
						title: 'Leave your edits in History?',
						body: `This ${noun} was changed in another window, so your edits here were not saved over it. If you leave, they stay in History, where you can restore them.`,
						confirmLabel: 'Leave'
					}
				: {
						title: 'Leave without your latest edits?',
						body: `This ${noun} was changed in another window, and your latest edits here could not be sent. Check your connection. If you leave now, they are lost. Cancel to stay on the ${noun}.`,
						confirmLabel: 'Leave without them'
					}
	});
	beforeNavigate((navigation) => {
		holdsLeaving(navigation);
	});
}
