import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Accessibility checks that run in CI: the keyboard paths through the console
 * shell, and an axe scan of the screens people use most.
 *
 * The keyboard tests used to live in `visual.spec.ts`, which is skipped unless
 * `E2E_VISUAL` is set, so they never ran.
 *
 * Axe fails a screen on serious and critical violations only. Minor and
 * moderate findings are printed, not failed on, so a new best-practice rule in
 * an axe upgrade does not turn the suite red overnight.
 */

const ADMIN = process.env.SEED_ADMIN_PASSWORD;
const USER = process.env.SEED_USER_PASSWORD;

test.beforeAll(() => {
  if (!ADMIN || !USER) {
    throw new Error(
      'SEED_ADMIN_PASSWORD and SEED_USER_PASSWORD must be set to the values the database was seeded with',
    );
  }
});

test.use({ viewport: { width: 1440, height: 900 } });

async function signIn(page: Page, login: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Login').fill(login);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: /good day/i })).toBeVisible();
}

// Every test signs in afresh, so the console always asks for the password
// again. Wait for that screen: checking for it straight after `goto` raced the
// redirect and sometimes went on from the portal.
async function elevateTo(page: Page, path: string) {
  await page.goto(path);
  const confirm = page.getByRole('heading', { name: /confirm your password/i });
  await expect(confirm).toBeVisible();
  await page.getByLabel('Password').fill(ADMIN!);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(new RegExp(path.split('?')[0]!));
}

async function settle(page: Page) {
  await expect(page.locator('.skeleton')).toHaveCount(0, { timeout: 15_000 });
}

async function expectNoSeriousViolations(page: Page, screen: string) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const describe = (list: typeof violations) =>
    list.map((v) => `${v.impact} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
  const blocking = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const other = violations.filter((v) => !blocking.includes(v));
  if (other.length > 0) console.log(`axe on ${screen}, not failing:\n${describe(other).join('\n')}`);
  expect(describe(blocking), `axe on ${screen}`).toEqual([]);
}

test.describe('axe', () => {
  test('sign-in', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expectNoSeriousViolations(page, 'sign-in');
  });

  test('portal', async ({ page }) => {
    await signIn(page, 'jdoe', USER!);
    await settle(page);
    await expectNoSeriousViolations(page, 'portal');
  });

  test('people list', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/users?tab=people');
    await settle(page);
    await expectNoSeriousViolations(page, 'people list');
  });

  test('person record', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/users?tab=people');
    await settle(page);
    await page.locator('tbody tr').first().getByRole('link').first().click();
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
    await settle(page);
    await expectNoSeriousViolations(page, 'person record');
  });

  test('employee work queue', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/employee-work');
    await settle(page);
    await expectNoSeriousViolations(page, 'employee work queue');
  });

  test('targets', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/targets');
    await settle(page);
    await expectNoSeriousViolations(page, 'targets');
  });
});

test.describe('keyboard', () => {
  test('the first focus stop skips to the main content', async ({ page }) => {
    await signIn(page, 'jdoe', USER!);
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to main content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main#main')).toBeFocused();
  });

  test('every focus stop in the console shell is visible and the rail is reachable', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/employee-work');
    await settle(page);

    const seen: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const style = getComputedStyle(el);
        return {
          name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40),
          // DESIGN.md: focus is never removed, only shaped.
          visible: style.outlineStyle !== 'none' && style.outlineWidth !== '0px',
        };
      });
      if (!stop) continue;
      expect(stop.visible, `focus ring on "${stop.name}"`).toBe(true);
      seen.push(stop.name);
    }
    expect(seen.some((name) => /Employee work/.test(name))).toBe(true);
  });

  test('a lane is operable from the keyboard and says it is selected', async ({ page }) => {
    await signIn(page, 'admin', ADMIN!);
    await elevateTo(page, '/admin/employee-work');
    await settle(page);
    const lane = page.getByRole('navigation', { name: 'Work lanes' }).getByRole('link', { name: /Blocked/ });
    await lane.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/lane=blocked/);
    await expect(lane).toHaveAttribute('aria-current', 'true');
  });
});
