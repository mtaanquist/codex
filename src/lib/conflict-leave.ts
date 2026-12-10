import { beforeNavigate } from '$app/navigation';
import { leaveGuard } from './saved-form.svelte';

// For an editor whose save was refused because what it edits changed in
// another window: asks before the writer goes elsewhere, the open item
// switching included. Call it while the component is set up. held says
// whether the editor holds the writer's own version (the refused edits, or
// the edits kept after loading the newer version); the server kept that in
// History when it refused the save.
export function guardConflictLeaving(noun: string, held: () => boolean): void {
	const holdsLeaving = leaveGuard(() => ({ unsaved: held(), saving: false }), {
		askOnSamePath: true,
		question: {
			title: 'Leave your edits in History?',
			body: `This ${noun} was changed in another window, so your edits here were not saved over it. If you leave, they stay in History, where you can restore them.`,
			confirmLabel: 'Leave'
		}
	});
	beforeNavigate((navigation) => {
		holdsLeaving(navigation);
	});
}
