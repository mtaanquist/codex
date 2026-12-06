// Reading aloud with the device's own voices, through the browser's speech
// API. Nothing goes to the Codex server. The voice list differs per device and
// browser, so the chosen voice is remembered in this browser only.

import type { SpeechBackend } from './speech-queue.ts';
import { splitText } from './speech-text.ts';

const VOICE_KEY = 'codex-device-voice';

export function deviceSpeechAvailable(): boolean {
	return (
		typeof window !== 'undefined' &&
		!!window.speechSynthesis &&
		typeof window.SpeechSynthesisUtterance === 'function'
	);
}

// The parts of a SpeechSynthesisVoice the picker needs, so the grouping can be
// tested without a browser.
export type DeviceVoice = Pick<
	SpeechSynthesisVoice,
	'voiceURI' | 'name' | 'lang' | 'localService' | 'default'
>;

// Voices on the device first, then online ones (localService false: the
// browser sends the text to the voice's provider to be read). Each group is
// sorted by language, then name, with voices in `language` first.
export function groupVoices<T extends DeviceVoice>(
	voices: readonly T[],
	language = ''
): { local: T[]; online: T[] } {
	const base = language.toLowerCase().split('-')[0];
	const rank = (voice: T) => (base && voice.lang.toLowerCase().split(/[-_]/)[0] === base ? 0 : 1);
	const sorted = [...voices].sort(
		(a, b) =>
			rank(a) - rank(b) || a.lang.localeCompare(b.lang, 'en') || a.name.localeCompare(b.name, 'en')
	);
	return {
		local: sorted.filter((voice) => voice.localService),
		online: sorted.filter((voice) => !voice.localService)
	};
}

export function voiceLabel(voice: DeviceVoice): string {
	return voice.lang ? `${voice.name} (${voice.lang})` : voice.name;
}

export function rememberedVoice(): string | null {
	try {
		return localStorage.getItem(VOICE_KEY);
	} catch {
		// Storage can be blocked; the browser's default voice is used then.
		return null;
	}
}

export function rememberVoice(voiceURI: string | null) {
	try {
		if (voiceURI) localStorage.setItem(VOICE_KEY, voiceURI);
		else localStorage.removeItem(VOICE_KEY);
	} catch {
		// Nothing to remember it in.
	}
}

// The device's voices now, and again each time the browser's list changes
// (it often arrives a moment after the page loads). Returns the cleanup.
export function watchDeviceVoices(onVoices: (voices: SpeechSynthesisVoice[]) => void): () => void {
	const synth = window.speechSynthesis;
	const update = () => onVoices(synth.getVoices());
	update();
	synth.addEventListener('voiceschanged', update);
	return () => synth.removeEventListener('voiceschanged', update);
}

// Online voices in Chrome go silent after about 15 seconds of one utterance
// and never report an end, so a paragraph is spoken as a queue of short
// pieces, cut at sentence ends.
export const DEVICE_PIECE_CHARS = 220;

// Chrome on Android throws the utterance away on pause() and cannot resume.
function pauseCancels(): boolean {
	return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

// voice() is read for each paragraph, so a new pick applies from the next one.
export function deviceSpeechBackend(opts: {
	voice: () => SpeechSynthesisVoice | null;
	lang: () => string;
}): SpeechBackend {
	const synth = window.speechSynthesis;
	// Held so the browser cannot collect an utterance (and drop its end event)
	// while it is queued or speaking.
	let current: SpeechSynthesisUtterance[] = [];
	return {
		resumable: !pauseCancels(),
		speak(text, done) {
			const voice = opts.voice();
			const pieces = splitText(text, DEVICE_PIECE_CHARS).map((piece) => {
				const utterance = new SpeechSynthesisUtterance(piece);
				if (voice) {
					utterance.voice = voice;
					utterance.lang = voice.lang;
				} else if (opts.lang()) {
					utterance.lang = opts.lang();
				}
				return utterance;
			});
			if (pieces.length === 0) {
				queueMicrotask(done.ended);
				return;
			}
			const batch = pieces;
			let settled = false;
			const settle = (result: () => void) => {
				if (settled) return;
				settled = true;
				if (current === batch) current = [];
				result();
			};
			pieces.forEach((utterance, i) => {
				if (i === pieces.length - 1) utterance.onend = () => settle(done.ended);
				utterance.onerror = (event) => {
					// Raised for pieces that were cancelled on purpose.
					if (event.error === 'interrupted' || event.error === 'canceled') return;
					// A late error from a batch already replaced must not cancel
					// the paragraph speaking now.
					if (current !== batch) return;
					synth.cancel();
					settle(done.failed);
				};
			});
			current = batch;
			// A pause left over from another page would hold the new paragraph.
			if (synth.paused) synth.resume();
			for (const utterance of pieces) synth.speak(utterance);
		},
		pause: () => synth.pause(),
		resume: () => synth.resume(),
		cancel: () => {
			current = [];
			synth.cancel();
		}
	};
}
