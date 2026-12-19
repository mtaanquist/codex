import { describe, expect, it } from 'vitest';
import {
	flushEditors,
	keptInTrashOnLeave,
	sendHeldEdits,
	unsavedOnLeave,
	type FlushableEditor
} from './scene-actions';

// An editor whose saves succeed after `failures` attempts fail.
function editor(failures = 0, dirty = true) {
	let flushes = 0;
	let pending = dirty;
	const e: FlushableEditor & { flushes: () => number } = {
		async flushSave() {
			flushes++;
			if (pending && flushes > failures) pending = false;
		},
		isDirty: () => pending,
		flushes: () => flushes
	};
	return e;
}

describe('flushEditors', () => {
	it('is true when every pending save lands', async () => {
		const a = editor();
		const b = editor(0, false);
		expect(await flushEditors([a, b])).toBe(true);
		expect(a.isDirty()).toBe(false);
	});

	it('is true with no open editor', async () => {
		expect(await flushEditors([])).toBe(true);
	});

	it('is false when a save still fails, so the caller must not go ahead', async () => {
		const failing = editor(5);
		expect(await flushEditors([editor(), failing])).toBe(false);
		expect(failing.isDirty()).toBe(true);
	});

	it('flushes a still-dirty editor a second time', async () => {
		const late = editor(1);
		expect(await flushEditors([late])).toBe(true);
		expect(late.flushes()).toBe(2);
	});
});

describe('unsavedOnLeave', () => {
	it('counts a dirty editor', () => {
		expect(unsavedOnLeave([editor(0, false), editor()])).toBe(true);
		expect(unsavedOnLeave([editor(0, false)])).toBe(false);
	});

	it('leaves out an editor held on a conflict, whose own guard asks', () => {
		const held = { ...editor(), holdsConflict: () => true };
		expect(unsavedOnLeave([held])).toBe(false);
		expect(unsavedOnLeave([held, editor()])).toBe(true);
	});
});

describe('keptInTrashOnLeave', () => {
	it('holds only when every unsaved editor was refused for the trash', () => {
		const kept = { ...editor(), keptInTrash: () => true };
		expect(keptInTrashOnLeave([editor(0, false), kept])).toBe(true);
		expect(keptInTrashOnLeave([kept, editor()])).toBe(false);
	});
});

describe('sendHeldEdits', () => {
	const held = (sent: boolean) => ({
		...editor(0, false),
		holdsConflict: () => true,
		sendHeld: async () => sent
	});

	it('returns the held editors once their edits are sent', async () => {
		const a = held(true);
		expect(await sendHeldEdits([editor(0, false), a])).toEqual([a]);
	});

	it('is null when a held editor could not send, so keeping a copy is refused', async () => {
		expect(await sendHeldEdits([held(true), held(false)])).toBeNull();
	});
});
