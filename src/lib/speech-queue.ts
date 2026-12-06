// The scene player's paragraph queue: which paragraph is up, whether it is
// playing, and what the voice must do on each press. Kept apart from any voice
// so it can be tested on its own. A backend (the device's voices, or a
// service voice through the server) only has to speak one paragraph at a time
// and report back.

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
	// Paused with nothing held by the voice (a paragraph ended during the
	// pause, or the voice cannot resume): Play starts paragraph `index` afresh.
	held: boolean;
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
	failed: false,
	held: false
});

// Cancels whatever is speaking and starts paragraph `index`.
function speakAt(state: QueueState, index: number): { state: QueueState; effects: QueueEffect[] } {
	const turn = state.turn + 1;
	return {
		state: { ...state, index, status: 'playing', turn, failed: false, held: false },
		effects: [{ kind: 'cancel' }, { kind: 'speak', index, turn }]
	};
}

// Moves to `index`: if something is playing or paused it carries on from
// there, otherwise the next play starts there.
function moveTo(state: QueueState, index: number) {
	if (state.status === 'idle') return { state: { ...state, index, failed: false }, effects: [] };
	return speakAt(state, index);
}

// resumable is false for a voice whose pause throws the paragraph away (Chrome
// on Android): Pause then cancels, and Play starts the paragraph again.
export function stepQueue(
	state: QueueState,
	event: QueueEvent,
	{ resumable = true }: { resumable?: boolean } = {}
): { state: QueueState; effects: QueueEffect[] } {
	const same = { state, effects: [] as QueueEffect[] };
	switch (event.type) {
		case 'play':
			if (state.count === 0 || state.status === 'playing') return same;
			if (state.status === 'paused' && state.held) return speakAt(state, state.index);
			if (state.status === 'paused') {
				return { state: { ...state, status: 'playing' }, effects: [{ kind: 'resume' }] };
			}
			return speakAt(state, Math.min(state.index, state.count - 1));
		case 'pause':
			if (state.status !== 'playing') return same;
			if (!resumable) {
				return {
					state: { ...state, status: 'paused', held: true, turn: state.turn + 1 },
					effects: [{ kind: 'cancel' }]
				};
			}
			return { state: { ...state, status: 'paused' }, effects: [{ kind: 'pause' }] };
		case 'stop':
			return {
				state: {
					...state,
					index: 0,
					status: 'idle',
					turn: state.turn + 1,
					failed: false,
					held: false
				},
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
				// Ended just as Pause was pressed: move on, but stay quiet.
				if (state.status === 'paused') {
					return { state: { ...state, index, turn, held: true }, effects: [] };
				}
				return {
					state: { ...state, index, turn },
					effects: [{ kind: 'speak', index, turn }]
				};
			}
			// The last paragraph finished: back to the start, ready to play again.
			return {
				state: { ...state, index: 0, status: 'idle', turn: state.turn + 1, held: false },
				effects: []
			};
		case 'failed':
			if (event.turn !== state.turn || state.status === 'idle') return same;
			return {
				state: { ...state, status: 'idle', turn: state.turn + 1, failed: true, held: false },
				effects: [{ kind: 'cancel' }]
			};
	}
}

// What the player drives. speak() starts one paragraph and must call exactly
// one of the callbacks when it finishes or fails, unless cancel() came first
// (a late call after cancel is harmless: the queue ignores it).
export interface SpeechBackend {
	// False when pause() cannot be resumed from (see stepQueue).
	readonly resumable?: boolean;
	// Handed the paragraphs each time they are loaded, before the first speak.
	prepare?(paragraphs: string[]): void;
	// index is the paragraph's place in what prepare() was handed.
	speak(text: string, done: { ended: () => void; failed: () => void }, index: number): void;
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
			opts.backend.prepare?.(paragraphs);
			state = { ...state, count: paragraphs.length };
			if (state.index >= state.count) state = { ...state, index: 0 };
		}
		const result = stepQueue(state, event, { resumable: opts.backend.resumable ?? true });
		state = result.state;
		for (const effect of result.effects) {
			if (effect.kind === 'cancel') opts.backend.cancel();
			else if (effect.kind === 'pause') opts.backend.pause();
			else if (effect.kind === 'resume') opts.backend.resume();
			else {
				const { turn } = effect;
				opts.backend.speak(
					paragraphs[effect.index],
					{
						ended: () => dispatch({ type: 'ended', turn }),
						failed: () => dispatch({ type: 'failed', turn })
					},
					effect.index
				);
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
