# upi-paise-matcher

Confirm UPI payments automatically, without a payment gateway.

Every order gets a payable amount that no other open order is using: the bill minus 1 to 99 paise. A bank alert for exactly that amount, arriving inside a short window, confirms the order. Anything late, doubled or unclear goes to a review queue instead of being guessed at.

No dependencies. Plain Node 20 or newer. 21 tests, `npm test`.

> **Status: reference code, not a product.** This is the matching core and nothing else: no server, no database, no UI, and no real alert source. Read [Limitations](#limitations) before you build on it.

## The problem

A small restaurant, shop or service takes a UPI payment. The money is already in the owner's own account, so nothing is lost and no fee is paid. But the order cannot move until someone opens the phone, finds the credit and marks it paid.

A payment gateway solves that with a webhook. It also takes a cut of every order, settles a day or two later, and needs a registered business, documents and KYC. For a vendor doing ₹40,000 a month, that is real money for one feature: knowing that the payment arrived.

So the confirmation has to come from somewhere else. The bank already tells the vendor every time money lands: an SMS, an email, a notification from the bank app. This repo is the part that takes those messages and decides, safely, which order each one paid for.

## How it works

1. **The order gets a unique amount.** The bill is ₹250.00. The order is created for ₹249.62: the same bill, minus a 38 paise discount. No other open order is allowed to use ₹249.62. That amount is the order's fingerprint, and it needs no reference code typed by the customer.
2. **The customer pays that amount.** A dynamic UPI QR encodes the vendor's own UPI ID and the exact amount, so the app fills both in. Money goes straight to the vendor's account. No gateway is in the path.
3. **An alert arrives.** A forwarded bank email, an SMS, a notification from the bank app, or a person typing it in. Each alert gives an amount, a bank reference (UTR) and a time.
4. **The matcher decides.** Exactly one open order with that amount, inside the window, with a UTR nobody has used: confirmed. Late, doubled, shared by two orders, or close but not exact: review queue. Nothing related: ignored.
5. **A human settles what is left.** The review queue shows the amount, the UTR, why it did not match, and the order it probably belongs to. One click confirms or rejects it.

The 1 to 99 paise discount is real money given away: at most ₹0.99 per order, and it buys the uniqueness. That is the whole trick.

## What is in the repo

```
src/paybox.js        the store and the matching rules
src/upi-uri.js       builds the upi:// deep link that a QR code encodes
src/index.js         public exports
test/                21 tests, node:test, no dependencies
examples/demo.js     a full run-through with fake data
docs/alert-sources.md  how to get alerts in, per platform, and what breaks
```

## Quick start

```bash
node --version    # 20 or newer
npm test          # runs every test, no install needed
npm run demo      # prints a full order -> alert -> confirm run
```

There is nothing to install. The tests use the Node test runner that ships with Node.

## Using it

```js
import { PayBox, buildUpiUri, formatPaise } from './src/index.js';

const box = new PayBox({ windowMinutes: 5 });

// 1. Create the order. ₹250.00 becomes something like ₹249.62.
const order = box.createOrder({ baseAmountPaise: 25000, note: 'Table 4' });

// 2. Put this in the QR code the customer scans.
const uri = buildUpiUri({
  payeeVpa: 'shop@yourbank',
  payeeName: 'My Shop',
  amountPaise: order.payableAmountPaise,
  note: order.id,
  transactionRef: order.id,
});

// 3. Feed every incoming credit to the matcher.
const result = box.ingestAlert({
  amountPaise: 24962,
  utr: '415612345678',
  receivedAt: new Date(),
  source: 'bank-email',
});

result.decision; // 'confirmed' | 'review' | 'ignore'
result.reason;   // 'matched_amount_and_window', 'late_payment', ...
```

If `decision` is `review`, the alert is in `box.listReview()` and the order is waiting. Settle it when the owner has checked the bank app:

```js
box.resolveReview({ orderId: order.id, decision: 'confirm', note: 'seen in bank app' });
```

### Matching rules

In order. The first rule that fits wins.

| # | Situation | Result |
|---|---|---|
| 1 | The UTR was already used | ignore `duplicate_utr` |
| 2 | Exactly one open order owns this amount, inside its window | **confirmed** `matched_amount_and_window` |
| 3 | The amount fits more than one order | review `ambiguous_shared_amount` |
| 4 | The order is already in the review queue | review `order_already_in_review` |
| 5 | This amount was already paid | review `duplicate_payment` |
| 6 | The order is ours but the window has passed | review `late_payment` |
| 7 | The credit is older than the order | review `alert_before_window` |
| 8 | The customer paid the round amount, no discount | review `paid_without_discount` |
| 9 | Within ₹1 of an order's amount, not exact | review `near_miss_amount` |
| 10 | Nothing in our records | ignore `no_matching_order` |

Only rule 2 confirms anything on its own. Everything else either waits for a human or is dropped.

## Plugging in your own alert source

The matcher does not read bank messages. You write a small adapter that turns one message into one call:

```js
function handleBankEmail(email) {
  const credit = parseCredit(email);       // your parser: amount, utr, time
  if (!credit) return;                     // not a credit, or not a bank alert
  box.ingestAlert({
    amountPaise: credit.amountPaise,
    utr: credit.utr,
    receivedAt: credit.receivedAt,
    source: 'bank-email',
  });
}
```

The realistic sources, and what each one costs you, are in [docs/alert-sources.md](docs/alert-sources.md).

## Limitations

Read these before trusting it with money.

- **It trusts the alert, not the bank.** Nothing here asks the bank whether the money really arrived. If your alert source is wrong, late or missing, the matcher is wrong, late or missing. It is a fast way to read a signal you already have, not a substitute for the bank's own record.
- **Alerts are unreliable.** SMS parsing breaks when a bank changes its wording. Android notification access can be revoked by the OS. Forwarded email can land late or in spam. iOS does not let an app read another app's notifications at all. Every source needs a fallback and a way to notice it has gone quiet.
- **Latency is minutes, not milliseconds.** Bank SMS and email arrive seconds to minutes after the credit. A customer standing at the counter will wait. Show "confirming" in the UI, not a spinner that implies instant.
- **Refunds and partial payments are not handled.** A refund is a debit and never comes through here. A part payment lands in review as a near miss at best.
- **UPI only.** The amount fingerprint works for any credit feed, but the QR and the assumptions are UPI.
- **99 orders per amount.** The discount range is 1 to 99 paise, so at most 99 orders can share one bill amount at the same time. Past that, `createOrder` throws instead of reusing an amount. For a busy counter, widen the range to ₹1 steps as well.
- **Reused amounts after expiry.** Once an order expires, its amount can be given to a new order. A very late payment for the old order can then look like a payment for the new one. The matcher sends that to review only while both are still inside the late window.
- **The store is in memory.** Restart and you lose every order and the UTR index. The interface is deliberately small so you can put a database behind it, but you have to do that.
- **No authentication, no rate limiting, no server.** `ingestAlert` is a function call. Anyone who can reach your adapter can create orders and fake credits, so the endpoint that calls it has to be yours and private.
- **One UPI ID per vendor.** Money goes to the vendor's own account. If a payment lands in the wrong account, nothing here knows.

## Before you run this with real money

- Test with small amounts and your own account first.
- Keep a manual confirm button. It is the fallback for every failure above, and the reason the review queue exists.
- Log every alert as it arrived, raw, before parsing. When two numbers disagree, the raw message is the only evidence.
- Do not treat a confirmed order as a settled payment if the amount is large enough that you would check by hand anyway.

## License

MIT. See [LICENSE](LICENSE).
