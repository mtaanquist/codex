// The scene player's state model: everything the player's controls touch, as
// one pure step function over events. The component only dispatches events
// (presses, the save landing, a paragraph ending) and runs the effects the
// step asks for, so every rule about what a press does lives here and is
// tested here. A backend (the device's voices, or a service voice through the
// server) only has to speak one paragraph at a time and report back.
//
// The rules, in short:
// - Play from stopped (idle or failed) is a fresh start: with a service voice
//   it first waits for the editor's pending save, since the service reads the
//   saved scene, then reads the text in and starts at the current paragraph.
//   A device voice starts at once. Play while paused resumes and never waits.
// - The save wait does not run out: past SAVE_WAIT_MS the player only says it
//   is still waiting, so a paragraph is never asked for before the save that
//   holds it has landed. Stop cancels the wait.
// - Next and Previous move the current paragraph. While playing they carry on
//   from there; while paused they stay paused there, and Play starts that
//   paragraph; while stopped or waiting for the save they only move where the
//   next start begins.
// - Stop always wins: it cancels whatever is speaking or waiting and rewinds
//   to the first paragraph. It is offered whenever it would change something
//   (see canStop).
// - With no service voice found on open and no voices in the browser, there
//   is nothing to read with: Play does nothing (noVoice). When the lookup on
//   open failed but the browser has voices, a device voice reads and the
//   player says the voice settings could not be reached (lookupFailed).
// - A switch between the service voice and a device voice while reading or
//   paused stops at the current paragraph (the two cannot hand over midway);
//   the next Play starts that paragraph with the new voice. During the save
//   wait, a switch to a device voice starts at once, since a device voice
//   reads the editor's text and needs no save. A change from one device voice
//   to another is not a switch here: the device backend uses it from the next
//   paragraph.
// - Every start, cancel and stop bumps `turn`; an event that carries an older
//   turn (a late save, a paragraph that ended after a skip) is ignored.

export type Voice = 'service' | 'device';

// loading: the service voice is being looked up on open; Play does nothing
// until the lookup answers.
// saving: Play is waiting for the editor's pending save.
// starting: reading the text in for a fresh start (within one dispatch).
// failed: stopped at a paragraph that could not be spoken.
export type PlayerStatus =
	'loading' | 'idle' | 'saving' | 'starting' | 'playing' | 'paused' | 'failed' | 'closed';

export type PlayerState = {
	status: PlayerStatus;
	// The paragraph being read, or where the next start begins.
	index: number;
	// Paragraphs in the text as last read in; 0 before the first start.
	count: number;
	turn: number;
	// The voice the next start uses (and the current reading uses).
	voice: Voice;
	// Whether this browser can read with its own voices. Without them a
	// service voice that goes away is still the only choice.
	deviceAvailable: boolean;
	// Paused with nothing held by the voice (a paragraph ended during the
	// pause, or the voice cannot resume): Play starts paragraph `index` afresh.
	held: boolean;
	// The last start found no text to read.
	empty: boolean;
	// The save Play waits for has taken longer than SAVE_WAIT_MS.
	slowSave: boolean;
	// The writer picked a voice in the player, so the lookup on open does not
	// replace it with the service voice.
	voicePicked: boolean;
	// The lookup on open found no service voice and the browser has no voices
	// of its own, so there is nothing to read with: 'unreachable' when the
	// lookup failed, 'none' when it found none.
	noVoice: 'unreachable' | 'none' | null;
	// The lookup on open failed, so any service voice is left out.
	lookupFailed: boolean;
};

export type PlayerEvent =
	// count: paragraphs in the editor's text now, so Next and Previous work
	// during the save wait on the first Play; the text is read in again once
	// the save lands.
	| { type: 'play'; count?: number }
	| { type: 'pause' }
	| { type: 'stop' }
	| { type: 'next' }
	| { type: 'previous' }
	| { type: 'close' }
	| { type: 'voiceChanged'; voice: Voice }
	// The service voice lookup: on open, or a later refresh after a refusal.
	// unreachable: the lookup failed (the server could not be reached).
	| { type: 'serviceVoice'; available: boolean; unreachable?: boolean }
	| { type: 'saveDone'; turn: number }
	| { type: 'saveSlow'; turn: number }
	| { type: 'loaded'; turn: number; count: number }
	| { type: 'paragraphEnded'; turn: number }
	| { type: 'paragraphFailed'; turn: number };

export type PlayerEffect =
	// Let the audio element play later chunks (must run inside the press).
	| { kind: 'unlock' }
	// Land the editor's pending save, then send saveDone; saveSlow after
	// SAVE_WAIT_MS if it has not landed by then.
	| { kind: 'flushSave'; turn: number }
	// Read the text in, hand it to the voice's backend, then send loaded.
	| { kind: 'load'; voice: Voice; turn: number }
	| { kind: 'speak'; index: number; turn: number }
	| { kind: 'pause' }
	| { kind: 'resume' }
	| { kind: 'cancel' };

export type Step = { state: PlayerState; effects: PlayerEffect[] };

export const SAVE_WAIT_MS = 5000;

export function initialPlayer({
	voice = 'device',
	deviceAvailable = true,
	loading = false
}: { voice?: Voice; deviceAvailable?: boolean; loading?: boolean } = {}): PlayerState {
	return {
		status: loading ? 'loading' : 'idle',
		index: 0,
		count: 0,
		turn: 0,
		voice,
		deviceAvailable,
		held: false,
		empty: false,
		slowSave: false,
		voicePicked: false,
		noVoice: null,
		lookupFailed: false
	};
}

const reading = (state: PlayerState) => state.status === 'playing' || state.status === 'paused';
const stopped = (state: PlayerState) => state.status === 'idle' || state.status === 'failed';
const waiting = (state: PlayerState) => state.status === 'saving' || state.status === 'starting';

// Cancels whatever is speaking and starts paragraph `index`.
function speakAt(state: PlayerState, index: number): Step {
	const turn = state.turn + 1;
	return {
		state: { ...state, index, status: 'playing', turn, held: false },
		effects: [{ kind: 'cancel' }, { kind: 'speak', index, turn }]
	};
}

// A fresh start with the chosen voice: the service voice waits for the save
// first, a device voice reads the text in at once.
function begin(state: PlayerState): Step {
	const turn = state.turn + 1;
	const next = { ...state, turn, held: false, empty: false, slowSave: false };
	if (state.voice === 'service') {
		return {
			state: { ...next, status: 'saving' },
			effects: [{ kind: 'unlock' }, { kind: 'flushSave', turn }]
		};
	}
	return {
		state: { ...next, status: 'starting' },
		effects: [{ kind: 'load', voice: state.voice, turn }]
	};
}

// Whether Stop would change anything: it ends a reading or a wait, clears a
// failure, or rewinds a start point moved past the first paragraph.
export function canStop(state: PlayerState): boolean {
	if (state.status === 'idle') return state.index > 0;
	return state.status !== 'loading' && state.status !== 'closed';
}

function moveTo(state: PlayerState, index: number): Step {
	if (state.status === 'paused') {
		// Stays paused there: whatever the voice held is let go, so Play starts
		// the new paragraph.
		return {
			state: { ...state, index, turn: state.turn + 1, held: true },
			effects: [{ kind: 'cancel' }]
		};
	}
	if (reading(state)) return speakAt(state, index);
	if (waiting(state)) return { state: { ...state, index }, effects: [] };
	return { state: { ...state, index, status: 'idle' }, effects: [] };
}

// resumable is false for a voice whose pause throws the paragraph away (Chrome
// on Android): Pause then cancels, and Play starts the paragraph again.
export function stepPlayer(
	state: PlayerState,
	event: PlayerEvent,
	{ resumable = true }: { resumable?: boolean } = {}
): Step {
	const same: Step = { state, effects: [] };
	if (state.status === 'closed') return same;
	switch (event.type) {
		case 'play':
			if (state.noVoice) return same;
			if (stopped(state)) {
				if (event.count === undefined) return begin(state);
				if (event.count === 0) {
					return {
						state: { ...state, status: 'idle', count: 0, index: 0, empty: true },
						effects: []
					};
				}
				const index = Math.min(state.index, event.count - 1);
				return begin({ ...state, count: event.count, index });
			}
			if (state.status === 'paused') {
				if (state.held) return speakAt(state, state.index);
				return { state: { ...state, status: 'playing' }, effects: [{ kind: 'resume' }] };
			}
			return same;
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
			if (state.status === 'loading') return same;
			return {
				state: {
					...state,
					index: 0,
					status: 'idle',
					turn: state.turn + 1,
					held: false,
					slowSave: false
				},
				effects: [{ kind: 'cancel' }]
			};
		case 'next':
			if (state.index + 1 >= state.count) return same;
			return moveTo(state, state.index + 1);
		case 'previous':
			// At the first paragraph, previous starts it again.
			if (state.count === 0) return same;
			return moveTo(state, Math.max(0, state.index - 1));
		case 'close':
			return {
				state: { ...state, status: 'closed', turn: state.turn + 1 },
				effects: [{ kind: 'cancel' }]
			};
		case 'voiceChanged':
			if (event.voice === state.voice) {
				return state.voicePicked ? same : { state: { ...state, voicePicked: true }, effects: [] };
			}
			state = { ...state, voicePicked: true };
			if (reading(state)) {
				return {
					state: {
						...state,
						voice: event.voice,
						status: 'idle',
						turn: state.turn + 1,
						held: false
					},
					effects: [{ kind: 'cancel' }]
				};
			}
			if (waiting(state)) return begin({ ...state, voice: event.voice });
			// A failure belongs to the voice switched away from.
			return {
				state: {
					...state,
					voice: event.voice,
					status: state.status === 'failed' ? 'idle' : state.status
				},
				effects: []
			};
		case 'serviceVoice':
			if (state.status === 'loading') {
				return {
					state: {
						...state,
						status: 'idle',
						voice: event.available && !state.voicePicked ? 'service' : state.voice,
						noVoice:
							event.available || state.deviceAvailable
								? null
								: event.unreachable
									? 'unreachable'
									: 'none',
						lookupFailed: !event.available && !!event.unreachable
					},
					effects: []
				};
			}
			// The service voice went away: the next start uses a device voice. A
			// paragraph underway fails by itself and says why.
			if (!event.available && state.voice === 'service' && state.deviceAvailable) {
				return { state: { ...state, voice: 'device' }, effects: [] };
			}
			return same;
		case 'saveDone':
			if (state.status !== 'saving' || event.turn !== state.turn) return same;
			return {
				state: { ...state, status: 'starting', slowSave: false },
				effects: [{ kind: 'load', voice: state.voice, turn: state.turn }]
			};
		case 'saveSlow':
			if (state.status !== 'saving' || event.turn !== state.turn) return same;
			return { state: { ...state, slowSave: true }, effects: [] };
		case 'loaded':
			if (state.status !== 'starting' || event.turn !== state.turn) return same;
			if (event.count === 0) {
				return {
					state: { ...state, status: 'idle', count: 0, index: 0, empty: true },
					effects: []
				};
			}
			return speakAt({ ...state, count: event.count }, Math.min(state.index, event.count - 1));
		case 'paragraphEnded': {
			if (event.turn !== state.turn || !reading(state)) return same;
			const turn = state.turn + 1;
			const index = state.index + 1;
			if (index < state.count) {
				// Ended just as Pause was pressed: move on, but stay quiet.
				if (state.status === 'paused') {
					return { state: { ...state, index, turn, held: true }, effects: [] };
				}
				return { state: { ...state, index, turn }, effects: [{ kind: 'speak', index, turn }] };
			}
			// The last paragraph finished: back to the start, ready to play again.
			return { state: { ...state, index: 0, status: 'idle', turn, held: false }, effects: [] };
		}
		case 'paragraphFailed':
			// Also while starting: the backend threw on being handed the text.
			if (event.turn !== state.turn) return same;
			if (!reading(state) && state.status !== 'starting') return same;
			return {
				state: { ...state, status: 'failed', turn: state.turn + 1, held: false },
				effects: [{ kind: 'cancel' }]
			};
	}
}

// What the player drives. speak() starts one paragraph and must call exactly
// one of the callbacks when it finishes or fails, unless cancel() came first
// (a late call after cancel is harmless: the model ignores it).
export interface SpeechBackend {
	// False when pause() cannot be resumed from (see stepPlayer).
	readonly resumable?: boolean;
	// Handed the paragraphs on each fresh start, before the first speak.
	prepare?(paragraphs: string[]): void;
	// index is the paragraph's place in what prepare() was handed.
	speak(text: string, done: { ended: () => void; failed: () => void }, index: number): void;
	pause(): void;
	resume(): void;
	cancel(): void;
}

// Runs the model: steps it on each event and carries out its effects. Events
// raised while effects run (a backend that finishes at once, the text read
// in) are queued and stepped in order, and onChange sees the state once each
// dispatch has settled.
export function createSpeechPlayer(opts: {
	initial: PlayerState;
	backendFor: (voice: Voice) => SpeechBackend;
	// The paragraphs to read, from the editor's text as it stands now.
	load: () => string[];
	// Lands the editor's pending save; resolves once it has (or failed).
	saveFirst?: () => Promise<void>;
	unlock?: () => void;
	onChange: (state: PlayerState) => void;
}) {
	let state = opts.initial;
	let paragraphs: string[] = [];
	// The backend of the reading underway, fixed at each start.
	let active = opts.backendFor(state.voice);
	let slowTimer: ReturnType<typeof setTimeout> | undefined;
	const pending: PlayerEvent[] = [];
	let running = false;

	function run(effect: PlayerEffect) {
		switch (effect.kind) {
			case 'unlock':
				opts.unlock?.();
				return;
			case 'flushSave': {
				const { turn } = effect;
				if (!opts.saveFirst) return dispatch({ type: 'saveDone', turn });
				clearTimeout(slowTimer);
				slowTimer = setTimeout(() => dispatch({ type: 'saveSlow', turn }), SAVE_WAIT_MS);
				const done = () => dispatch({ type: 'saveDone', turn });
				opts.saveFirst().then(done, done);
				return;
			}
			case 'load':
				try {
					paragraphs = opts.load();
					active = opts.backendFor(effect.voice);
					active.prepare?.(paragraphs);
				} catch {
					return dispatch({ type: 'paragraphFailed', turn: effect.turn });
				}
				return dispatch({ type: 'loaded', turn: effect.turn, count: paragraphs.length });
			case 'speak': {
				const { turn } = effect;
				try {
					active.speak(
						paragraphs[effect.index],
						{
							ended: () => dispatch({ type: 'paragraphEnded', turn }),
							failed: () => dispatch({ type: 'paragraphFailed', turn })
						},
						effect.index
					);
				} catch {
					dispatch({ type: 'paragraphFailed', turn });
				}
				return;
			}
			case 'pause':
				return active.pause();
			case 'resume':
				return active.resume();
			case 'cancel':
				return active.cancel();
		}
	}

	function dispatch(event: PlayerEvent) {
		pending.push(event);
		if (running) return;
		running = true;
		try {
			while (pending.length > 0) {
				const next = stepPlayer(state, pending.shift()!, {
					resumable: active.resumable ?? true
				});
				state = next.state;
				if (state.status !== 'saving') clearTimeout(slowTimer);
				for (const effect of next.effects) run(effect);
			}
		} finally {
			pending.length = 0;
			running = false;
			opts.onChange(state);
		}
	}

	return {
		get state() {
			return state;
		},
		dispatch,
		// A fresh start learns the paragraph count from the text now.
		play: () =>
			dispatch(
				state.status === 'idle' || state.status === 'failed'
					? { type: 'play', count: opts.load().length }
					: { type: 'play' }
			),
		pause: () => dispatch({ type: 'pause' }),
		stop: () => dispatch({ type: 'stop' }),
		next: () => dispatch({ type: 'next' }),
		previous: () => dispatch({ type: 'previous' }),
		close: () => dispatch({ type: 'close' })
	};
}

export type SpeechPlayer = ReturnType<typeof createSpeechPlayer>;
