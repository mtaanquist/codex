// Reading aloud with the device's own voices, through the browser's speech
// API. Nothing goes to the Codex server. The voice list differs per device and
// browser, so the chosen voice is remembered in this browser only.

import type { SpeechBackend } from './speech-queue.ts';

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

// One utterance per paragraph: long utterances stall in some browsers.
// voice() is read for each paragraph, so a new pick applies from the next one.
export function deviceSpeechBackend(opts: {
	voice: () => SpeechSynthesisVoice | null;
	lang: () => string;
}): SpeechBackend {
	const synth = window.speechSynthesis;
	// Held so the browser cannot collect the utterance (and drop its end event)
	// while it is still speaking.
	let current: SpeechSynthesisUtterance | null = null;
	return {
		speak(text, done) {
			const utterance = new SpeechSynthesisUtterance(text);
			const voice = opts.voice();
			if (voice) {
				utterance.voice = voice;
				utterance.lang = voice.lang;
			} else if (opts.lang()) {
				utterance.lang = opts.lang();
			}
			utterance.onend = () => {
				if (current === utterance) current = null;
				done.ended();
			};
			utterance.onerror = (event) => {
				if (current === utterance) current = null;
				// Raised for a paragraph that was cancelled on purpose.
				if (event.error === 'interrupted' || event.error === 'canceled') return;
				done.failed();
			};
			current = utterance;
			// A pause left over from another page would hold the new paragraph.
			if (synth.paused) synth.resume();
			synth.speak(utterance);
		},
		pause: () => synth.pause(),
		resume: () => synth.resume(),
		cancel: () => {
			current = null;
			synth.cancel();
		}
	};
}
