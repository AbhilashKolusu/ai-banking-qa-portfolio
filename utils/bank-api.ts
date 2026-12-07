/**
 * bank-api.ts — Small ParaBank REST helpers for UI tests that need their own
 * accounts or need to check balances behind the UI.
 *
 * UI tests run in parallel as one shared customer, so a test that asserts a
 * balance change opens fresh accounts first: no other test touches them.
 */

import { expect, type APIRequestContext } from '@playwright/test';
import { savedCredentials } from './test-user';

const JSON_HEADERS = { Accept: 'application/json' };

function apiBase(): string {
  return `${process.env.BASE_URL ?? 'https://parabank.parasoft.com'}/parabank/services/bank`;
}

/** The id of the customer the suite runs as (see tests/auth.setup.ts). */
export async function customerId(request: APIRequestContext): Promise<number> {
  const { username, password } = savedCredentials();
  const res = await request.get(`${apiBase()}/login/${username}/${password}`, {
    headers: JSON_HEADERS,
  });
  expect(res.status(), 'API login').toBe(200);
  return (await res.json()).id as number;
}

export async function accountIds(request: APIRequestContext, customer: number): Promise<number[]> {
  const res = await request.get(`${apiBase()}/customers/${customer}/accounts`, {
    headers: JSON_HEADERS,
  });
  expect(res.status(), 'list accounts').toBe(200);
  return ((await res.json()) as { id: number }[]).map((a) => a.id);
}

/** Opens a CHECKING (0) or SAVINGS (1) account funded from the customer's first account. */
export async function openAccount(
  request: APIRequestContext,
  customer: number,
  type: 0 | 1 = 0,
): Promise<number> {
  const [funding] = await accountIds(request, customer);
  const res = await request.post(
    `${apiBase()}/createAccount?customerId=${customer}&newAccountType=${type}&fromAccountId=${funding}`,
    { headers: JSON_HEADERS },
  );
  expect(res.status(), 'open account').toBe(200);
  return (await res.json()).id as number;
}

export async function balanceOf(request: APIRequestContext, accountId: number): Promise<number> {
  const res = await request.get(`${apiBase()}/accounts/${accountId}`, { headers: JSON_HEADERS });
  expect(res.status(), `balance of ${accountId}`).toBe(200);
  return (await res.json()).balance as number;
}
