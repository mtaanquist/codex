import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LeaveQuestion } from './saved-form.svelte';

const hooks = vi.hoisted(() => ({
	navigate: null as ((navigation: { type: string }) => void) | null,
	holdsLeaving: null as ReturnType<typeof vi.fn> | null,
	prepare: null as (() => Promise<LeaveQuestion | null>) | null
}));
vi.mock('$app/navigation', () => ({
	beforeNavigate: (handler: (navigation: { type: string }) => void) => (hooks.navigate = handler)
}));
vi.mock('./saved-form.svelte', () => ({
	leaveGuard: (
		state: () => { unsaved: boolean },
		options: { prepare: () => Promise<LeaveQuestion | null> }
	) => {
		hooks.prepare = options.prepare;
		hooks.holdsLeaving = vi.fn(() => state().unsaved);
		return hooks.holdsLeaving;
	}
}));

import {
	conflictLeaveQuestion,
	guardConflictLeaving,
	type ConflictHolding
} from './conflict-leave';
import type { NotSentReason } from './autosave';

function guard(
	holding: ConflictHolding | (() => ConflictHolding),
	opts: { sent?: boolean; reason?: NotSentReason; unsaved?: boolean } = {}
) {
	guardConflictLeaving('note', typeof holding === 'function' ? holding : () => holding, {
		settle: async () => opts.sent ?? true,
		flush: async () => {},
		notSentReason: () => opts.reason ?? 'offline',
		hasUnsaved: () => opts.unsaved ?? false,
		isDirty: () => opts.unsaved ?? false
	});
}

beforeEach(() => {
	hooks.navigate = null;
	hooks.holdsLeaving = null;
	hooks.prepare = null;
});

describe('conflictLeaveQuestion', () => {
	it('says the edits stay in History while the writer has not chosen', () => {
		const question = conflictLeaveQuestion('note', 'conflict', true);
		expect(question.body).toContain('were not saved over it');
	});

	it('does not claim a refusal once the newer version was loaded and the edits since saved', () => {
		const question = conflictLeaveQuestion('note', 'kept', true);
		expect(question.title).toBe('Leave without putting your edits back?');
		expect(question.body).not.toContain('not saved');
		expect(question.body).toContain('History');
	});

	it('does not blame the connection for edits refused as they are', () => {
		const question = conflictLeaveQuestion('note', 'conflict', 'refused');
		expect(question.body).not.toContain('connection');
		expect(question.body).toContain('too long');
		expect(question.body).toContain('lost');
	});

	it('asks for the connection when the edits could not be sent', () => {
		expect(conflictLeaveQuestion('note', 'kept', 'offline').body).toContain(
			'Check your connection'
		);
	});

	it('asks for a reload when the page is of an older save protocol', () => {
		expect(conflictLeaveQuestion('note', 'kept', 'reload').body).toContain('needs reloading');
	});

	it('uses only plain ASCII', () => {
		for (const holding of ['conflict', 'kept'] as const)
			for (const sent of [true, 'offline', 'retry', 'refused', 'reload'] as const) {
				const { title, body, confirmLabel } = conflictLeaveQuestion('note', holding, sent);
				expect(`${title}${body}${confirmLabel}`).toMatch(/^[\x20-\x7e]*$/);
			}
	});
});

describe('guardConflictLeaving', () => {
	it('lets the tab close without the browser asking when only the kept edits remain', () => {
		guard('kept');
		hooks.navigate!({ type: 'leave' });
		expect(hooks.holdsLeaving).toHaveReturnedWith(false);
	});

	it('still guards closing the tab when edits are unsaved', () => {
		guard('kept', { unsaved: true });
		hooks.navigate!({ type: 'leave' });
		expect(hooks.holdsLeaving).toHaveReturnedWith(true);
	});

	it('still guards closing the tab while the writer has not chosen', () => {
		guard('conflict');
		hooks.navigate!({ type: 'leave' });
		expect(hooks.holdsLeaving).toHaveReturnedWith(true);
	});

	it('picks the question from why the edits were not sent', async () => {
		guard('conflict', { sent: false, reason: 'refused' });
		expect((await hooks.prepare!())?.body).toContain('too long');
	});

	it('asks nothing once sending the edits settled the conflict', async () => {
		let holding: ConflictHolding = 'conflict';
		guard(() => holding);
		holding = null;
		expect(await hooks.prepare!()).toBeNull();
	});

	describe('with unsaved text', () => {
		const queue = (lands: boolean) => {
			let unsaved = true;
			return {
				settle: async () => true,
				flush: vi.fn(async () => void (unsaved = !lands)),
				notSentReason: () => 'offline' as const,
				hasUnsaved: () => unsaved,
				isDirty: () => unsaved
			};
		};
		const local = (kept: boolean) => ({ writeNow: () => 1, kept: async () => kept });

		it('leaves closing the tab to the editor', () => {
			guardConflictLeaving('note', () => null, queue(false), { local: local(true) });
			hooks.navigate!({ type: 'leave' });
			expect(hooks.holdsLeaving).toHaveReturnedWith(false);
		});

		it('goes at once when the text is on the device', async () => {
			const autosave = queue(false);
			guardConflictLeaving('note', () => null, autosave, { local: local(true) });
			expect(await hooks.prepare!()).toBeNull();
			expect(autosave.flush).not.toHaveBeenCalled();
		});

		it('asks only when the text is neither on the device nor sent', async () => {
			guardConflictLeaving('note', () => null, queue(true), { local: local(false) });
			expect(await hooks.prepare!()).toBeNull();
			guardConflictLeaving('note', () => null, queue(false), { local: local(false) });
			expect((await hooks.prepare!())?.body).toContain('they are lost');
		});

		it('names every loss in the one question', async () => {
			guardConflictLeaving('entry', () => 'conflict', queue(true), {
				local: local(true),
				other: () => queue(false),
				unfinished: () => ({ title: '', body: 'Half a detail.', confirmLabel: '' })
			});
			const body = (await hooks.prepare!())?.body;
			expect(body).toContain('stay in History');
			expect(body).toContain('they are lost');
			expect(body).toContain('Half a detail.');
		});

		it('asks about a caption that could not be sent, and about unfinished fields', async () => {
			const unfinished = { title: 'Half', body: '', confirmLabel: 'Leave' };
			guardConflictLeaving('entry', () => null, queue(false), {
				local: local(true),
				other: () => queue(false),
				unfinished: () => unfinished
			});
			const both = (await hooks.prepare!())?.body;
			expect(both).toContain('they are lost');
			guardConflictLeaving('entry', () => null, queue(false), {
				local: local(true),
				other: () => queue(true),
				unfinished: () => unfinished
			});
			expect(await hooks.prepare!()).toBe(unfinished);
		});
	});
});
