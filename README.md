# HEART United Foundation · website mockup

A clickable preview of the HEART website. All people, needs and figures are **samples**. No payment can be taken, and no form sends anything.

## Open it

Double-click `index.html`. It opens in any browser (Chrome, Safari, Edge). No install and no server needed.

The **Preview options** button (bottom-left) switches between releases R1–R5 and opens the demo staff portal.

## What is in this folder

| File | What it is |
|---|---|
| `index.html` | The whole mockup: pages, design and behaviour, with comments in plain English. |
| `backend/schema.sql` | The database design (Cloudflare D1 / SQLite): donors, donations, split gift lines, receipts and videos. |
| `backend/worker.js` | The payments code (Cloudflare Worker + Stripe): checks a gift, opens Stripe Checkout, confirms payment and sends the receipt. |

## How a split gift works

A donor gives **$100** and splits it: $25 General, $25 Sadaqah, $25 Zakat, $25 Education.

1. **Donate page:** the donor picks **Split my gift**, chooses the funds and enters an amount for each. The total is the sum of the parts.
2. **One payment:** Stripe charges $100 once. Stripe only sees the total.
3. **Saved automatically:** HEART's database stores one *donation* ($100) and four *gift lines* (type, fund and amount). The database refuses Zakat going to any fund except the Zakat fund.
4. **Confirmed only by Stripe:** the gift becomes "succeeded" only when Stripe's signed message (webhook) arrives. A repeated message is ignored.
5. **Receipt:** the email lists every part, says no goods or services were given, and does not claim tax-deductibility until HEART has 501(c)(3) status.
6. **Weekly or monthly:** the same split repeats, with a new receipt each time. A weekly gift is charged today and every 7 days, or every Thursday/Friday when the donor picks that day in the Thursday & Friday box (first charge on the next one of those days).
7. **Reports:** `fund_totals` shows how much each fund received.

## Videos: record once, publish everywhere

Each video is one row in the `videos` table. The same 30-second vertical file is posted as a YouTube Short, an Instagram Reel and a Facebook Reel. The website plays the YouTube copy only when someone taps play, so pages stay fast. Real people appear only with signed consent. AI-made explainers are labelled as AI-made.

## Before going live

- Attorney review of Terms, Privacy, Donation terms and Legal & Disclosures.
- Stripe account in HEART's name, kept in test mode until approved.
- Real names, photos, logo approval, contact email and social links.
