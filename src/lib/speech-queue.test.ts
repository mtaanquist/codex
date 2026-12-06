import { describe, it, expect } from 'vitest';
import {
	createSpeechPlayer,
	initialQueue,
	stepQueue,
	type QueueState,
	type SpeechBackend
} from './speech-queue';

describe('stepQueue', () => {
	const playing = (index: number, count = 3): QueueState => ({
		...initialQueue(count),
		index,
		status: 'playing',
		turn: 5
	});

	it('starts at the current paragraph on play, and does nothing with no text', () => {
		expect(stepQueue(initialQueue(0), { type: 'play' }).effects).toEqual([]);
		const { state, effects } = stepQueue(initialQueue(3), { type: 'play' });
		expect(state.status).toBe('playing');
		expect(effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 0, turn: 1 }]);
	});

	it('pauses and resumes in place', () => {
		const paused = stepQueue(playing(1), { type: 'pause' });
		expect(paused.state).toMatchObject({ status: 'paused', index: 1 });
		expect(paused.effects).toEqual([{ kind: 'pause' }]);
		const resumed = stepQueue(paused.state, { type: 'play' });
		expect(resumed.state).toMatchObject({ status: 'playing', index: 1 });
		expect(resumed.effects).toEqual([{ kind: 'resume' }]);
	});

	it('moves on to the next paragraph when one ends, and stops after the last', () => {
		const next = stepQueue(playing(0), { type: 'ended', turn: 5 });
		expect(next.state).toMatchObject({ index: 1, turn: 6, status: 'playing' });
		expect(next.effects).toEqual([{ kind: 'speak', index: 1, turn: 6 }]);
		const done = stepQueue(playing(2), { type: 'ended', turn: 5 });
		expect(done.state).toMatchObject({ index: 0, status: 'idle' });
		expect(done.effects).toEqual([]);
	});

	it('ignores an end or failure from a paragraph that was cancelled', () => {
		const state = playing(1);
		expect(stepQueue(state, { type: 'ended', turn: 4 }).state).toBe(state);
		expect(stepQueue(state, { type: 'failed', turn: 4 }).state).toBe(state);
		const stopped = stepQueue(state, { type: 'stop' }).state;
		expect(stepQueue(stopped, { type: 'ended', turn: 5 }).state).toBe(stopped);
	});

	it('skips forward and back while playing, restarting the paragraph', () => {
		const forward = stepQueue(playing(1), { type: 'next' });
		expect(forward.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 2, turn: 6 }]);
		expect(stepQueue(playing(2), { type: 'next' }).effects).toEqual([]);
		const back = stepQueue(playing(1), { type: 'previous' });
		expect(back.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 0, turn: 6 }]);
		const again = stepQueue(playing(0), { type: 'previous' });
		expect(again.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 0, turn: 6 }]);
	});

	it('carries on playing when skipping from a pause', () => {
		const paused = { ...playing(0), status: 'paused' as const };
		const { state, effects } = stepQueue(paused, { type: 'next' });
		expect(state.status).toBe('playing');
		expect(effects.at(-1)).toEqual({ kind: 'speak', index: 1, turn: 6 });
	});

	it('only moves the start point when skipping while stopped', () => {
		const { state, effects } = stepQueue(initialQueue(3), { type: 'next' });
		expect(state).toMatchObject({ index: 1, status: 'idle' });
		expect(effects).toEqual([]);
	});

	it('stops and rewinds on stop', () => {
		const { state, effects } = stepQueue(playing(2), { type: 'stop' });
		expect(state).toMatchObject({ index: 0, status: 'idle' });
		expect(effects).toEqual([{ kind: 'cancel' }]);
	});

	it('moves on quietly when a paragraph ends just as Pause is pressed', () => {
		const paused = stepQueue(playing(0), { type: 'pause' }).state;
		const ended = stepQueue(paused, { type: 'ended', turn: 5 });
		expect(ended.effects).toEqual([]);
		expect(ended.state).toMatchObject({ status: 'paused', index: 1, held: true });
		const played = stepQueue(ended.state, { type: 'play' });
		expect(played.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 1, turn: 7 }]);
	});

	it('restarts the paragraph after a pause when the voice cannot resume', () => {
		const paused = stepQueue(playing(1), { type: 'pause' }, { resumable: false });
		expect(paused.effects).toEqual([{ kind: 'cancel' }]);
		expect(paused.state).toMatchObject({ status: 'paused', index: 1, held: true });
		const played = stepQueue(paused.state, { type: 'play' }, { resumable: false });
		expect(played.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 1, turn: 7 }]);
	});

	it('stops with a failure flag when a paragraph cannot be spoken', () => {
		const { state } = stepQueue(playing(1), { type: 'failed', turn: 5 });
		expect(state).toMatchObject({ status: 'idle', failed: true, index: 1 });
		expect(stepQueue(state, { type: 'play' }).state.failed).toBe(false);
	});
});

// A backend that records calls and lets the test finish or fail the paragraph
// that is speaking.
function fakeBackend() {
	const spoken: string[] = [];
	const calls: string[] = [];
	let current: { ended: () => void; failed: () => void } | null = null;
	const backend: SpeechBackend = {
		speak(text, done) {
			spoken.push(text);
			calls.push('speak');
			current = done;
		},
		pause: () => calls.push('pause'),
		resume: () => calls.push('resume'),
		cancel: () => calls.push('cancel')
	};
	return {
		backend,
		spoken,
		calls,
		finish: () => current?.ended(),
		fail: () => current?.failed(),
		lastDone: () => current
	};
}

describe('createSpeechPlayer', () => {
	it('reads every paragraph in turn, one utterance each', () => {
		const fake = fakeBackend();
		const player = createSpeechPlayer({
			backend: fake.backend,
			load: () => ['One.', 'Two.', 'Three.'],
			onChange: () => {}
		});
		player.play();
		fake.finish();
		fake.finish();
		expect(fake.spoken).toEqual(['One.', 'Two.', 'Three.']);
		fake.finish();
		expect(player.state).toMatchObject({ status: 'idle', index: 0, count: 3 });
	});

	it('reads the text afresh on each start, not in the middle', () => {
		const fake = fakeBackend();
		let text = ['First.', 'Second.'];
		const player = createSpeechPlayer({
			backend: fake.backend,
			load: () => text,
			onChange: () => {}
		});
		player.play();
		text = ['Changed.', 'Later.'];
		fake.finish();
		expect(fake.spoken).toEqual(['First.', 'Second.']);
		player.stop();
		player.play();
		expect(fake.spoken.at(-1)).toBe('Changed.');
	});

	it('ignores a late end from a skipped paragraph', () => {
		const fake = fakeBackend();
		const player = createSpeechPlayer({
			backend: fake.backend,
			load: () => ['A', 'B', 'C'],
			onChange: () => {}
		});
		player.play();
		const first = fake.lastDone()!;
		player.next();
		first.ended();
		expect(player.state.index).toBe(1);
		expect(fake.spoken).toEqual(['A', 'B']);
	});

	it('reports each change', () => {
		const fake = fakeBackend();
		const seen: string[] = [];
		const player = createSpeechPlayer({
			backend: fake.backend,
			load: () => ['A'],
			onChange: (state) => seen.push(state.status)
		});
		player.play();
		player.pause();
		player.play();
		player.stop();
		expect(seen).toEqual(['playing', 'paused', 'playing', 'idle']);
		expect(fake.calls).toEqual(['cancel', 'speak', 'pause', 'resume', 'cancel']);
	});
});
