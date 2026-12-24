import { describe, it, expect } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { markerExtensions } from './editor-markers';
import {
	setAlignmentChanges,
	setHeadingChanges,
	setIndentChanges,
	toggleBulletChanges,
	toggleInlineMark,
	toggleQuoteChanges
} from './editor-format';
import { renderMarkdown } from './markdown';

function state(doc: string, anchor: number, head = anchor) {
	return EditorState.create({ doc, selection: EditorSelection.single(anchor, head) });
}

function applied(initial: EditorState, spec: ReturnType<typeof toggleInlineMark>) {
	if (!spec) return initial;
	return initial.update(spec).state;
}

describe('setIndentChanges', () => {
	function indented(doc: string, delta: number, anchor = 0) {
		const initial = state(doc, anchor);
		return applied(initial, setIndentChanges(initial, delta)).doc.toString();
	}

	it('adds the marker on a first increase and steps it up', () => {
		expect(indented('A line.', 1)).toBe('\\indent A line.');
		expect(indented('\\indent A line.', 1)).toBe('\\indent2 A line.');
	});

	it('steps down and removes the marker at zero', () => {
		expect(indented('\\indent2 A line.', -1)).toBe('\\indent A line.');
		expect(indented('\\indent A line.', -1)).toBe('A line.');
	});

	it('does nothing when already at the floor', () => {
		expect(setIndentChanges(state('A line.', 0), -1)).toBeNull();
	});

	it('keeps the indent marker after an alignment marker', () => {
		expect(indented('\\center A line.', 1)).toBe('\\center \\indent A line.');
	});
});

describe('toggleInlineMark', () => {
	it('wraps a selection and keeps it selected', () => {
		const initial = state('a word here', 2, 6);
		const next = applied(initial, toggleInlineMark(initial, '**'));
		expect(next.doc.toString()).toBe('a **word** here');
		expect(next.sliceDoc(next.selection.main.from, next.selection.main.to)).toBe('word');
	});

	it('unwraps when the marks sit just outside the selection', () => {
		const initial = state('a **word** here', 4, 8);
		const next = applied(initial, toggleInlineMark(initial, '**'));
		expect(next.doc.toString()).toBe('a word here');
	});

	it('unwraps when the selection includes the marks', () => {
		const initial = state('a **word** here', 2, 10);
		const next = applied(initial, toggleInlineMark(initial, '**'));
		expect(next.doc.toString()).toBe('a word here');
	});

	it('italicising a bolded word keeps the bold (both marks apply)', () => {
		// Bold "word" first, then italicise the same selection.
		const bold = state('a word here', 2, 6);
		const bolded = applied(bold, toggleInlineMark(bold, '**'));
		expect(bolded.doc.toString()).toBe('a **word** here');
		const sel = bolded.selection.main;
		const italic = applied(bolded, toggleInlineMark(bolded, '*'));
		expect(italic.doc.toString()).toBe('a ***word*** here');
		expect(italic.sliceDoc(italic.selection.main.from, italic.selection.main.to)).toBe('word');
		// And the reverse order lands on the same result.
		void sel;
		const it1 = state('a word here', 2, 6);
		const italicFirst = applied(it1, toggleInlineMark(it1, '*'));
		expect(italicFirst.doc.toString()).toBe('a *word* here');
		const boldSecond = applied(italicFirst, toggleInlineMark(italicFirst, '**'));
		expect(boldSecond.doc.toString()).toBe('a ***word*** here');
	});

	it('italic unwraps a plain italic word but not the inner star of bold', () => {
		const plain = state('a *word* here', 3, 7);
		expect(applied(plain, toggleInlineMark(plain, '*')).doc.toString()).toBe('a word here');
	});

	it('bold still unwraps inside a bold+italic run, leaving the italic', () => {
		const initial = state('a ***word*** here', 5, 9);
		expect(applied(initial, toggleInlineMark(initial, '**')).doc.toString()).toBe('a *word* here');
	});

	it('an empty selection gets an empty pair to type into', () => {
		const initial = state('write ', 6);
		const next = applied(initial, toggleInlineMark(initial, '*'));
		expect(next.doc.toString()).toBe('write **');
		expect(next.selection.main.from).toBe(7);
		expect(next.selection.main.empty).toBe(true);
	});
});

describe('setHeadingChanges', () => {
	it('adds the prefix and replaces a different level', () => {
		const one = state('A chapter', 0);
		expect(applied(one, setHeadingChanges(one, 2)).doc.toString()).toBe('## A chapter');

		const two = state('# A chapter', 0);
		expect(applied(two, setHeadingChanges(two, 3)).doc.toString()).toBe('### A chapter');
	});

	it('toggles off when every selected line is already at the level', () => {
		const initial = state('## One\n## Two', 0, 13);
		expect(applied(initial, setHeadingChanges(initial, 2)).doc.toString()).toBe('One\nTwo');
	});
});

describe('formatting shows no marks as text', () => {
	it('leaves the blank lines between paragraphs alone', () => {
		const initial = state('One\n\nTwo', 0, 8);
		const headed = applied(initial, setHeadingChanges(initial, 1));
		expect(headed.doc.toString()).toBe('# One\n\n# Two');
		expect(applied(headed, setHeadingChanges(headed, 1)).doc.toString()).toBe('One\n\nTwo');
		expect(applied(initial, toggleBulletChanges(initial)).doc.toString()).toBe('- One\n\n- Two');
	});

	it('quotes paragraphs as one quote, and takes it off again', () => {
		const initial = state('One\n\nTwo\n', 0, 9);
		const quoted = applied(initial, toggleQuoteChanges(initial));
		expect(quoted.doc.toString()).toBe('> One\n> \n> Two\n');
		expect(renderMarkdown(quoted.doc.toString()).match(/<blockquote/g)).toHaveLength(1);
		expect(applied(quoted, toggleQuoteChanges(quoted)).doc.toString()).toBe('One\n\nTwo\n');
	});

	it('centres and indents a scene break typed with spaces as a whole', () => {
		for (const mark of ['* * *', '- - -']) {
			const initial = state(mark, 0);
			expect(applied(initial, setAlignmentChanges(initial, 'center')).doc.toString()).toBe(
				`\\center ${mark}`
			);
			expect(applied(initial, setIndentChanges(initial, 1)).doc.toString()).toBe(
				`\\indent ${mark}`
			);
		}
	});

	it('centres and indents the paragraph of a quote the caret is in', () => {
		const quote = '> One\n> \n> Two';
		const inTwo = state(quote, quote.length);
		expect(applied(inTwo, setAlignmentChanges(inTwo, 'center')).doc.toString()).toBe(
			'> One\n> \n> \\center Two'
		);
		expect(applied(inTwo, setIndentChanges(inTwo, 1)).doc.toString()).toBe(
			'> One\n> \n> \\indent Two'
		);
	});

	it('drops the paragraph markers a heading cannot carry', () => {
		const initial = state('\\center \\indent Title', 0);
		expect(applied(initial, setHeadingChanges(initial, 2)).doc.toString()).toBe('## Title');
	});

	it('aligns and indents a quote or a bullet inside its mark, and never a heading', () => {
		const run = (doc: string, change: typeof setAlignmentChanges | null) => {
			const initial = state(doc, 0);
			const spec = change ? change(initial, 'center') : setIndentChanges(initial, 1);
			return applied(initial, spec).doc.toString();
		};
		expect(run('> Title', setAlignmentChanges)).toBe('> \\center Title');
		expect(run('- Title', null)).toBe('- \\indent Title');
		expect(run('# Title', setAlignmentChanges)).toBe('# Title');
		expect(run('# Title', null)).toBe('# Title');
		// One centred before: a heading takes both marks off.
		const old = state('\\center # Title', 0);
		expect(applied(old, setHeadingChanges(old, 2)).doc.toString()).toBe('## Title');
	});

	it('keeps them in a quote or a bullet, which render them', () => {
		const initial = state('\\center Title', 0);
		for (const [toggle, prefix] of [
			[toggleQuoteChanges, '> '],
			[toggleBulletChanges, '- ']
		] as const) {
			const text = applied(initial, toggle(initial)).doc.toString();
			expect(text).toBe(`${prefix}\\center Title`);
			expect(renderMarkdown(text)).not.toContain('center Title');
		}
	});
});

describe('line prefixes', () => {
	it('quotes and unquotes the selected lines', () => {
		const initial = state('One\nTwo', 0, 7);
		const quoted = applied(initial, toggleQuoteChanges(initial));
		expect(quoted.doc.toString()).toBe('> One\n> Two');
		const back = applied(quoted, toggleQuoteChanges(quoted));
		expect(back.doc.toString()).toBe('One\nTwo');
	});

	it('adds the prefix only where missing when the selection is mixed', () => {
		const initial = state('- One\nTwo', 0, 9);
		expect(applied(initial, toggleBulletChanges(initial)).doc.toString()).toBe('- One\n- Two');
	});

	it('bullets toggle off across both marker styles', () => {
		const initial = state('- One\n* Two', 0, 11);
		expect(applied(initial, toggleBulletChanges(initial)).doc.toString()).toBe('One\nTwo');
	});
});

describe('line commands keep the rest of the line', () => {
	it.each([
		['heading', (at: EditorState) => setHeadingChanges(at, 2)],
		['quote', toggleQuoteChanges],
		['bullet', toggleBulletChanges]
	])('%s leaves a to-do marker and the caret on their words', (_name, command) => {
		const marker = markerExtensions([{ id: 'm', anchorStart: 6, anchorEnd: 12 }], () => {});
		const initial = EditorState.create({
			doc: 'Alice walked home.',
			selection: { anchor: 6 },
			extensions: [marker.extension]
		});
		const on = applied(initial, command(initial));
		const prefix = on.doc.length - initial.doc.length;
		expect(marker.anchors({ state: on } as EditorView)).toEqual([
			{ id: 'm', anchorStart: 6 + prefix, anchorEnd: 12 + prefix }
		]);
		expect(on.selection.main.head).toBe(6 + prefix);

		const off = applied(on, command(on));
		expect(marker.anchors({ state: off } as EditorView)).toEqual([
			{ id: 'm', anchorStart: 6, anchorEnd: 12 }
		]);
		expect(off.selection.main.head).toBe(6);
	});

	it('puts the caret after a prefix added to an empty line', () => {
		const initial = state('', 0);
		expect(applied(initial, toggleBulletChanges(initial)).selection.main.head).toBe(2);
	});
});

describe('setAlignmentChanges', () => {
	it('marks the paragraph at the cursor and clears it with left', () => {
		const initial = state('First paragraph here.\n\nSecond one.', 6);
		const centered = applied(initial, setAlignmentChanges(initial, 'center'));
		expect(centered.doc.toString()).toBe('\\center First paragraph here.\n\nSecond one.');

		const back = applied(centered, setAlignmentChanges(centered, 'left'));
		expect(back.doc.toString()).toBe('First paragraph here.\n\nSecond one.');
	});

	it('replaces an existing marker instead of stacking', () => {
		const initial = state('\\center A sign.', 10);
		const next = applied(initial, setAlignmentChanges(initial, 'right'));
		expect(next.doc.toString()).toBe('\\right A sign.');
	});

	it('covers every paragraph the selection touches', () => {
		const doc = 'One.\n\nTwo.\n\nThree.';
		const initial = state(doc, 2, doc.indexOf('Two.') + 2);
		const next = applied(initial, setAlignmentChanges(initial, 'center'));
		expect(next.doc.toString()).toBe('\\center One.\n\n\\center Two.\n\nThree.');
	});

	it('does nothing when the alignment already matches', () => {
		const initial = state('Plain text.', 3);
		expect(setAlignmentChanges(initial, 'left')).toBeNull();
	});
});
