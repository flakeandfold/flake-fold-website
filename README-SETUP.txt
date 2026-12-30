FLAKE & FOLD — ORDERING SETUP
=============================

What this project is prepared to do
- Keeps the existing Flake & Fold website design and four-pastry box builder.
- Adds Saturday, February 13, 2027 pickup times from 1:00 PM to 4:50 PM, every 10 minutes.
- Limits each time to two active orders, with a 30-minute checkout hold.
- Uses Stripe Checkout for the $30 box.
- Confirms paid orders through a Stripe webhook before sending the private pickup address by email.
- The pickup address is only in server.js, never in the public website.

IMPORTANT: This is prepared code, not a live ordering website yet. It needs Supabase, Stripe webhook, and Resend credentials before real customers should use it. Do not publish or accept live orders until all steps below are complete and tested.

STEP 1 — Supabase database
1. Create a free Supabase project.
2. Open the project's SQL Editor.
3. Open supabase-setup.sql from this folder, copy all of it, and paste it into SQL Editor.
4. Click Run. You should see success.
5. In Supabase Project Settings → API, copy the Project URL and the service_role key. Keep the service_role key private. It goes only in the server .env file.

STEP 2 — Resend email
1. Create a Resend account.
2. Add and verify a domain you control. Resend requires a verified sender domain for reliable sending.
3. Create an API key. Keep it private.
4. Use a sender such as Flake & Fold <orders@yourverifieddomain.com>.

STEP 3 — Stripe
1. Keep using Stripe test mode while testing.
2. In Stripe Dashboard → Developers → Webhooks, add endpoint:
   https://YOUR-PUBLIC-SERVER-DOMAIN/stripe-webhook
3. Select event: checkout.session.completed
4. Copy the webhook signing secret (whsec_...) into STRIPE_WEBHOOK_SECRET.
5. Do not switch to live payments until test payments, slot capacity, and email delivery all work.

STEP 4 — Local setup
1. Install Node.js LTS if it is not already installed.
2. Open this project folder in File Explorer.
3. Copy .env.example and rename the copy to .env.
4. Fill in the values in .env. Do not send the keys to anyone.
5. Open PowerShell in this folder and run:
   npm install
   npm start
6. Open http://localhost:4242.

STEP 5 — Test before launch
- Complete a Stripe test payment.
- Confirm the selected pickup time is shown in the order confirmation.
- Confirm the confirmation email arrives and includes the address.
- Place two test orders for one slot; a third must not be able to select it.
- Start two checkouts at the same time for the final place; only one should be allowed.
- Cancel checkout and confirm the temporary hold expires after 30 minutes.
- Test another pickup time too.

ONGOING DROP CHANGES
The date is intentionally set to February 13, 2027 in server.js and supabase-setup.sql. Before each new collection, update the date, pickup hours/slot generation, and website heading together. Do not only change the visible date.

COST NOTES
Stripe processing fees apply when payments are processed. Supabase and Resend have free plans/limits that may be sufficient at small volume, but provider limits and pricing can change. Hosting the server publicly may require a paid plan depending on provider. This package does not create hosting accounts or publish the site.

SECURITY
- Never put the Supabase service_role key, Stripe secret key, webhook secret, or Resend API key in public/index.html.
- Never share .env or screenshots showing secret keys.
- The pickup address is intentionally kept in server.js and sent only after Stripe confirms payment.
