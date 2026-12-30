import { expect, test } from '@playwright/test';

async function signIn(page, url, email, password) {
  await page.goto(url);
  await page.locator('#login-form [name=email]').fill(email);
  await page.locator('#login-form [name=password]').fill(password);
  await page.locator('#login-form button[type=submit]').click();
}

test('a customer creates a read-only token and an admin revokes it', async ({ page }) => {
  const customerPassword = 'another-long-password';
  await signIn(page, process.env.E2E_CUSTOMER_URL, 'lena@example.com', customerPassword);
  await page.locator('#nav-account').click();
  const card = page.locator('#mcp');
  await card.getByLabel('Name').fill('Browser integration');
  await card.getByLabel('Expires after (days)').fill('1');
  await expect(card.getByRole('checkbox')).not.toBeChecked();
  await card.getByLabel('Confirm your panel password').fill(customerPassword);
  await card.getByRole('button', { name: 'Create token' }).click();
  await expect(card.getByText('Read only', { exact: false })).toBeVisible();

  await signIn(page, process.env.E2E_ADMIN_URL, 'admin@example.com', 'correct-horse-battery');
  await page.locator('[data-admin-tab=users]').click();
  const customer = page.locator('tr[data-user]', { hasText: 'lena@example.com' });
  await customer.getByRole('button', { name: 'MCP tokens (1)' }).click();
  const dialog = page.locator('#mcp-admin');
  await expect(dialog.getByText('Browser integration')).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await page.locator('#confirm-ok').click();
  await expect(dialog.getByText('Browser integration')).toHaveCount(0);
});
