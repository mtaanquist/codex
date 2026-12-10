// What a change of the Assistant's provider or base URL can clear on the
// account, shared by the account page (which asks first, and posts what it
// asked about) and the server (which refuses a change that would clear
// anything else, and names what it cleared).
export const CONNECTION_CLEARS = [
	'key',
	'picks',
	'scopeModels',
	'chatModels',
	'extraParams',
	'prices',
	'vision'
] as const;
export type ConnectionClear = (typeof CONNECTION_CLEARS)[number];

export const CONNECTION_CLEAR_PHRASE: Record<ConnectionClear, string> = {
	key: 'your API key',
	picks: 'the models picked for each role',
	scopeModels: 'the models chosen for your universes and stories',
	chatModels: 'the models picked for your chats',
	extraParams: 'your extra request settings',
	prices: 'the prices you typed',
	vision: 'the models you marked as able to read images'
};
