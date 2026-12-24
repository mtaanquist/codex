import type { Page, Response } from '@playwright/test';

// Waits for the save that carries `text`: an earlier autosave would satisfy a
// wait for just any save, and the next step would then race the real one.
export function savedWith(page: Page, path: string, text: string): Promise<Response> {
	return page.waitForResponse(
		(response) =>
			response.url().includes(path) &&
			response.request().method() === 'PUT' &&
			response.ok() &&
			(response.request().postData() ?? '').includes(text)
	);
}
