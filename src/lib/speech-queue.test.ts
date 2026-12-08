import { afterEach, describe, it, expect, vi } from 'vitest';
import {
	canStop,
	createSpeechPlayer,
	initialPlayer,
	SAVE_WAIT_MS,
	stepPlayer,
	type PlayerEffect,
	type PlayerEvent,
	type PlayerState,
	type SpeechBackend,
	type Voice
} from './speech-queue';

// Folds events through the model. The $turn placeholder in an event stands for
// the model's turn at that moment (an event from the current turn), and
// $old for the turn before it (a late event from a cancelled one). Effects are
// collected in order.
type Scripted =
	| PlayerEvent
	| { type: 'saveDone' | 'saveSlow' | 'paragraphEnded' | 'paragraphFailed'; turn: '$turn' | '$old' }
	| { type: 'loaded'; turn: '$turn'; count: number };

function play(
	start: PlayerState,
	events: Scripted[],
	opts: { resumable?: boolean } = {}
): { state: PlayerState; effects: PlayerEffect[] } {
	let state = start;
	const effects: PlayerEffect[] = [];
	for (const scripted of events) {
		const event = (
			'turn' in scripted && typeof scripted.turn === 'string'
				? { ...scripted, turn: scripted.turn === '$turn' ? state.turn : state.turn - 1 }
				: scripted
		) as PlayerEvent;
		const step = stepPlayer(state, event, opts);
		state = step.state;
		effects.push(...step.effects);
	}
	return { state, effects };
}

const kinds = (effects: PlayerEffect[]) => effects.map((effect) => effect.kind);
const spoken = (effects: PlayerEffect[]) =>
	effects.flatMap((effect) => (effect.kind === 'speak' ? [effect.index] : []));

const device = initialPlayer();
const service = initialPlayer({ voice: 'service' });
// The text read in after a start: three paragraphs.
const loaded3: Scripted = { type: 'loaded', turn: '$turn', count: 3 };
const saved: Scripted = { type: 'saveDone', turn: '$turn' };
const ended: Scripted = { type: 'paragraphEnded', turn: '$turn' };
const failed: Scripted = { type: 'paragraphFailed', turn: '$turn' };
const ev = (type: 'play' | 'pause' | 'stop' | 'next' | 'previous' | 'close'): Scripted => ({
	type
});
const voice = (to: Voice): Scripted => ({ type: 'voiceChanged', voice: to });

describe('stepPlayer: starting and reading', () => {
	it('starts a device voice at once and a service voice after the save', () => {
		const d = play(device, [ev('play')]);
		expect(d.state.status).toBe('starting');
		expect(d.effects).toEqual([{ kind: 'load', voice: 'device', turn: 1 }]);

		const s = play(service, [ev('play')]);
		expect(s.state.status).toBe('saving');
		expect(s.effects).toEqual([{ kind: 'unlock' }, { kind: 'flushSave', turn: 1 }]);
		const after = play(s.state, [saved]);
		expect(after.effects).toEqual([{ kind: 'load', voice: 'service', turn: 1 }]);
		const reading = play(after.state, [loaded3]);
		expect(reading.state).toMatchObject({ status: 'playing', index: 0, count: 3 });
		expect(reading.effects).toEqual([{ kind: 'cancel' }, { kind: 'speak', index: 0, turn: 2 }]);
	});

	it('says so and stays stopped when there is no text', () => {
		const { state, effects } = play(device, [
			ev('play'),
			{ type: 'loaded', turn: '$turn', count: 0 }
		]);
		expect(state).toMatchObject({ status: 'idle', empty: true, count: 0 });
		expect(spoken(effects)).toEqual([]);
		expect(play(state, [ev('play')]).state.empty).toBe(false);
	});

	it('reads each paragraph in turn and rewinds after the last', () => {
		const { state, effects } = play(device, [ev('play'), loaded3, ended, ended]);
		expect(spoken(effects)).toEqual([0, 1, 2]);
		expect(state.index).toBe(2);
		const done = play(state, [ended]);
		expect(done.state).toMatchObject({ status: 'idle', index: 0 });
	});

	it('pauses and resumes in place without a save wait', () => {
		const paused = play(service, [ev('play'), saved, loaded3, ended, ev('pause')]);
		expect(paused.state).toMatchObject({ status: 'paused', index: 1 });
		const resumed = play(paused.state, [ev('play')]);
		expect(resumed.state.status).toBe('playing');
		expect(resumed.effects).toEqual([{ kind: 'resume' }]);
	});

	it('moves on quietly when a paragraph ends just as Pause is pressed', () => {
		const { state, effects } = play(device, [ev('play'), loaded3, ev('pause'), ended]);
		expect(state).toMatchObject({ status: 'paused', index: 1, held: true });
		expect(spoken(effects)).toEqual([0]);
		const again = play(state, [ev('play')]);
		expect(again.effects.at(-1)).toMatchObject({ kind: 'speak', index: 1 });
	});

	it('restarts the paragraph after a pause when the voice cannot resume', () => {
		const opts = { resumable: false };
		const paused = play(device, [ev('play'), loaded3, ended, ev('pause')], opts);
		expect(paused.state).toMatchObject({ status: 'paused', index: 1, held: true });
		expect(paused.effects.at(-1)).toEqual({ kind: 'cancel' });
		const again = play(paused.state, [ev('play')], opts);
		expect(kinds(again.effects)).toEqual(['cancel', 'speak']);
		expect(spoken(again.effects)).toEqual([1]);
	});

	it('stops at a paragraph that fails, and Play starts it again afresh', () => {
		const { state } = play(service, [ev('play'), saved, loaded3, ended, failed]);
		expect(state).toMatchObject({ status: 'failed', index: 1 });
		const again = play(state, [ev('play'), saved, loaded3]);
		expect(again.state).toMatchObject({ status: 'playing', index: 1 });
	});

	it('clamps the start to the text read in when it got shorter', () => {
		const { state } = play(device, [
			ev('play'),
			loaded3,
			ended,
			ended,
			ev('pause'),
			voice('service')
		]);
		expect(state).toMatchObject({ status: 'idle', index: 2 });
		const again = play(state, [ev('play'), saved, { type: 'loaded', turn: '$turn', count: 2 }]);
		expect(again.state).toMatchObject({ index: 1, count: 2, status: 'playing' });
	});
});

describe('stepPlayer: skipping', () => {
	it('skips forward and back while reading, restarting the paragraph', () => {
		const at1 = play(device, [ev('play'), loaded3, ended]).state;
		expect(spoken(play(at1, [ev('next')]).effects)).toEqual([2]);
		expect(spoken(play(at1, [ev('previous')]).effects)).toEqual([0]);
		const at0 = play(at1, [ev('previous')]).state;
		expect(spoken(play(at0, [ev('previous')]).effects)).toEqual([0]);
		const at2 = play(at1, [ev('next')]).state;
		expect(play(at2, [ev('next')]).effects).toEqual([]);
	});

	it('stays paused at the new paragraph when skipping from a pause, and Play starts it', () => {
		const paused = play(device, [ev('play'), loaded3, ev('pause'), ev('next')]);
		expect(paused.state).toMatchObject({ status: 'paused', index: 1, held: true });
		expect(spoken(paused.effects)).toEqual([0]);
		expect(paused.effects.at(-1)).toEqual({ kind: 'cancel' });
		const back = play(paused.state, [ev('previous')]);
		expect(back.state).toMatchObject({ status: 'paused', index: 0 });
		const resumed = play(paused.state, [ev('play')]);
		expect(resumed.state).toMatchObject({ status: 'playing', index: 1 });
		expect(spoken(resumed.effects)).toEqual([1]);
		// A paragraph that ends late from before the skip changes nothing.
		expect(play(paused.state, [{ type: 'paragraphEnded', turn: '$old' }]).state).toBe(paused.state);
	});

	it('only moves the start point while stopped, and does nothing before any text', () => {
		expect(play(device, [ev('next')]).state.index).toBe(0);
		const stopped = play(device, [ev('play'), loaded3, ev('stop'), ev('next'), ev('next')]);
		expect(stopped.state).toMatchObject({ status: 'idle', index: 2 });
		expect(spoken(stopped.effects)).toEqual([0]);
		expect(spoken(play(stopped.state, [ev('play'), loaded3]).effects)).toEqual([2]);
	});

	it('clears a failure when skipping', () => {
		const { state } = play(device, [ev('play'), loaded3, failed, ev('next')]);
		expect(state).toMatchObject({ status: 'idle', index: 1 });
	});
});

describe('stepPlayer: the save wait', () => {
	// #2088: a service voice never asks for a paragraph before the save.
	it('asks for nothing until the save lands', () => {
		const { effects } = play(service, [ev('play'), ev('play')]);
		expect(kinds(effects)).toEqual(['unlock', 'flushSave']);
	});

	// #2110: past the wait the player still waits, and only says so.
	it('keeps waiting past the save wait, and starts once the save lands', () => {
		const slow = play(service, [ev('play'), { type: 'saveSlow', turn: '$turn' }]);
		expect(slow.state).toMatchObject({ status: 'saving', slowSave: true });
		expect(slow.effects.filter((effect) => effect.kind === 'load')).toEqual([]);
		const landed = play(slow.state, [saved, loaded3]);
		expect(landed.state).toMatchObject({ status: 'playing', slowSave: false });
	});

	// #2100: Stop during the wait holds, whenever the save lands.
	it('stays stopped when Stop is pressed during the wait', () => {
		const { state, effects } = play(service, [
			ev('play'),
			ev('stop'),
			{ type: 'saveDone', turn: '$old' },
			{ type: 'saveSlow', turn: '$old' }
		]);
		expect(state).toMatchObject({ status: 'idle', index: 0, slowSave: false });
		expect(spoken(effects)).toEqual([]);
		expect(effects.filter((effect) => effect.kind === 'load')).toEqual([]);
	});

	it('ignores the save of an earlier press after Stop and Play again', () => {
		const { state, effects } = play(service, [
			ev('play'),
			ev('stop'),
			ev('play'),
			{ type: 'saveDone', turn: '$old' }
		]);
		expect(state.status).toBe('saving');
		expect(effects.filter((effect) => effect.kind === 'load')).toEqual([]);
	});

	// #2114: Next and Previous during the wait move where the Play starts.
	it('starts where Next or Previous moved to during the wait', () => {
		const stopped = play(service, [ev('play'), saved, loaded3, ev('stop')]).state;
		const forward = play(stopped, [ev('play'), ev('next'), ev('next'), saved, loaded3]);
		expect(forward.state).toMatchObject({ status: 'playing', index: 2 });
		expect(spoken(forward.effects)).toEqual([2]);

		const back = play(stopped, [
			ev('next'),
			ev('next'),
			ev('play'),
			ev('previous'),
			saved,
			loaded3
		]);
		expect(spoken(back.effects)).toEqual([1]);
	});

	// #2100: resuming from a pause never waits for a save.
	it('resumes from a pause at once', () => {
		const paused = play(service, [ev('play'), saved, loaded3, ev('pause')]).state;
		const { state, effects } = play(paused, [ev('play')]);
		expect(state.status).toBe('playing');
		expect(effects).toEqual([{ kind: 'resume' }]);
	});

	// #2100: a switch to a device voice during the wait still plays, with it.
	it('starts at once with a device voice picked during the wait', () => {
		const { state, effects } = play(service, [
			ev('play'),
			voice('device'),
			loaded3,
			{ type: 'saveDone', turn: '$old' }
		]);
		expect(effects.filter((effect) => effect.kind === 'load')).toEqual([
			{ kind: 'load', voice: 'device', turn: 2 }
		]);
		expect(state).toMatchObject({ status: 'playing', voice: 'device', index: 0 });
	});

	it('ignores Play and Pause during the wait', () => {
		const waiting = play(service, [ev('play')]).state;
		expect(play(waiting, [ev('play')]).state).toBe(waiting);
		expect(play(waiting, [ev('pause')]).state).toBe(waiting);
	});
});

describe('stepPlayer: a freshly opened player', () => {
	// The first Play learns the count from the editor's text, so Next and
	// Previous work during its save wait.
	it('moves the start point during the first save wait', () => {
		const { state, effects } = play(service, [
			{ type: 'play', count: 3 },
			ev('next'),
			ev('next'),
			ev('previous'),
			saved,
			loaded3
		]);
		expect(state).toMatchObject({ status: 'playing', index: 1 });
		expect(spoken(effects)).toEqual([1]);
	});

	it('clamps to the text read in after the save when it got shorter', () => {
		const { state } = play(service, [
			{ type: 'play', count: 3 },
			ev('next'),
			ev('next'),
			saved,
			{ type: 'loaded', turn: '$turn', count: 2 }
		]);
		expect(state).toMatchObject({ status: 'playing', index: 1, count: 2 });
	});

	it('says there is nothing to read without waiting for a save', () => {
		const { state, effects } = play(service, [{ type: 'play', count: 0 }]);
		expect(state).toMatchObject({ status: 'idle', empty: true });
		expect(effects).toEqual([]);
	});

	it('keeps a device voice picked while the service voice was being looked up', () => {
		const opening = initialPlayer({ loading: true });
		const kept = play(opening, [voice('device'), { type: 'serviceVoice', available: true }]);
		expect(kept.state).toMatchObject({ status: 'idle', voice: 'device' });
	});
});

describe('stepPlayer: switching voice', () => {
	it('clears a failure when switching voice', () => {
		const { state } = play(service, [ev('play'), saved, loaded3, failed, voice('device')]);
		expect(state).toMatchObject({ status: 'idle', voice: 'device', index: 0 });
	});

	// #2111: the place is kept, and the next Play uses the new voice.
	it('stops at the current paragraph when switching voice mid-reading', () => {
		const at2 = play(service, [ev('play'), saved, loaded3, ended, ended]).state;
		const switched = play(at2, [voice('device')]);
		expect(switched.state).toMatchObject({ status: 'idle', index: 2, voice: 'device' });
		expect(switched.effects).toEqual([{ kind: 'cancel' }]);
		const again = play(switched.state, [ev('play'), loaded3]);
		expect(again.effects[0]).toMatchObject({ kind: 'load', voice: 'device' });
		expect(spoken(again.effects)).toEqual([2]);
	});

	it('keeps the place when switching voice while paused, the other way too', () => {
		const paused = play(device, [ev('play'), loaded3, ended, ev('pause'), voice('service')]);
		expect(paused.state).toMatchObject({ status: 'idle', index: 1, voice: 'service' });
		const again = play(paused.state, [ev('play'), saved, loaded3]);
		expect(spoken(again.effects)).toEqual([1]);
	});

	it('ignores a late end from the voice switched away from', () => {
		const reading = play(service, [ev('play'), saved, loaded3]).state;
		const { state, effects } = play(reading, [
			voice('device'),
			{ type: 'paragraphEnded', turn: '$old' }
		]);
		expect(state).toMatchObject({ status: 'idle', index: 0 });
		expect(spoken(effects)).toEqual([]);
	});

	it('only records the choice while stopped', () => {
		const { state, effects } = play(device, [voice('service')]);
		expect(state).toMatchObject({ status: 'idle', voice: 'service' });
		expect(effects).toEqual([]);
	});

	it('moves to a device voice when the service voice goes away, leaving the paragraph to fail', () => {
		const reading = play(service, [ev('play'), saved, loaded3]).state;
		const gone = play(reading, [{ type: 'serviceVoice', available: false }]);
		expect(gone.state).toMatchObject({ status: 'playing', voice: 'device' });
		expect(gone.effects).toEqual([]);
		expect(play(gone.state, [failed]).state).toMatchObject({ status: 'failed', voice: 'device' });
	});

	it('has nothing to read with when the lookup on open finds no service voice and the browser has none', () => {
		const opening = initialPlayer({ deviceAvailable: false, loading: true });
		const none = play(opening, [{ type: 'serviceVoice', available: false }]);
		expect(none.state).toMatchObject({ status: 'idle', noVoice: 'none' });
		expect(play(none.state, [ev('play'), { type: 'play', count: 3 }]).state).toBe(none.state);
		const failedLookup = play(opening, [
			{ type: 'serviceVoice', available: false, unreachable: true }
		]);
		expect(failedLookup.state).toMatchObject({ status: 'idle', noVoice: 'unreachable' });
		const found = play(opening, [{ type: 'serviceVoice', available: true }]).state;
		expect(found).toMatchObject({ voice: 'service', noVoice: null });
		const withDevice = initialPlayer({ loading: true });
		expect(
			play(withDevice, [{ type: 'serviceVoice', available: false, unreachable: true }]).state
				.noVoice
		).toBeNull();
	});

	it('reads with a device voice and says so when the lookup on open fails', () => {
		const opening = initialPlayer({ loading: true });
		const failedLookup = play(opening, [
			{ type: 'serviceVoice', available: false, unreachable: true }
		]).state;
		expect(failedLookup).toMatchObject({
			status: 'idle',
			voice: 'device',
			noVoice: null,
			lookupFailed: true
		});
		expect(play(failedLookup, [ev('play')]).state.status).toBe('starting');
		const none = play(opening, [{ type: 'serviceVoice', available: false }]).state;
		expect(none.lookupFailed).toBe(false);
	});

	it('keeps the service voice when it goes away and the browser has no voices', () => {
		const only = initialPlayer({ voice: 'service', deviceAvailable: false });
		expect(play(only, [{ type: 'serviceVoice', available: false }]).state.voice).toBe('service');
	});

	it('ignores Play until the voice lookup on open answers, then starts with what it found', () => {
		const opening = initialPlayer({ loading: true });
		expect(play(opening, [ev('play'), ev('stop')]).state).toBe(opening);
		const found = play(opening, [{ type: 'serviceVoice', available: true }]).state;
		expect(found).toMatchObject({ status: 'idle', voice: 'service' });
		const none = play(opening, [{ type: 'serviceVoice', available: false }]).state;
		expect(none).toMatchObject({ status: 'idle', voice: 'device' });
	});
});

describe('canStop', () => {
	it('offers Stop whenever it would change something', () => {
		expect(canStop(initialPlayer({ loading: true }))).toBe(false);
		expect(canStop(device)).toBe(false);
		expect(canStop(play(service, [ev('play')]).state)).toBe(true);
		expect(canStop(play(device, [ev('play'), loaded3]).state)).toBe(true);
		expect(canStop(play(device, [ev('play'), loaded3, ev('pause')]).state)).toBe(true);
		// Stopped at a paragraph that failed, even the first.
		expect(canStop(play(device, [ev('play'), loaded3, failed]).state)).toBe(true);
		// Stopped with the start moved on: Stop rewinds it.
		const moved = play(device, [ev('play'), loaded3, ev('stop'), ev('next')]).state;
		expect(moved).toMatchObject({ status: 'idle', index: 1 });
		expect(canStop(moved)).toBe(true);
		expect(canStop(play(moved, [ev('stop')]).state)).toBe(false);
		expect(canStop(play(device, [ev('close')]).state)).toBe(false);
	});
});

describe('stepPlayer: Stop, close and late events', () => {
	// Stop wins from every status, and nothing that arrives afterwards from the
	// stopped turn starts anything.
	const statuses: [string, PlayerState][] = [
		['saving', play(service, [ev('play')]).state],
		['slow saving', play(service, [ev('play'), { type: 'saveSlow', turn: '$turn' }]).state],
		['playing', play(device, [ev('play'), loaded3, ended]).state],
		['paused', play(device, [ev('play'), loaded3, ended, ev('pause')]).state],
		['paused, held', play(device, [ev('play'), loaded3, ev('pause'), ended]).state],
		['failed', play(device, [ev('play'), loaded3, ended, failed]).state]
	];
	const late: Scripted[] = [
		{ type: 'saveDone', turn: '$old' },
		{ type: 'saveSlow', turn: '$old' },
		{ type: 'paragraphEnded', turn: '$old' },
		{ type: 'paragraphFailed', turn: '$old' }
	];
	for (const [name, from] of statuses) {
		it(`Stop wins while ${name}`, () => {
			const stopped = play(from, [ev('stop')]);
			expect(stopped.state).toMatchObject({ status: 'idle', index: 0, held: false });
			expect(stopped.effects).toEqual([{ kind: 'cancel' }]);
			for (const event of late) {
				const after = play(stopped.state, [event]);
				expect(after.effects).toEqual([]);
				expect(after.state.status).toBe('idle');
			}
		});

		it(`close ends everything while ${name}`, () => {
			const closed = play(from, [ev('close')]);
			expect(closed.state.status).toBe('closed');
			const after = play(closed.state, [...late, ev('play'), ev('next'), voice('device'), saved]);
			expect(after.state).toBe(closed.state);
			expect(after.effects).toEqual([]);
		});
	}

	it('ignores an end or failure from a skipped paragraph', () => {
		const reading = play(device, [ev('play'), loaded3, ev('next')]).state;
		expect(play(reading, [{ type: 'paragraphEnded', turn: '$old' }]).state).toBe(reading);
		expect(play(reading, [{ type: 'paragraphFailed', turn: '$old' }]).state).toBe(reading);
	});

	// Every ordering of a few presses and late events keeps the model sane:
	// at most one paragraph is ever asked for per turn, nothing is asked for
	// before the text was read in, and a speak always follows a cancel or an
	// end of the paragraph before it.
	it('stays consistent over every short sequence of events', () => {
		const pool: Scripted[] = [
			ev('play'),
			{ type: 'play', count: 3 },
			ev('pause'),
			ev('stop'),
			ev('next'),
			ev('previous'),
			voice('device'),
			voice('service'),
			saved,
			{ type: 'saveDone', turn: '$old' },
			loaded3,
			ended,
			failed,
			{ type: 'paragraphEnded', turn: '$old' }
		];
		const visit = (state: PlayerState, depth: number) => {
			if (depth === 0) return;
			for (const event of pool) {
				const { state: next, effects } = play(state, [event]);
				expect(next.index).toBeGreaterThanOrEqual(0);
				if (next.count > 0) expect(next.index).toBeLessThan(next.count);
				// #2088: the service voice reads the text in only once the save of
				// this very turn has landed.
				for (const effect of effects) {
					if (effect.kind === 'load' && effect.voice === 'service') {
						expect(event).toMatchObject({ type: 'saveDone', turn: '$turn' });
						expect(effect.turn).toBe(state.turn);
					}
				}
				// #2111: a switch of voice mid-reading keeps the place.
				if (
					event.type === 'voiceChanged' &&
					event.voice !== state.voice &&
					(state.status === 'playing' || state.status === 'paused')
				) {
					expect(next.index).toBe(state.index);
				}
				const speaks = effects.filter((effect) => effect.kind === 'speak');
				expect(speaks.length).toBeLessThanOrEqual(1);
				for (const speak of speaks) {
					expect(next.status).toBe('playing');
					expect(speak).toMatchObject({ turn: next.turn, index: next.index });
				}
				if (next.status === 'saving') expect(next.voice).toBe('service');
				if (next.status === 'idle' || next.status === 'failed') expect(next.held).toBe(false);
				visit(next, depth - 1);
			}
		};
		visit(service, 4);
		visit(device, 4);
	});
});

// A backend that records calls and lets the test finish or fail the paragraph
// that is speaking.
function fakeBackend(name: string, log: string[]) {
	let current: { ended: () => void; failed: () => void } | null = null;
	const backend: SpeechBackend = {
		prepare: (paragraphs) => log.push(`${name}:prepare ${paragraphs.length}`),
		speak(text, done) {
			log.push(`${name}:speak ${text}`);
			current = done;
		},
		pause: () => log.push(`${name}:pause`),
		resume: () => log.push(`${name}:resume`),
		cancel: () => log.push(`${name}:cancel`)
	};
	return { backend, finish: () => current?.ended(), last: () => current };
}

function setup(opts: { text?: string[]; voice?: Voice } = {}) {
	const log: string[] = [];
	const service = fakeBackend('service', log);
	const device = fakeBackend('device', log);
	let release: () => void = () => {};
	const seen: PlayerState[] = [];
	const player = createSpeechPlayer({
		initial: initialPlayer({ voice: opts.voice ?? 'service' }),
		backendFor: (voice) => (voice === 'service' ? service.backend : device.backend),
		load: () => opts.text ?? ['One.', 'Two.', 'Three.'],
		saveFirst: () => {
			log.push('save');
			return new Promise<void>((resolve) => (release = resolve));
		},
		unlock: () => log.push('unlock'),
		onChange: (state) => seen.push(state)
	});
	return { log, service, device, player, seen, release: () => release() };
}

describe('createSpeechPlayer', () => {
	afterEach(() => vi.useRealTimers());

	it('waits for the save, then reads the text in and starts', async () => {
		const t = setup();
		t.player.play();
		expect(t.log).toEqual(['unlock', 'save']);
		expect(t.player.state.status).toBe('saving');
		t.release();
		await Promise.resolve();
		expect(t.log.slice(2)).toEqual(['service:prepare 3', 'service:cancel', 'service:speak One.']);
		t.service.finish();
		expect(t.log.at(-1)).toBe('service:speak Two.');
		expect(t.player.state).toMatchObject({ status: 'playing', index: 1 });
	});

	it('says the save is slow after the wait, and does not start until it lands', async () => {
		vi.useFakeTimers();
		const t = setup();
		t.player.play();
		vi.advanceTimersByTime(SAVE_WAIT_MS);
		expect(t.player.state).toMatchObject({ status: 'saving', slowSave: true });
		expect(t.log.some((line) => line.includes('speak'))).toBe(false);
		t.release();
		await vi.runAllTimersAsync();
		expect(t.player.state).toMatchObject({ status: 'playing', slowSave: false });
	});

	it('starts nothing when Stop came before the save landed', async () => {
		vi.useFakeTimers();
		const t = setup();
		t.player.play();
		t.player.stop();
		t.release();
		await vi.runAllTimersAsync();
		expect(t.player.state).toMatchObject({ status: 'idle', slowSave: false });
		expect(t.log.some((line) => line.includes('speak'))).toBe(false);
	});

	it('hands over to the device voice at the same paragraph', async () => {
		const t = setup();
		t.player.play();
		t.release();
		await Promise.resolve();
		t.service.finish();
		t.player.dispatch({ type: 'voiceChanged', voice: 'device' });
		expect(t.log.at(-1)).toBe('service:cancel');
		expect(t.player.state).toMatchObject({ status: 'idle', index: 1 });
		t.player.play();
		expect(t.log.slice(-3)).toEqual(['device:prepare 3', 'device:cancel', 'device:speak Two.']);
	});

	it('reads the text afresh on each start, not in the middle', () => {
		let text = ['First.', 'Second.'];
		const log: string[] = [];
		const device = fakeBackend('device', log);
		const player = createSpeechPlayer({
			initial: initialPlayer(),
			backendFor: () => device.backend,
			load: () => text,
			onChange: () => {}
		});
		player.play();
		text = ['Changed.', 'Later.'];
		device.finish();
		expect(log.filter((line) => line.includes('speak'))).toEqual([
			'device:speak First.',
			'device:speak Second.'
		]);
		player.stop();
		player.play();
		expect(log.at(-1)).toBe('device:speak Changed.');
	});

	it('steps events raised while effects run in order, and reports once settled', () => {
		const seen: string[] = [];
		const quick: SpeechBackend = {
			// Ends every paragraph at once, inside speak itself.
			speak: (_text, done) => done.ended(),
			pause: () => {},
			resume: () => {},
			cancel: () => {}
		};
		const player = createSpeechPlayer({
			initial: initialPlayer(),
			backendFor: () => quick,
			load: () => ['A', 'B'],
			onChange: (state) => seen.push(`${state.status} ${state.index}`)
		});
		player.play();
		expect(seen).toEqual(['idle 0']);
	});

	it('ignores a late end from a skipped paragraph', () => {
		const t = setup({ voice: 'device' });
		t.player.play();
		const first = t.device.last()!;
		t.player.next();
		first.ended();
		expect(t.player.state.index).toBe(1);
	});

	it('lets Next move the start during the first save wait after opening', async () => {
		const t = setup();
		t.player.play();
		t.player.next();
		expect(t.player.state).toMatchObject({ status: 'saving', index: 1, count: 3 });
		t.release();
		await Promise.resolve();
		expect(t.log.at(-1)).toBe('service:speak Two.');
	});

	it('turns a backend that throws into a failure, and still reports it', () => {
		const seen: string[] = [];
		const broken: SpeechBackend = {
			speak: () => {
				throw new Error('no voice');
			},
			pause: () => {},
			resume: () => {},
			cancel: () => {}
		};
		const player = createSpeechPlayer({
			initial: initialPlayer(),
			backendFor: () => broken,
			load: () => ['A'],
			onChange: (state) => seen.push(state.status)
		});
		player.play();
		expect(player.state.status).toBe('failed');
		expect(seen).toEqual(['failed']);
		player.play();
		expect(seen).toEqual(['failed', 'failed']);
	});

	it('runs nothing after close', async () => {
		const t = setup();
		t.player.play();
		t.player.close();
		t.release();
		await Promise.resolve();
		expect(t.player.state.status).toBe('closed');
		expect(t.log.some((line) => line.includes('speak'))).toBe(false);
	});
});
