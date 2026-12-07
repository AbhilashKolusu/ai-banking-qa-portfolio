// =============================================================================
// AI-GENERATED TEST SPEC — REQUIRES HUMAN REVIEW BEFORE USE IN CI
// =============================================================================
// Source requirement: requirements/REQ-002-fund-transfer.md
// Drafted by Claude from the requirement, one test per acceptance criterion,
// then run against the live site in CI before being kept.
//
// REVIEW NOTES
// [!] Balance checks (AC-03, AC-05) use two freshly opened accounts: UI tests
//     run in parallel as one customer, so shared accounts change under the test.
// [!] Per the requirement's domain note, a success screen is not trusted on
//     its own — balances are re-read through the REST API.
// =============================================================================

import type { Page } from '@playwright/test';
import { test, expect } from '../../../fixtures';
import { accountIds, balanceOf, customerId, openAccount } from '../../../utils/bank-api';

/** The transfer form loads its account lists asynchronously. */
async function waitForAccounts(page: Page, minimum = 1): Promise<void> {
  await page.waitForFunction(
    (min) => (document.querySelector('#fromAccountId') as HTMLSelectElement)?.options.length >= min &&
      (document.querySelector('#toAccountId') as HTMLSelectElement)?.options.length >= min,
    minimum,
    { timeout: 5_000 },
  );
}

test.describe('REQ-002: Fund Transfer (AI-generated, human-reviewed)', () => {
  // AC-01: Transfer Page Accessibility
  test('TC-REQ002-AC01: Transfer Funds link opens the form with all fields', async ({
    page,
    dashboardPage,
    transferPage,
  }) => {
    await dashboardPage.goto();
    await page.getByRole('link', { name: 'Transfer Funds' }).click();
    await transferPage.assertPageLoaded();
    await expect(page.locator('#amount')).toBeVisible();
    await expect(page.locator('#fromAccountId')).toBeVisible();
    await expect(page.locator('#toAccountId')).toBeVisible();
    await expect(page.getByRole('button', { name: /transfer/i })).toBeVisible();
  });

  // AC-02: Account Dropdowns Populated
  test('TC-REQ002-AC02: both dropdowns list every account within 5 seconds', async ({
    page,
    transferPage,
  }) => {
    const customer = await customerId(page.request);
    const expected = (await accountIds(page.request, customer)).map(String).sort();

    await transferPage.goto();
    await waitForAccounts(page, expected.length);

    const from = (await page.locator('#fromAccountId option').allTextContents()).map((t) => t.trim());
    const to = (await page.locator('#toAccountId option').allTextContents()).map((t) => t.trim());
    expect([...from].sort()).toEqual(expected);
    expect([...to].sort()).toEqual(expected);
  });

  // AC-03: Successful Transfer
  test('TC-REQ002-AC03: transfer confirms and moves the exact amount between balances', async ({
    page,
    transferPage,
  }) => {
    const customer = await customerId(page.request);
    const fromId = await openAccount(page.request, customer, 0);
    const toId = await openAccount(page.request, customer, 1);
    const fromBefore = await balanceOf(page.request, fromId);
    const toBefore = await balanceOf(page.request, toId);

    await transferPage.goto();
    await waitForAccounts(page);
    await transferPage.transfer('10.00', String(fromId), String(toId));

    await expect(page.getByRole('heading', { name: /transfer complete/i })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('#showResult')).toContainText('$10.00');

    // A confirmation screen is not proof the ledger moved: check both sides.
    expect(await balanceOf(page.request, fromId)).toBeCloseTo(fromBefore - 10, 2);
    expect(await balanceOf(page.request, toId)).toBeCloseTo(toBefore + 10, 2);
  });

  // AC-04: Zero Amount Validation (blank variant; zero is TC-T-03 / DEF-004)
  test('TC-REQ002-AC04: blank amount is rejected and no transfer happens', async ({
    page,
    transferPage,
  }) => {
    const customer = await customerId(page.request);
    const fromId = await openAccount(page.request, customer, 0);
    const toId = await openAccount(page.request, customer, 1);
    const fromBefore = await balanceOf(page.request, fromId);

    await transferPage.goto();
    await waitForAccounts(page);
    await page.locator('#fromAccountId').selectOption(String(fromId));
    await page.locator('#toAccountId').selectOption(String(toId));
    await page.getByRole('button', { name: /transfer/i }).click();

    await expect(page.locator('.error:visible').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: /transfer complete/i })).toBeHidden();
    expect(await balanceOf(page.request, fromId)).toBeCloseTo(fromBefore, 2);
  });

  // AC-05: Insufficient Funds
  test('TC-REQ002-AC05: transfer above the available balance is refused', async ({
    page,
    transferPage,
    testData,
  }) => {
    const customer = await customerId(page.request);
    const fromId = await openAccount(page.request, customer, 0);
    const toId = await openAccount(page.request, customer, 1);

    await transferPage.goto();
    await waitForAccounts(page);
    await transferPage.transfer(testData.transfer.largeAmount, String(fromId), String(toId));

    await expect(page.locator('.error:visible').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: /transfer complete/i })).toBeHidden();
    expect(await balanceOf(page.request, fromId)).toBeGreaterThanOrEqual(0);
  });

  // AC-06: Same Account Transfer
  test('TC-REQ002-AC06: transfer to the same account is prevented', async ({
    page,
    transferPage,
  }) => {
    // Known defect: ParaBank completes a transfer to the same account.
    test.info().annotations.push({
      type: 'known-defect',
      description:
        'DEF-004 https://github.com/Neelima-Gunduboina/qa-portfolio-parabank/blob/main/docs/defects/DEF-004-zero-and-same-account-transfer.md',
    });
    test.fail();

    const customer = await customerId(page.request);
    const accountId = String(await openAccount(page.request, customer, 0));

    await transferPage.goto();
    await waitForAccounts(page);
    await transferPage.transfer('10.00', accountId, accountId);

    await expect(page.locator('.error:visible').first()).toBeVisible({ timeout: 10_000 });
  });
});
