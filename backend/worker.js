/* =====================================================================
   HEART United Foundation · payments worker (Cloudflare Worker)

   What this file does, in plain English
   1. /api/checkout        The home page or donate page sends the gift (one
                           fund or a split). We check it, save it as
                           "pending" and return a key that shows Stripe's
                           secure card form right there on our page.
   2. /api/stripe-webhook  Stripe tells us a payment really happened. Only
                           then do we mark the gift "succeeded" and email
                           the receipt, which lists every part of a split.

   Rules this code enforces
   * The browser is never trusted: amounts and funds are checked again here.
   * Zakat can only go to the Zakat fund.
   * Card numbers never reach HEART; Stripe handles them.
   * The same Stripe message can arrive twice; it is only processed once.

   Settings (Cloudflare secrets, never in code)
   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SITE_URL, EMAIL_API_KEY
   Database binding: DB (the D1 database built from schema.sql)
   ===================================================================== */

import Stripe from 'stripe';

const MAX_LINES = 6;          // a gift can be split into at most 6 parts
const MIN_CENTS = 100;        // every part is at least $1

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/checkout')       return startCheckout(request, env);
    if (request.method === 'POST' && url.pathname === '/api/stripe-webhook') return stripeWebhook(request, env);
    return new Response('Not found', { status: 404 });
  },
};

// Stripe client that works inside Cloudflare Workers.
const stripeFor = env => new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });

// Short random ids with a readable prefix, e.g. don_k3j9x2p8q1.
// Weekly gifts are charged on Thursday or Friday (JavaScript counts Sunday as 0).
const WEEKDAYS = { thu: 4, fri: 5 };

// Unix time of the next Thursday or Friday at 16:00 UTC (10 AM Central in winter, 11 AM in summer).
// Stripe needs this in the future and within one week, which it always is.
function nextWeekday(dayNumber) {
  const d = new Date();
  d.setUTCHours(16, 0, 0, 0);
  let add = (dayNumber - d.getUTCDay() + 7) % 7;
  if (add === 0 && d.getTime() <= Date.now()) add = 7;   // today, but 16:00 has passed: next week
  d.setUTCDate(d.getUTCDate() + add);
  return Math.floor(d.getTime() / 1000);
}

const newId = prefix => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });


/* ---------------------------------------------------------------------
   STEP 1 · CHECK THE GIFT
   lines = [{ type: 'zakat', fund: 'zakat', cents: 2500 }, ...]
   Returns an error message, or null when everything is fine.
   --------------------------------------------------------------------- */
async function checkLines(lines, env) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_LINES) return `Choose between 1 and ${MAX_LINES} funds.`;

  const { results } = await env.DB.prepare('SELECT id FROM funds WHERE active = 1').all();
  const openFunds = new Set(results.map(r => r.id));

  for (const l of lines) {
    if (!Number.isInteger(l.cents) || l.cents < MIN_CENTS) return 'Each part must be a whole amount of at least $1.';
    if (!['general', 'sadaqah', 'zakat'].includes(l.type))  return 'Unknown gift type.';
    if (!openFunds.has(l.fund))                             return 'Unknown fund.';
    if ((l.type === 'zakat') !== (l.fund === 'zakat'))      return 'Zakat can only go to the Zakat fund.';
  }
  return null;
}


/* ---------------------------------------------------------------------
   STEP 2 · SAVE IT AS PENDING AND OPEN STRIPE CHECKOUT
   --------------------------------------------------------------------- */
async function startCheckout(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !body.email) return json({ error: 'Email is required for your receipt.' }, 400);

  const problem = await checkLines(body.lines, env);
  if (problem) return json({ error: problem }, 400);

  const linesTotal = body.lines.reduce((sum, l) => sum + l.cents, 0);
  const feeCents   = Number.isInteger(body.fee_cents) && body.fee_cents > 0 ? body.fee_cents : 0;
  const total      = linesTotal + feeCents;
  const repeat     = ['weekly', 'monthly'].includes(body.frequency) ? body.frequency : null;   // null = one time
  const day        = repeat === 'weekly' && WEEKDAYS[body.day] ? body.day : null;   // weekly on a chosen Thursday/Friday

  // Find the donor by email, or create them.
  const donorId = (await env.DB.prepare('SELECT id FROM donors WHERE email = ?').bind(body.email).first('id')) || newId('dnr');
  await env.DB.prepare(
    `INSERT INTO donors (id, email, first_name, last_name) VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name`
  ).bind(donorId, body.email, body.first_name || null, body.last_name || null).run();

  const stripe = stripeFor(env);
  const product = { name: 'Gift to H.E.A.R.T. United Foundation' };

  if (repeat) {
    // Weekly or monthly: remember the split once; every payment re-uses it (see invoice.paid below).
    const recId = newId('rec');
    await env.DB.prepare('INSERT INTO recurring_gifts (id, donor_id, frequency, weekday, lines_json) VALUES (?, ?, ?, ?, ?)')
      .bind(recId, donorId, repeat, day, JSON.stringify({ lines: body.lines, fee_cents: feeCents })).run();

    const subscription = { metadata: { recurring_id: recId } };
    if (day) {
      // Weekly on a chosen day: nothing is taken today; the first charge is on the next
      // Thursday/Friday, then every week. (Weekly without a day: charged today, then every 7 days.)
      subscription.billing_cycle_anchor = nextWeekday(WEEKDAYS[day]);
      subscription.proration_behavior = 'none';
    }
    const session = await stripe.checkout.sessions.create({
      ui_mode: 'embedded_page',   // Stripe's secure form, shown inside our page
      mode: 'subscription',
      customer_email: body.email,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: total,
                     recurring: { interval: repeat === 'weekly' ? 'week' : 'month' }, product_data: product } }],
      subscription_data: subscription,
      return_url: `${env.SITE_URL}/thank-you?session_id={CHECKOUT_SESSION_ID}`,
    });
    return json({ client_secret: session.client_secret });
  }

  // One-time: save the donation and its parts together (all or nothing).
  const donationId = newId('don');
  const saveLine = env.DB.prepare('INSERT INTO gift_lines (donation_id, gift_type, fund_id, amount_cents) VALUES (?, ?, ?, ?)');
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO donations (id, donor_id, total_cents, fee_cents, frequency, channel, need_id)
       VALUES (?, ?, ?, ?, 'once', 'stripe', ?)`
    ).bind(donationId, donorId, total, feeCents, body.need_id || null),
    ...body.lines.map(l => saveLine.bind(donationId, l.type, l.fund, l.cents)),
  ]);

  // One payment for the whole gift. Stripe only knows the total; the split lives in our database.
  const session = await stripe.checkout.sessions.create({
    ui_mode: 'embedded_page',     // Stripe's secure form, shown inside our page
    mode: 'payment',
    submit_type: 'donate',        // the button says "Donate"
    customer_email: body.email,
    line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: total, product_data: product } }],
    metadata: { donation_id: donationId },
    return_url: `${env.SITE_URL}/thank-you?session_id={CHECKOUT_SESSION_ID}`,
  });
  await env.DB.prepare('UPDATE donations SET provider_ref = ? WHERE id = ?').bind(session.id, donationId).run();
  return json({ client_secret: session.client_secret });
}


/* ---------------------------------------------------------------------
   STEP 3 · STRIPE CONFIRMS THE PAYMENT
   --------------------------------------------------------------------- */
async function stripeWebhook(request, env) {
  const stripe = stripeFor(env);

  // 1. Prove the message really came from Stripe.
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      await request.text(), request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET,
      undefined, Stripe.createSubtleCryptoProvider());
  } catch {
    return new Response('Bad signature', { status: 400 });
  }

  // 2. Process each message once, even if Stripe sends it again.
  const first = await env.DB.prepare('INSERT OR IGNORE INTO webhook_events (id, provider) VALUES (?, ?)')
    .bind(event.id, 'stripe').run();
  if (first.meta.changes === 0) return new Response('Already handled');

  // 3. Do the work. If anything fails, forget the message so Stripe's automatic retry can try again.
  try {
    await handleStripeEvent(event, stripe, env);
  } catch (err) {
    await env.DB.prepare('DELETE FROM webhook_events WHERE id = ?').bind(event.id).run();
    return new Response('Retry later', { status: 500 });
  }
  return new Response('OK');
}

async function handleStripeEvent(event, stripe, env) {
  const obj = event.data.object;

  // One-time gift paid: pending -> succeeded, then send the receipt.
  if (event.type === 'checkout.session.completed' && obj.mode === 'payment' && obj.payment_status === 'paid') {
    // provider_ref becomes the payment id, so a later refund can find this donation.
    const done = await env.DB.prepare(
      `UPDATE donations SET status = 'succeeded', confirmed_at = datetime('now'), provider_ref = ?
       WHERE id = ? AND status = 'pending'`
    ).bind(obj.payment_intent, obj.metadata.donation_id).run();
    if (done.meta.changes === 1) await sendReceipt(obj.metadata.donation_id, env);
  }

  // A weekly or monthly payment: create this payment's donation with the same split, then send the receipt.
  // (Newer Stripe versions keep the subscription id under invoice.parent.)
  const subId = obj.subscription || obj.parent?.subscription_details?.subscription;
  if (event.type === 'invoice.paid' && subId && obj.amount_paid > 0) {
    const sub = await stripe.subscriptions.retrieve(subId);
    const rec = await env.DB.prepare('SELECT * FROM recurring_gifts WHERE id = ?').bind(sub.metadata.recurring_id).first();
    if (rec) {
      const { lines, fee_cents } = JSON.parse(rec.lines_json);
      const donationId = newId('don');
      const saveLine = env.DB.prepare('INSERT INTO gift_lines (donation_id, gift_type, fund_id, amount_cents) VALUES (?, ?, ?, ?)');
      await env.DB.batch([
        env.DB.prepare('UPDATE recurring_gifts SET provider_sub_id = ? WHERE id = ?').bind(sub.id, rec.id),
        env.DB.prepare(
          `INSERT INTO donations (id, donor_id, total_cents, fee_cents, frequency, channel, status, provider_ref, recurring_id, confirmed_at)
           VALUES (?, ?, ?, ?, ?, 'stripe', 'succeeded', ?, ?, datetime('now'))`
        ).bind(donationId, rec.donor_id, obj.amount_paid, fee_cents, rec.frequency, obj.id, rec.id),
        ...lines.map(l => saveLine.bind(donationId, l.type, l.fund, l.cents)),
      ]);
      await sendReceipt(donationId, env);
    }
  }

  // Refund of a one-time gift: mark it, so fund totals stay correct.
  // (Refunds of a weekly or monthly payment are matched by staff in the portal.)
  if (event.type === 'charge.refunded') {
    await env.DB.prepare(`UPDATE donations SET status = 'refunded' WHERE provider_ref = ?`)
      .bind(obj.payment_intent).run();
  }
}


/* ---------------------------------------------------------------------
   STEP 4 · THE RECEIPT (lists every part of the gift)
   --------------------------------------------------------------------- */
async function sendReceipt(donationId, env) {
  const d = await env.DB.prepare(
    `SELECT d.*, r.email, r.first_name FROM donations d JOIN donors r ON r.id = d.donor_id WHERE d.id = ?`
  ).bind(donationId).first();
  const { results: lines } = await env.DB.prepare(
    `SELECT l.gift_type, f.name AS fund, l.amount_cents FROM gift_lines l JOIN funds f ON f.id = l.fund_id WHERE l.donation_id = ?`
  ).bind(donationId).all();

  const receipt = await env.DB.prepare('INSERT INTO receipts (donation_id, sent_at) VALUES (?, datetime(\'now\')) RETURNING number')
    .bind(donationId).first('number');

  const usd = cents => `$${(cents / 100).toFixed(2)}`;
  const label = { general: 'General', sadaqah: 'Sadaqah', zakat: 'Zakat' };
  const text = [
    `Dear ${d.first_name || 'friend'},`,
    ``,
    `Thank you for your gift of ${usd(d.total_cents)} (receipt HEART-${String(receipt).padStart(6, '0')}).`,
    `It was divided as you asked:`,
    ...lines.map(l => `  • ${label[l.gift_type]} · ${l.fund}: ${usd(l.amount_cents)}`),
    ...(d.fee_cents ? [`  • Card fee cover: ${usd(d.fee_cents)}`] : []),
    ``,
    `Zakat is kept in HEART's separate Zakat fund and goes 100% to eligible people.`,
    `No goods or services were provided in exchange for this gift.`,
    // Until the IRS recognizes HEART as a 501(c)(3), receipts must not call gifts tax-deductible.
    `H.E.A.R.T. United Foundation is not yet recognized as tax-exempt; this gift is not currently tax-deductible.`,
  ].join('\n');

  // Any email service works here (Postmark, Resend, Amazon SES). One HTTPS call, no card data.
  await fetch('https://api.email-provider.example/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.EMAIL_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: d.email, subject: 'Your gift to HEART: receipt', text }),
  });
}
