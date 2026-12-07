// =============================================================================
// AI-GENERATED TEST SPEC — REQUIRES HUMAN REVIEW BEFORE USE IN CI
// =============================================================================
// Source requirement: requirements/REQ-003-bill-payment.md
// Drafted by Claude from the requirement, one test per acceptance criterion,
// then run against the live site in CI before being kept.
//
// REVIEW NOTES
// [!] AC-02 pays from a freshly opened account so the balance check cannot be
//     disturbed by other tests running in parallel as the same customer.
// [!] The requirement's domain note asks for the exact amount in the
//     confirmation (rounding errors), so the test asserts "$50.00", not "50".
// =============================================================================

import type { Page } from '@playwright/test';
import { test, expect } from '../../../fixtures';
import { balanceOf, customerId, openAccount } from '../../../utils/bank-api';
import type { BillPaymentDetails } from '../../../pages/BillPaymentPage';
import type { TestData } from '../../../fixtures/testData';

function payee(testData: TestData, overrides: Partial<BillPaymentDetails> = {}): BillPaymentDetails {
  const bp = testData.billPayment;
  return {
    payeeName: bp.payeeName,
    address: bp.address,
    city: bp.city,
    state: bp.state,
    zipCode: bp.zipCode,
    phone: bp.phone,
    accountNumber: bp.accountNumber,
    verifyAccount: bp.accountNumber,
    amount: bp.amount,
    ...overrides,
  };
}

async function waitForAccounts(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (document.querySelector('select[name="fromAccountId"]') as HTMLSelectElement)?.options.length > 0,
    undefined,
    { timeout: 15_000 },
  );
}

const successHeading = (page: Page) =>
  page.getByRole('heading', { name: /bill payment complete/i });

test.describe('REQ-003: Bill Payment (AI-generated, human-reviewed)', () => {
  test.beforeEach(async ({ billPayPage }) => {
    await billPayPage.goto();
    await billPayPage.assertPageLoaded();
  });

  // AC-01: Bill Payment Form
  test('TC-REQ003-AC01: form shows every payee field and the From Account list', async ({
    page,
  }) => {
    for (const name of [
      'payee.name',
      'payee.address.street',
      'payee.address.city',
      'payee.address.state',
      'payee.address.zipCode',
      'payee.phoneNumber',
      'payee.accountNumber',
      'verifyAccount',
      'amount',
    ]) {
      await expect(page.locator(`input[name="${name}"]`), name).toBeVisible();
    }
    await expect(page.locator('select[name="fromAccountId"]')).toBeVisible();
    await expect(page.getByRole('button', { name: /send payment/i })).toBeVisible();
  });

  // AC-02: Successful Payment
  test('TC-REQ003-AC02: payment confirms payee and exact amount, and debits the account', async ({
    page,
    billPayPage,
    testData,
  }) => {
    const customer = await customerId(page.request);
    const fromId = await openAccount(page.request, customer, 0);
    const before = await balanceOf(page.request, fromId);

    // Reload so the new account is in the From Account list
    await billPayPage.goto();
    await waitForAccounts(page);
    await billPayPage.fillPaymentForm(payee(testData));
    await billPayPage.selectFromAccount(String(fromId));
    await billPayPage.submitPayment();

    await billPayPage.assertPaymentSuccess(testData.billPayment.payeeName);
    await expect(page.locator('#billpayResult')).toContainText('$50.00');
    await expect(page.locator('#billpayResult')).toContainText(String(fromId));

    // Regression guard for DEF-003: on 14 Nov 2026 the UI confirmed bill
    // payments without debiting the account (not reproducible since 15 Nov).
    test.info().annotations.push({
      type: 'regression-guard',
      description:
        'DEF-003 https://github.com/Neelima-Gunduboina/qa-portfolio-parabank/blob/main/docs/defects/DEF-003-ui-bill-pay-does-not-debit.md',
    });
    expect(await balanceOf(page.request, fromId)).toBeCloseTo(before - 50, 2);
  });

  // AC-03: Account Number Mismatch
  test('TC-REQ003-AC03: mismatched account numbers block the payment', async ({
    page,
    billPayPage,
    testData,
  }) => {
    await waitForAccounts(page);
    await billPayPage.fillPaymentForm(payee(testData, { accountNumber: '11111', verifyAccount: '22222' }));
    await billPayPage.submitPayment();

    await expect(page.locator('#validationModel-verifyAccount-mismatch')).toHaveText(
      /the account numbers do not match/i,
    );
    await expect(successHeading(page)).toBeHidden();
  });

  // AC-04: Required Field Validation
  test('TC-REQ003-AC04: empty submission flags every required field', async ({
    page,
    billPayPage,
  }) => {
    await billPayPage.submitPayment();

    await expect(page.locator('#validationModel-name')).toHaveText(/payee name is required/i);
    await expect(page.locator('#validationModel-amount-empty')).toBeVisible();
    // One visible message per empty field: 9 inputs on the form
    await expect(page.locator('[id^="validationModel-"]:visible')).toHaveCount(9);
    await expect(successHeading(page)).toBeHidden();
  });

  // AC-05: Payment Amount Validation
  test('TC-REQ003-AC05: non-numeric amount is rejected', async ({
    page,
    billPayPage,
    testData,
  }) => {
    await waitForAccounts(page);
    await billPayPage.fillPaymentForm(payee(testData, { amount: 'abc' }));
    await billPayPage.submitPayment();

    await expect(page.locator('[id^="validationModel-amount"]:visible')).toBeVisible();
    await expect(successHeading(page)).toBeHidden();
  });
});
