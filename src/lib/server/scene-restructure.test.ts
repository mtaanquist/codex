import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { textHash } from '#lib/text-hash';
import { builtBeforeRestructure, textForms } from './scene-restructure';

describe('scene restructure record', () => {
	it('knows a text in the forms a save may build on', () => {
		const forms = textForms('One.\r\nTwo.  ');
		expect(forms).toContain(textHash('One.\r\nTwo.  '));
		expect(forms).toContain(textHash('One.\nTwo.  '));
		expect(forms).toContain(textHash('One.\nTwo.'));
	});

	it('takes a save for partial only on a restructured scene, built on none of its texts since', () => {
		expect(builtBeforeRestructure(null, ['a'])).toBe(false);
		expect(builtBeforeRestructure(['a', 'b'], ['x', 'b'])).toBe(false);
		expect(builtBeforeRestructure(['a', 'b'], ['x'])).toBe(true);
		expect(builtBeforeRestructure(['a'], null)).toBe(false);
	});

	// A body write that skips the record makes later ordinary conflict copies
	// look partial (Keep hidden): every writer of scenes.body_md must record.
	it('is kept by every write of a scene body', () => {
		const writers: string[] = [];
		for (const dir of ['src/lib/server', 'src/routes', 'src/worker']) {
			for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
				if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
				const source = readFileSync(`${dir}/${file}`, 'utf8');
				for (const [write] of source.matchAll(/\.update\(scenes\)[\s\S]*?\.where\(/g)) {
					if (!/bodyMd/.test(write)) continue;
					writers.push(file);
					expect(write, `${dir}/${file}`).toMatch(/textsSinceRestructure/);
				}
				expect(source, `${dir}/${file}`).not.toMatch(/update scenes set[^;`]*body_md/);
			}
		}
		expect(writers.length).toBeGreaterThan(0);
	});
});
