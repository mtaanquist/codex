import {
	Decoration,
	EditorView,
	hoverTooltip,
	ViewPlugin,
	type DecorationSet,
	type ViewUpdate
} from '@codemirror/view';
import type { ChangeSet, Extension, Range, Text } from '@codemirror/state';
import { foldQuotes } from './fold-quotes';
import { detectMentions, type MentionContext, type MentionTarget } from './mention-detect';
import { entityLetter } from './entity-color';
import { QUICK_CARD_DETAILS, QUICK_CARD_RELATED } from './quick-card';
import { badgeBackground, badgeImageSrc, type BadgeFields } from './entity-badge';

export type MentionEntity = {
	id: string;
	type: MentionTarget['type'];
	name: string;
	aliases: string[];
	summaryMd: string | null;
	details?: { label: string; value: string }[];
	// The category's colour and name, when the entity has one; the colour
	// drives the badge, the name rides the kind line on the hover card.
	color?: string | null;
	categoryName?: string | null;
	// The per-entity badge override: a palette colour, or an uploaded image
	// that wins over any colour.
	badgeColor?: string | null;
	badgeAssetId?: string | null;
	// A few related entities for the hover card's chips.
	related?: { name: string; color: string | null }[];
};

export type MentionOptions = {
	// Entities declared in the story, outranking the rest on shared names.
	storyMembers?: string[];
	// The story's pins: matched text -> entity id.
	pins?: Record<string, string>;
	// Called when the author picks which entity an ambiguous name means.
	onPin?: (name: string, target: { type: MentionTarget['type']; id: string }) => void;
	// Where the hover card's "Open in Plan view" link points for an entity.
	entityHref?: (entity: { type: MentionTarget['type']; id: string }) => string;
	// When set, the hover card offers "Open full details", which opens the
	// read-only card in the right column.
	onOpenCard?: (entityId: string) => void;
};

const TYPE_LABELS: Record<MentionTarget['type'], string> = {
	character: 'character',
	place: 'place',
	lore_entry: 'lore'
};

const KIND_LABELS: Record<MentionTarget['type'], string> = {
	character: 'Character',
	place: 'Place',
	lore_entry: 'Lore'
};

function el(tag: string, className: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function badge(fields: BadgeFields, size: 'sm' | 'dot'): HTMLElement {
	const image = badgeImageSrc(fields);
	if (image) {
		const node = el('span', `badge ${size} badge-img`);
		const img = document.createElement('img');
		img.src = image;
		img.alt = '';
		node.appendChild(img);
		return node;
	}
	const node = el('span', `badge ${size}`, entityLetter(fields.name));
	node.style.background = badgeBackground(fields);
	return node;
}

// After an edit, only the lines it touched are scanned again; the other
// underlines move with the text. Names never span a line break, so a whole
// line is a safe unit to rescan.
export function rescanChangedLines(
	decorations: DecorationSet,
	changes: ChangeSet,
	doc: Text,
	scan: (text: string, offset: number) => Range<Decoration>[]
): DecorationSet {
	const spans: { from: number; to: number }[] = [];
	changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
		const from = doc.lineAt(fromB).from;
		const to = doc.lineAt(toB).to;
		const last = spans[spans.length - 1];
		if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
		else spans.push({ from, to });
	});
	let next = decorations.map(changes);
	for (const { from, to } of spans) {
		next = next.update({
			filterFrom: from,
			filterTo: to,
			filter: () => false,
			add: scan(doc.sliceString(from, to), from),
			sort: true
		});
	}
	return next;
}

// The name matcher compiles once per target list (see mention-detect), so
// the target list is derived once per entity list: every editor on a page
// handed the same entities shares one compiled matcher.
const targetLists = new WeakMap<MentionEntity[], MentionTarget[]>();

export function mentionTargets(entities: MentionEntity[]): MentionTarget[] {
	let targets = targetLists.get(entities);
	if (!targets) {
		targets = entities.map((entity) => ({
			id: entity.id,
			type: entity.type,
			names: [entity.name, ...entity.aliases]
		}));
		targetLists.set(entities, targets);
	}
	return targets;
}

// Live underlines and hover tooltips for known entities. Lives in the scene
// editor's mentions compartment, so pin changes can reconfigure it at
// runtime.
export function mentionExtensions(
	entities: MentionEntity[],
	options: MentionOptions = {}
): Extension {
	const targets = mentionTargets(entities);
	const byId = new Map(entities.map((entity) => [entity.id, entity]));
	const context: MentionContext = {
		storyMembers: new Set(options.storyMembers ?? []),
		pins: new Map(Object.entries(options.pins ?? {}))
	};

	function marks(text: string, offset: number) {
		return detectMentions(text, targets, context, offset).map((match) =>
			Decoration.mark({
				class: match.candidates ? 'ref-word ref-ambiguous' : 'ref-word',
				// A known entity's name is spelled the way its author chose;
				// the browser's spellchecker keeps its squiggle off it.
				attributes: { 'data-entity': match.targetId, spellcheck: 'false' }
			}).range(match.position, match.position + match.length)
		);
	}

	function compute(view: EditorView): DecorationSet {
		return Decoration.set(marks(view.state.doc.toString(), 0), true);
	}

	const underlines = ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			constructor(view: EditorView) {
				this.decorations = compute(view);
			}
			update(update: ViewUpdate) {
				if (update.docChanged) {
					this.decorations = rescanChangedLines(
						this.decorations,
						update.changes,
						update.state.doc,
						marks
					);
				}
			}
		},
		{ decorations: (value) => value.decorations }
	);

	const tooltips = hoverTooltip((view, pos) => {
		// Reads the underline plugin's decorations instead of re-running
		// detection over the whole document on every hover.
		const plugin = view.plugin(underlines);
		if (!plugin) return null;
		let match: { from: number; to: number; targetId: string } | undefined;
		plugin.decorations.between(pos, pos, (from, to, decoration) => {
			match = { from, to, targetId: decoration.spec.attributes?.['data-entity'] ?? '' };
			return false;
		});
		if (!match) return null;
		const entity = byId.get(match.targetId);
		if (!entity) return null;
		const text = view.state.sliceDoc(match.from, match.to);
		// The same string on another entity makes the mention ambiguous; the
		// tooltip offers the alternatives.
		const spelled = foldQuotes(text);
		const others = entities.filter(
			(candidate) =>
				candidate.id !== entity.id &&
				[candidate.name, ...candidate.aliases].some((name) => foldQuotes(name.trim()) === spelled)
		);
		const { from, to } = match;
		return {
			pos: from,
			end: to,
			above: true,
			create: () => {
				// The prototype's RPG-style entity card: badge and kind line,
				// summary, fact chips, related chips, and the way to the full
				// page. The pop-* classes are the ported design system's.
				const dom = el('div', 'entity-card');
				const head = el('div', 'pop-head');
				head.appendChild(
					badge(
						{
							name: entity.name,
							badgeColor: entity.badgeColor,
							badgeAssetId: entity.badgeAssetId,
							categoryColor: entity.color
						},
						'sm'
					)
				);
				const id = el('div', 'pop-id');
				id.appendChild(el('div', 'pop-name', entity.name));
				const kind = entity.categoryName
					? `${KIND_LABELS[entity.type]} · ${entity.categoryName}`
					: KIND_LABELS[entity.type];
				id.appendChild(el('div', 'pop-role', kind));
				head.appendChild(id);
				dom.appendChild(head);
				if (entity.summaryMd) {
					dom.appendChild(el('div', 'pop-summary', entity.summaryMd));
				}
				const details = entity.details ?? [];
				if (details.length > 0) {
					const fields = el('div', 'pop-fields');
					for (const detail of details.slice(0, QUICK_CARD_DETAILS)) {
						const field = el('div', 'pop-field');
						field.appendChild(el('span', 'pop-field-k', detail.label));
						field.appendChild(el('span', 'pop-field-v', detail.value));
						fields.appendChild(field);
					}
					dom.appendChild(fields);
				}
				const related = entity.related ?? [];
				if (related.length > 0) {
					const chips = el('div', 'pop-related');
					for (const other of related.slice(0, QUICK_CARD_RELATED)) {
						const chip = el('span', 'chip');
						chip.appendChild(badge({ name: other.name, categoryColor: other.color }, 'dot'));
						chip.appendChild(document.createTextNode(` ${other.name}`));
						chips.appendChild(chip);
					}
					dom.appendChild(chips);
				}
				if (others.length > 0 && options.onPin) {
					const section = el('div', 'entity-tip-ambiguous');
					section.appendChild(el('div', 'entity-tip-ambiguous-label', `"${text}" also matches`));
					for (const other of others) {
						const pick = el(
							'button',
							'entity-tip-pick',
							`${other.name} (${TYPE_LABELS[other.type]}) - use here`
						) as HTMLButtonElement;
						pick.type = 'button';
						pick.addEventListener('click', () => {
							options.onPin?.(text, { type: other.type, id: other.id });
						});
						section.appendChild(pick);
					}
					dom.appendChild(section);
				}
				// The footer stays last, below the alternatives of an ambiguous name.
				if (options.onOpenCard || options.entityHref) {
					const footer = el('div', 'pop-footer');
					if (options.onOpenCard) {
						const open = el('button', 'pop-link', 'Open full details') as HTMLButtonElement;
						open.type = 'button';
						const entityId = entity.id;
						open.addEventListener('click', () => options.onOpenCard!(entityId));
						footer.appendChild(open);
					}
					if (options.entityHref) {
						const plan = el('a', 'pop-link', 'Open in Plan view') as HTMLAnchorElement;
						plan.href = options.entityHref({ type: entity.type, id: entity.id });
						footer.appendChild(plan);
					}
					dom.appendChild(footer);
				}
				return { dom };
			}
		};
	});

	return [underlines, tooltips];
}
