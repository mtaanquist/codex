import type { Database } from '../lib/server/auth.ts';
import type { insertNotifications } from '../lib/server/notify-core.ts';
import type { shouldNotifyWriter } from './job-guard.ts';
import type { WorkerDeps, WorkerServices } from './handlers.ts';

// What the job handlers split out of createHandlers share with it.
export type HandlerContext = {
	db: Database;
	boss: WorkerDeps['boss'];
	services: WorkerServices;
	notifyWriter: (
		queue: string,
		job: Parameters<typeof shouldNotifyWriter>[2],
		userId: string,
		kind: Parameters<typeof insertNotifications>[2],
		payload: Parameters<typeof insertNotifications>[3]
	) => Promise<void>;
	queueDigests: (userIds: string[]) => Promise<void>;
};

export const PICK_MODEL = 'Pick one under Account, Assistant, Models per role';
