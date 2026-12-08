import { expect, test, type Page } from '@playwright/test';
import { gotoReady } from './navigate';

async function box(page: Page, selector: string) {
	return page.locator(selector).evaluate((el) => {
		const { left, right, width } = el.getBoundingClientRect();
		return { left, right, width };
	});
}

// On a wide screen the settings column sits next to the sidebar instead of
// floating in the middle, and short fields stop short of the column.
test('settings column is anchored to the sidebar and capped', async ({ page }) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	await gotoReady(page, '/account');

	const sidebar = await box(page, '.admin-sidebar');
	const column = await box(page, '.admin-main-inner');
	expect(column.left).toBeCloseTo(sidebar.right, 0);
	expect(column.width).toBeLessThanOrEqual(720);

	// The column has 44px of padding either side.
	const name = await box(page, '#display-name');
	expect(name.width).toBeLessThan(column.width - 88);
});

async function rect(page: Page, selector: string) {
	return page
		.locator(selector)
		.first()
		.evaluate((el) => {
			const { left, top, right } = el.getBoundingClientRect();
			return { left, top, right };
		});
}

// A setting's label sits beside its control when the column has room, and
// above it when it does not.
test('settings rows put the label beside the control on wide screens', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, '/account');
	const label = await rect(page, 'label[for="display-name"]');
	const control = await rect(page, '#display-name');
	expect(label.right).toBeLessThanOrEqual(control.left);
	expect(Math.abs(label.top - control.top)).toBeLessThan(16);

	await page.setViewportSize({ width: 560, height: 900 });
	const stackedLabel = await rect(page, 'label[for="display-name"]');
	const stackedControl = await rect(page, '#display-name');
	expect(stackedControl.top).toBeGreaterThan(stackedLabel.top + 10);
	expect(Math.abs(stackedLabel.left - stackedControl.left)).toBeLessThan(2);
});

// The long sections list their groups in the sidebar, and a link jumps there.
test('security lists its groups under "On this page"', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, '/account/security');
	const contents = page.getByRole('navigation', { name: 'On this page' });
	await expect(contents.getByRole('link')).toHaveText([
		'Email',
		'Password',
		'Two-factor authentication',
		'Passkeys',
		// The suite configures a sign-in provider (see playwright.config.ts).
		'Sign-in provider',
		'Sessions',
		'Your data',
		'Delete account'
	]);
	await contents.getByRole('link', { name: 'Sessions' }).click();
	await expect(page).toHaveURL(/#security-sessions$/);
	await expect(page.getByRole('heading', { name: 'Sessions', level: 2 })).toBeInViewport();
	await expect(contents.getByRole('link', { name: 'Sessions' })).toHaveAttribute(
		'aria-current',
		'true'
	);
	// Scrolling to another group moves the mark with it.
	await page.evaluate(() => document.getElementById('security-password')?.scrollIntoView());
	await expect(contents.getByRole('link', { name: 'Password' })).toHaveAttribute(
		'aria-current',
		'true'
	);
	await expect(contents.getByRole('link', { name: 'Sessions' })).not.toHaveAttribute(
		'aria-current'
	);

	// The list sits under the Security item, right after it in the sidebar.
	const nav = page.getByRole('navigation', { name: 'Account settings' });
	await expect(nav.getByRole('link', { name: 'Security' })).toHaveAttribute('aria-current', 'page');
	const item = await nav.getByRole('link', { name: 'Security' }).boundingBox();
	const first = await contents.getByRole('link', { name: 'Email' }).boundingBox();
	expect(first!.y).toBeGreaterThan(item!.y);
	expect(first!.y - (item!.y + item!.height)).toBeLessThan(12);

	// The toggle hides the list, and the choice holds on the next page.
	const toggle = page.getByRole('button', { name: 'Security sections' });
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-expanded', 'false');
	await expect(contents).toBeHidden();
	await gotoReady(page, '/account/assistant');
	await expect(page.getByRole('navigation', { name: 'On this page' })).toBeHidden();
	const assistantToggle = page.getByRole('button', { name: 'Assistant sections' });
	await expect(assistantToggle).toHaveAttribute('aria-expanded', 'false');
	await assistantToggle.click();
	await expect(assistantToggle).toHaveAttribute('aria-expanded', 'true');
	await expect(page.getByRole('navigation', { name: 'On this page' })).toBeVisible();
	await gotoReady(page, '/account/security');

	// On a laptop-height window the list keeps full row height; the sidebar scrolls.
	await page.setViewportSize({ width: 1280, height: 700 });
	await expect(contents).toBeVisible();
	const row = await contents.getByRole('link', { name: 'Email' }).boundingBox();
	expect(row!.height).toBeGreaterThanOrEqual(26);

	// On a short window the sidebar overflows and scrolls to its last item.
	await page.setViewportSize({ width: 1280, height: 600 });
	const sidebarNav = page.locator('.admin-nav');
	const overflow = await sidebarNav.evaluate((el) => el.scrollHeight - el.clientHeight);
	expect(overflow).toBeGreaterThan(0);
	const last = sidebarNav.locator('a').last();
	await sidebarNav.evaluate((el) => (el.scrollTop = el.scrollHeight));
	expect(await sidebarNav.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
	await expect(last).toBeInViewport();

	// Where the sidebar stacks above the content, the list is left out.
	await page.setViewportSize({ width: 760, height: 900 });
	await expect(contents).toBeHidden();
	// The stacked nav still lists one item a line.
	const profile = await nav.getByRole('link', { name: 'Profile' }).boundingBox();
	const security = await nav.getByRole('link', { name: 'Security' }).boundingBox();
	expect(security!.y).toBeGreaterThan(profile!.y + profile!.height - 2);

	// Sections short enough for one screen have no such list.
	await gotoReady(page, '/account/editor');
	await expect(page.getByRole('navigation', { name: 'On this page' })).toHaveCount(0);
});
