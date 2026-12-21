import type { RequestHandler } from './$types';

// Which session this browser's cookie holds (signed out, the hook sends the
// sign-in page instead): a page rendered for a session its sign-out was to end
// asks whether it did (checkDeviceData in sign-out.ts).
export const GET: RequestHandler = ({ locals }) => Response.json({ session: locals.session?.id });
