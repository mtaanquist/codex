// Account roles. A moderator handles the public side (published editions,
// reports, Browse listings, tags) but nothing that runs the instance.
export type Role = 'admin' | 'moderator' | 'user';

export function canModerate(role: Role | undefined | null): boolean {
	return role === 'admin' || role === 'moderator';
}
