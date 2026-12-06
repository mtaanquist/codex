// The scene player's paragraph queue: which paragraph is up, whether it is
// playing, and what the voice must do on each press. Kept apart from any voice
// so it can be tested on its own. A backend (the device's voices now, server
// audio later) only has to speak one paragraph at a time and report back.

export type QueueStatus = 'idle' | 'playing' | 'paused';

export type QueueState = {
	count: number;
	index: number;
	status: QueueStatus;
	// Bumped every time a paragraph starts or speech is cancelled, so a late
	// "finished" or "failed" from a cancelled paragraph is told apart and ignored.
	turn: number;
	// The last paragraph could not be spoken; cleared by the next press.
	failed: boolean;
};

export type QueueEvent =
	| { type: 'play' }
	| { type: 'pause' }
	| { type: 'stop' }
	| { type: 'next' }
	| { type: 'previous' }
	| { type: 'ended'; turn: number }
	| { type: 'failed'; turn: number };

export type QueueEffect =
	| { kind: 'speak'; index: number; turn: number }
	| { kind: 'pause' }
	| { kind: 'resume' }
	| { kind: 'cancel' };

export const initialQueue = (count = 0): QueueState => ({
	count,
	index: 0,
	status: 'idle',
	turn: 0,
	failed: false
});

// Cancels whatever is speaking and starts paragraph `index`.
function speakAt(state: QueueState, index: number): { state: QueueState; effects: QueueEffect[] } {
	const turn = state.turn + 1;
	return {
		state: { ...state, index, status: 'playing', turn, failed: false },
		effects: [{ kind: 'cancel' }, { kind: 'speak', index, turn }]
	};
}

// Moves to `index`: if something is playing or paused it carries on from
// there, otherwise the next play starts there.
function moveTo(state: QueueState, index: number) {
	if (state.status === 'idle') return { state: { ...state, index, failed: false }, effects: [] };
	return speakAt(state, index);
}

export function stepQueue(
	state: QueueState,
	event: QueueEvent
): { state: QueueState; effects: QueueEffect[] } {
	const same = { state, effects: [] as QueueEffect[] };
	switch (event.type) {
		case 'play':
			if (state.count === 0 || state.status === 'playing') return same;
			if (state.status === 'paused') {
				return { state: { ...state, status: 'playing' }, effects: [{ kind: 'resume' }] };
			}
			return speakAt(state, Math.min(state.index, state.count - 1));
		case 'pause':
			if (state.status !== 'playing') return same;
			return { state: { ...state, status: 'paused' }, effects: [{ kind: 'pause' }] };
		case 'stop':
			return {
				state: { ...state, index: 0, status: 'idle', turn: state.turn + 1, failed: false },
				effects: [{ kind: 'cancel' }]
			};
		case 'next':
			if (state.index + 1 >= state.count) return same;
			return moveTo(state, state.index + 1);
		case 'previous':
			// At the first paragraph, previous starts it again.
			return moveTo(state, Math.max(0, state.index - 1));
		case 'ended':
			if (event.turn !== state.turn || state.status === 'idle') return same;
			if (state.index + 1 < state.count) {
				const turn = state.turn + 1;
				const index = state.index + 1;
				return {
					state: { ...state, index, turn },
					effects: [{ kind: 'speak', index, turn }]
				};
			}
			// The last paragraph finished: back to the start, ready to play again.
			return { state: { ...state, index: 0, status: 'idle', turn: state.turn + 1 }, effects: [] };
		case 'failed':
			if (event.turn !== state.turn || state.status === 'idle') return same;
			return {
				state: { ...state, status: 'idle', turn: state.turn + 1, failed: true },
				effects: [{ kind: 'cancel' }]
			};
	}
}

// What the player drives. speak() starts one paragraph and must call exactly
// one of the callbacks when it finishes or fails, unless cancel() came first
// (a late call after cancel is harmless: the queue ignores it).
export interface SpeechBackend {
	speak(text: string, done: { ended: () => void; failed: () => void }): void;
	pause(): void;
	resume(): void;
	cancel(): void;
}

// Ties the queue to a backend. load() takes the paragraphs to read; it is
// called on a play from idle, so each fresh start reads the current text.
export function createSpeechPlayer(opts: {
	backend: SpeechBackend;
	load: () => string[];
	onChange: (state: QueueState) => void;
}) {
	let paragraphs: string[] = [];
	let state = initialQueue();

	function dispatch(event: QueueEvent) {
		if (event.type === 'play' && state.status === 'idle') {
			paragraphs = opts.load();
			state = { ...state, count: paragraphs.length };
			if (state.index >= state.count) state = { ...state, index: 0 };
		}
		const result = stepQueue(state, event);
		state = result.state;
		for (const effect of result.effects) {
			if (effect.kind === 'cancel') opts.backend.cancel();
			else if (effect.kind === 'pause') opts.backend.pause();
			else if (effect.kind === 'resume') opts.backend.resume();
			else {
				const { turn } = effect;
				opts.backend.speak(paragraphs[effect.index], {
					ended: () => dispatch({ type: 'ended', turn }),
					failed: () => dispatch({ type: 'failed', turn })
				});
			}
		}
		opts.onChange(state);
	}

	return {
		get state() {
			return state;
		},
		play: () => dispatch({ type: 'play' }),
		pause: () => dispatch({ type: 'pause' }),
		stop: () => dispatch({ type: 'stop' }),
		next: () => dispatch({ type: 'next' }),
		previous: () => dispatch({ type: 'previous' })
	};
}

export type SpeechPlayer = ReturnType<typeof createSpeechPlayer>;
