import { describe, it, expect } from 'vitest';
import HTMLParser from '@mixmark-io/domino/lib/HTMLParser.js';
import { nestInlineFormatting } from './import-inline';

function nest(html: string): string {
	const parser = new HTMLParser();
	parser.parse(`<div id="r">${html}</div>`, true);
	const root = parser.document().getElementById('r')!;
	nestInlineFormatting(root);
	return root.innerHTML;
}

describe('nestInlineFormatting', () => {
	it('nests sibling bold and italic', () => {
		expect(nest('<p><em>She </em><strong><em>never</em></strong><em>.</em></p>')).toBe(
			'<p><em>She <strong>never</strong>.</em></p>'
		);
	});

	it('keeps a footnote mark inside the italic around it', () => {
		expect(
			nest('<p><em>a<sup><a href="#n1">[1]</a></sup> b</em><strong><em>c</em></strong></p>')
		).toBe('<p><em>a<sup><a href="#n1">[1]</a></sup> b<strong>c</strong></em></p>');
	});

	it('reads through spans and keeps links', () => {
		expect(nest('<p><i><span>x </span></i><a href="/y"><i>y</i></a></p>')).toBe(
			'<p><em>x <a href="/y">y</a></em></p>'
		);
	});

	it('turns a line break in a heading into a space and keeps it elsewhere', () => {
		expect(nest('<h2>One<br>Two</h2><p><em>a<br>b</em></p>')).toBe(
			'<h2>One Two</h2><p><em>a<br>b</em></p>'
		);
	});

	it('leaves text without emphasis as it is', () => {
		const html = '<ul><li>a <span class="x">b</span><ul><li>c</li></ul></li></ul>';
		expect(nest(html)).toBe(html);
	});

	it('rewrites emphasis beside a nested list', () => {
		expect(
			nest('<ul><li><em>a </em><strong><em>b</em></strong><ul><li>c</li></ul></li></ul>')
		).toBe('<ul><li><em>a <strong>b</strong></em><ul><li>c</li></ul></li></ul>');
	});
});

describe('nestInlineFormatting around breaks and pictures', () => {
	it('puts a line break or picture after emphasis outside it', () => {
		expect(nest('<p><em>a</em><br>b <em>c</em></p>')).toBe('<p><em>a</em><br>b <em>c</em></p>');
		expect(nest('<p><strong>Name:</strong><br><em>Ann</em> <em>x</em></p>')).toBe(
			'<p><strong>Name:</strong><br><em>Ann x</em></p>'
		);
		expect(nest('<p><em>a</em><img src="x"><strong>b</strong><strong>c</strong></p>')).toBe(
			'<p><em>a</em><img src="x"><strong>bc</strong></p>'
		);
		expect(nest('<p><em>a</em><em>b</em><br></p>')).toBe('<p><em>ab</em><br></p>');
	});

	it('keeps a line break inside emphasis that carries on past it', () => {
		expect(nest('<p><em>a</em><em>b</em><br><em>c</em></p>')).toBe('<p><em>ab<br>c</em></p>');
	});

	it('keeps the link around a picture', () => {
		expect(nest('<p><a href="h"><img src="c.jpg"></a> <em>x</em><em>y</em></p>')).toBe(
			'<p><a href="h"><img src="c.jpg"></a> <em>xy</em></p>'
		);
	});

	it('leaves emphasis that already nests as it is', () => {
		const html =
			'<p><strong><em>Note</em> that</strong> and <em>y</em></p><p><em><a href="h">x</a> y</em></p>';
		expect(nest(html)).toBe(html);
	});

	it('turns a line break anywhere in a heading into a space', () => {
		expect(nest('<h1><s>A<br>B</s></h1>')).toBe('<h1><s>A B</s></h1>');
	});
});
