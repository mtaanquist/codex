// In-app help: articles are committed markdown under ./docs, rendered through
// the shared markdown renderer. The registry below sets the order and the
// one-line summaries shown on the help index; article titles come from each
// file's first heading, so they stay with the article.

// Eagerly bundled so both the index and an article page can resolve content
// without a filesystem read at request time.
const files = import.meta.glob('./docs/*.md', {
	eager: true,
	query: '?raw',
	import: 'default'
}) as Record<string, string>;

function bySlug(slug: string): string | null {
	return files[`./docs/${slug}.md`] ?? null;
}

// The first level-one heading, used as the article and page title.
function headingOf(markdown: string): string {
	const match = markdown.match(/^#\s+(.+)$/m);
	return match ? match[1].trim() : 'Help';
}

// assistant: about the Assistant, listed in a group of its own.
export type DocTopic = { slug: string; title: string; summary: string; assistant: boolean };

// Ordered for the help index, the Assistant's articles last. Summaries are the
// index blurbs; titles are read from the files so a renamed heading cannot
// drift from the article.
const REGISTRY: { slug: string; summary: string; assistant?: true }[] = [
	{
		slug: 'getting-started',
		summary: 'Your first story, finding things, importing, and exporting.'
	},
	{ slug: 'editor', summary: 'Scenes, chapters, formatting, and History.' },
	{ slug: 'notes', summary: 'Write something down on any page and find it again.' },
	{ slug: 'planning', summary: 'Characters, places, lore, and the scene board.' },
	{ slug: 'series', summary: 'Put stories in a reading order.' },
	{ slug: 'drafts', summary: 'Keep a copy of the whole story that never changes.' },
	{ slug: 'reviewing', summary: 'Invite people to comment on a story.' },
	{ slug: 'publishing', summary: 'Put a story on a public page.' },
	{ slug: 'listening', summary: 'Have your scenes read aloud.' },
	{ slug: 'offline', summary: 'Keep writing without a connection.' },
	{ slug: 'desktop', summary: 'Install the app and write on your own computer.' },
	{ slug: 'account', summary: 'What is on your account page.' },
	{ slug: 'security', summary: 'Password, two-factor, sessions, and your data.' },
	{ slug: 'connections', summary: 'The services the Assistant and voices use.' },
	{ slug: 'connecting-apps', summary: 'Let an AI app you already use read your writing.' },
	{ slug: 'shortcuts', summary: 'Every keyboard shortcut.' },
	{ slug: 'assistant', summary: 'Chat, commands, and drafting.', assistant: true },
	{ slug: 'assistant-setup', summary: 'Keys, models, and what it costs.', assistant: true },
	{ slug: 'assistant-review', summary: 'Have the Assistant review a story.', assistant: true },
	{ slug: 'search-by-meaning', summary: 'Find scenes by what happens in them.', assistant: true },
	{
		slug: 'established-settings',
		summary: 'Check a story against a published world.',
		assistant: true
	}
];

export function docTopics(): DocTopic[] {
	return REGISTRY.map(({ slug, summary, assistant = false }) => ({
		slug,
		summary,
		assistant,
		title: headingOf(bySlug(slug) ?? '')
	}));
}

export type DocArticle = { slug: string; title: string; body: string };

export function docArticle(slug: string): DocArticle | null {
	const body = bySlug(slug);
	if (body === null) return null;
	return { slug, title: headingOf(body), body };
}
