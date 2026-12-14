-- Subscriptions are written only server-side (service role in /api and the stripe-webhook).
-- Letting users update their own row would allow self-granting access, since rows without
-- stripe_subscription_id are trusted as manually managed subscriptions.
drop policy if exists "Users can update their own subscription" on public.subscriptions;
