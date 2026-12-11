# Mastercommerce Premium deployment patch

This patch is additive. It does not replace the app or the existing backend configuration. In particular, **do not replace or edit `lib/cors.js` and do not change `ALLOWED_ORIGIN`**.

## 1. Apply the database migration

Run `supabase/migrations/202612110001_premium_billing.sql` in the Supabase SQL Editor for the same project used by Mastercommerce.

The migration creates separate subscription, payment, allowance, reservation, and usage-ledger tables. The existing `mc_usage` analytics table, profile table, triggers, and existing RLS policies are left in place. The new allowance/ledger tables are user-readable only for their own rows; writes are performed by the backend service role.

Initial configurable defaults are:

- Free allowance: 30 credits per calendar month
- Premium allowance: 300 credits per paid period
- Basic / intermediate / deep task costs: 1 / 3 / 5 credits
- Monthly / annual price: R29.00 / R399.00

These are starter values, not values recovered from the old database. The owner can change them in `/admin2` → **Premium & usage limits**. Prices are stored in cents (e.g. `2900` = R29.00).

## 2. Set backend environment variables in Vercel

Keep the existing environment variables, especially `ALLOWED_ORIGIN`, unchanged. Ensure these are present:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` (server only; never put this in frontend files)
- `PAYSTACK_SECRET_KEY` (server only)

For automatic recurring billing, create two Paystack plans in ZAR whose prices match the configured amounts, then set:

- `PAYSTACK_MONTHLY_PLAN_CODE`
- `PAYSTACK_ANNUAL_PLAN_CODE`

If these plan codes are not configured, checkout is a one-time payment for a 30-day or 365-day Premium period; it is **not** automatically renewed. If an owner changes the price in `/admin2`, the corresponding Paystack plan price must also be changed to match it or Paystack verification will reject the payment.

Optional:

- `PAYSTACK_CALLBACK_URL` — base URL for the app return page. Defaults to `https://mastercommerce.site`.

## 3. Configure the Paystack webhook

In the Paystack dashboard, set the webhook URL to:

`https://mastercommerce-backend.vercel.app/api/paystack-webhook`

The endpoint validates `x-paystack-signature`, verifies successful transactions against Paystack, and processes subscription creation/renewal/cancellation events. Do not expose the Paystack secret key in the frontend.

## 4. Deploy the backend patch

Copy the files in this backend patch into the existing backend repository, preserving the same paths. Deploy the backend to the existing Vercel project. Do not copy any `lib/cors.js` from another archive; this patch intentionally does not include it.

## 5. Deploy the frontend patch

Copy the changed frontend files into the existing frontend repository at the same paths and deploy the existing app as usual. The home page markup/content is not redesigned. The account menu gains a Premium item, and the existing `/admin2` owner panel gains Premium pricing and usage controls.

## 6. What the usage controls do

The backend classifies each submitted task into basic, intermediate, or deep using task characteristics such as calculations, multi-part reasoning, technical accounting concepts, and attachments. It does not use message length alone. Costs are read from the database settings, so the owner can change the credit cost of each tier. A database reservation is made before the AI request; successful answers settle the credits, and failed/abandoned requests release them. The existing Upstash request-rate limiter remains separate and unchanged.

## 7. Validation still required before production use

The patch has been syntax-checked locally, but it has not been connected to your Supabase or Paystack accounts. Before announcing Premium, test with Paystack test-mode credentials and a test user:

1. Free user can use the configured allowance; the next request is rejected with a usage-limit response.
2. Basic, intermediate, deep, and attachment prompts consume the configured tier costs.
3. Failed AI requests do not consume credits.
4. A successful monthly and annual payment activates the correct period.
5. Recurring plan renewals extend the paid period; cancelling renewal preserves access through the already-paid period.
6. Owner can edit prices and credit allowances from `/admin2`.
7. Existing login, chat streaming, attachments, admin tools, home page, and APK build continue to work.

Do not deploy this as production billing until those account-backed tests pass.
