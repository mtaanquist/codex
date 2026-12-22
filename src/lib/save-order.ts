// The order of one editor copy's saves. The autosave chains its saves, but
// the save sent as the page is left goes out beside one still on its way, and
// either may reach the server first. When the later one puts the text back to
// what the server already holds, a content fingerprint cannot tell the two
// apart, so the older save would land last. Each copy names itself and
// numbers its saves; the row keeps the copy and number that saved last, and a
// save from that copy with a lower number is dropped (see supersededSave).

export type SaveOrder = { source: string; seq: number };

const SOURCE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_SEQ = 2 ** 31 - 1;

// A name for one editor copy. Not crypto.randomUUID, which only exists on
// secure origins; self-hosted installs may run over plain http.
export function newSaveSource(): string {
	let id = '';
	while (id.length < 20) id += Math.random().toString(36).slice(2);
	return id.slice(0, 20);
}

// The order a save request carries: null when it has none (a page opened
// before saves were numbered), 'invalid' when it is malformed.
export function parseSaveOrder(value: unknown): SaveOrder | null | 'invalid' {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'object') return 'invalid';
	const { source, seq } = value as Record<string, unknown>;
	if (typeof source !== 'string' || !SOURCE.test(source)) return 'invalid';
	if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || seq > MAX_SEQ) {
		return 'invalid';
	}
	return { source, seq };
}

// Whether a save is older than one the same copy already landed.
export function supersededSave(
	stored: { saveSource: string | null; saveSeq: number | null },
	order: SaveOrder | null | undefined
): boolean {
	return (
		!!order &&
		stored.saveSource === order.source &&
		stored.saveSeq !== null &&
		order.seq <= stored.saveSeq
	);
}

// The editor copies' saves a scene, note or entry took, newest copy first:
// [source, seq, textHash of the text (a note's or entry's: of its fields, see
// record-fields), textHash of the title a scene held after it], one per copy. A device copy left behind with a save its page never heard back
// from asks whether that save landed (savedLanded), rather than guessing
// from History. A record without a title hash answers not landed for it.
export type LandedSave = [source: string, seq: number, hash: string, titleHash?: string];
// shortcut: the 50 newest copies only; an older copy reads as not landed and
// goes again as built, where the conflict check keeps its words. Raise it if
// writers report needless conflict copies after many sessions on one scene.
export const LANDED_SAVES = 50;

// The record once this save of that text landed.
export function withLanded(
	saves: LandedSave[],
	order: SaveOrder,
	hash: string,
	titleHash?: string
): LandedSave[] {
	// An older save of the copy that passed the conflict check late: the copy's
	// later save stays its record, as savedLanded counts it.
	if (saves.some(([source, seq]) => source === order.source && seq > order.seq)) return saves;
	const others = saves.filter(([source]) => source !== order.source);
	const save: LandedSave = [order.source, order.seq, hash];
	if (titleHash !== undefined) save.push(titleHash);
	return [save, ...others].slice(0, LANDED_SAVES);
}

// Whether the server holds a device copy's text through its own copy's saves:
// that copy landed a later save (its text is newer than the copy's), or this
// save with this very text (not one the writer typed over after it went).
// part 'title': the same for the copy's title.
export function savedLanded(
	saves: LandedSave[],
	order: SaveOrder,
	hash: string,
	part: 'text' | 'title' = 'text'
): boolean {
	const mine = saves.find(([source]) => source === order.source);
	const landed = part === 'text' ? mine?.[2] : mine?.[3];
	return !!mine && (mine[1] > order.seq || (mine[1] === order.seq && landed === hash));
}
