import test from 'node:test';
import assert from 'node:assert/strict';

import { PayBox, PayBoxError, ORDER, DECISION, REASON, formatPaise } from '../src/paybox.js';

const BASE = 25000; // ₹250.00
const START = '2026-01-01T10:00:00.000Z';

/** A clock we can move by hand, so time windows are testable. */
function makeClock(start = START) {
  let current = new Date(start);
  const now = () => new Date(current);
  now.advance = (ms) => {
    current = new Date(current.getTime() + ms);
  };
  return now;
}

function makeBox(options = {}) {
  const clock = makeClock(options.start);
  const box = new PayBox({ now: clock, random: () => 0, ...options });
  return { box, clock };
}

test('an order is created with a 1-99 paise discount', () => {
  const { box } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE, note: 'Table 4' });

  assert.equal(order.baseAmountPaise, BASE);
  assert.ok(order.discountPaise >= 1 && order.discountPaise <= 99);
  assert.equal(order.payableAmountPaise, BASE - order.discountPaise);
  assert.equal(order.status, ORDER.OPEN);
  assert.equal(formatPaise(order.payableAmountPaise), '₹249.99');
});

test('two open orders on the same bill get different payable amounts', () => {
  const { box } = makeBox();
  const first = box.createOrder({ baseAmountPaise: BASE });
  const second = box.createOrder({ baseAmountPaise: BASE });

  assert.notEqual(first.payableAmountPaise, second.payableAmountPaise);
});

test('the 100th open order on one amount is refused instead of reusing an amount', () => {
  const { box } = makeBox();
  for (let i = 0; i < 99; i += 1) box.createOrder({ baseAmountPaise: BASE });

  assert.throws(
    () => box.createOrder({ baseAmountPaise: BASE }),
    (error) => error instanceof PayBoxError && error.code === 'no_unique_amount',
  );
});

test('a matching credit inside the window confirms the order', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(60_000);

  const result = box.ingestAlert({
    amountPaise: order.payableAmountPaise,
    utr: '415612345678',
    receivedAt: clock(),
    source: 'sms',
  });

  assert.equal(result.decision, DECISION.CONFIRMED);
  assert.equal(result.reason, REASON.MATCHED);
  assert.equal(result.orderId, order.id);

  const after = box.getOrder(order.id);
  assert.equal(after.status, ORDER.CONFIRMED);
  assert.equal(after.utr, '415612345678');
  assert.equal(after.confirmedBy, 'alert');
});

test('the same UTR is ignored the second time it arrives', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30_000);

  const payload = { amountPaise: order.payableAmountPaise, utr: '415600000001', receivedAt: clock() };
  assert.equal(box.ingestAlert(payload).decision, DECISION.CONFIRMED);

  const again = box.ingestAlert(payload);
  assert.equal(again.decision, DECISION.IGNORE);
  assert.equal(again.reason, REASON.DUPLICATE_UTR);
  assert.equal(again.orderId, order.id);
});

test('one UTR cannot pay for two orders', () => {
  const { box, clock } = makeBox();
  const first = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(10_000);
  box.ingestAlert({ amountPaise: first.payableAmountPaise, utr: '415600000002', receivedAt: clock() });

  clock.advance(10_000);
  const second = box.createOrder({ baseAmountPaise: BASE });
  const result = box.ingestAlert({
    amountPaise: second.payableAmountPaise,
    utr: '415600000002',
    receivedAt: clock(),
  });

  assert.equal(result.decision, DECISION.IGNORE);
  assert.equal(result.reason, REASON.DUPLICATE_UTR);
  assert.equal(box.getOrder(second.id).status, ORDER.OPEN);
});

test('a credit after the window goes to review, not to confirmed', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(20 * 60_000); // 20 minutes later, window was 5

  const result = box.ingestAlert({ amountPaise: order.payableAmountPaise, utr: '415600000003', receivedAt: clock() });

  assert.equal(result.decision, DECISION.REVIEW);
  assert.equal(result.reason, REASON.LATE_PAYMENT);
  assert.equal(box.getOrder(order.id).status, ORDER.REVIEW);
  assert.equal(box.listReview().length, 1);
});

test('a credit older than the order goes to review', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  const earlier = new Date(clock().getTime() - 10 * 60_000);

  const result = box.ingestAlert({
    amountPaise: order.payableAmountPaise,
    utr: '415600000004',
    receivedAt: earlier,
  });

  assert.equal(result.decision, DECISION.REVIEW);
  assert.equal(result.reason, REASON.BEFORE_WINDOW);
});

test('an amount shared by an expired and a live order is never auto-confirmed', () => {
  const { box, clock } = makeBox();
  const old = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(6 * 60_000);
  box.expireOrders();

  // With the same seed the new order picks the same amount the expired one had.
  const fresh = box.createOrder({ baseAmountPaise: BASE });
  assert.equal(fresh.payableAmountPaise, old.payableAmountPaise);
  clock.advance(30_000);

  const result = box.ingestAlert({
    amountPaise: fresh.payableAmountPaise,
    utr: '415600000005',
    receivedAt: clock(),
  });

  assert.equal(result.decision, DECISION.REVIEW);
  assert.equal(result.reason, REASON.AMBIGUOUS_SHARED_AMOUNT);
  assert.deepEqual(
    box.listReview()[0].candidateOrderIds.sort(),
    [old.id, fresh.id].sort(),
  );
});

test('a second credit for an order already in review stays in review', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30 * 60_000);
  box.ingestAlert({ amountPaise: order.payableAmountPaise, utr: '415600000006', receivedAt: clock() });

  const second = box.ingestAlert({
    amountPaise: order.payableAmountPaise,
    utr: '415600000007',
    receivedAt: clock(),
  });

  assert.equal(second.decision, DECISION.REVIEW);
  assert.equal(second.reason, REASON.ORDER_ALREADY_IN_REVIEW);
});

test('a second credit on a paid amount is flagged as a duplicate payment', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30_000);
  box.ingestAlert({ amountPaise: order.payableAmountPaise, utr: '415600000008', receivedAt: clock() });

  const again = box.ingestAlert({
    amountPaise: order.payableAmountPaise,
    utr: '415600000009',
    receivedAt: clock(),
  });

  assert.equal(again.decision, DECISION.REVIEW);
  assert.equal(again.reason, REASON.DUPLICATE_PAYMENT);
});

test('paying the round amount without the discount goes to review', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30_000);

  const result = box.ingestAlert({ amountPaise: BASE, utr: '415600000010', receivedAt: clock() });

  assert.equal(result.decision, DECISION.REVIEW);
  assert.equal(result.reason, REASON.PAID_WITHOUT_DISCOUNT);
  assert.equal(result.orderId, order.id);
});

test('an amount close to an order goes to review as a near miss', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30_000);

  const result = box.ingestAlert({
    amountPaise: order.payableAmountPaise - 50,
    utr: '415600000011',
    receivedAt: clock(),
  });

  assert.equal(result.decision, DECISION.REVIEW);
  assert.equal(result.reason, REASON.NEAR_MISS);
});

test('an unrelated amount is ignored', () => {
  const { box } = makeBox();
  box.createOrder({ baseAmountPaise: BASE });

  const result = box.ingestAlert({ amountPaise: 12345, utr: '415600000012' });

  assert.equal(result.decision, DECISION.IGNORE);
  assert.equal(result.reason, REASON.NO_MATCH);
  assert.equal(box.listReview().length, 0);
});

test('expireOrders closes orders whose window has passed', () => {
  const { box, clock } = makeBox();
  box.createOrder({ baseAmountPaise: BASE });
  clock.advance(6 * 60_000);

  assert.equal(box.expireOrders(), 1);
  assert.equal(box.listOrders({ status: ORDER.EXPIRED }).length, 1);
  assert.equal(box.expireOrders(), 0);
});

test('a human confirming a review item marks the order paid', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30 * 60_000);
  box.ingestAlert({ amountPaise: order.payableAmountPaise, utr: '415600000013', receivedAt: clock() });

  const item = box.resolveReview({ orderId: order.id, decision: 'confirm', note: 'checked bank app' });

  assert.equal(item.status, 'resolved');
  assert.equal(item.resolution, 'confirm');
  const after = box.getOrder(order.id);
  assert.equal(after.status, ORDER.CONFIRMED);
  assert.equal(after.utr, '415600000013');
  assert.equal(after.confirmedBy, 'manual');
  assert.equal(box.listReview().length, 0);
});

test('a human rejecting a review item closes the order', () => {
  const { box, clock } = makeBox();
  const order = box.createOrder({ baseAmountPaise: BASE });
  clock.advance(30 * 60_000);
  box.ingestAlert({ amountPaise: order.payableAmountPaise, utr: '415600000014', receivedAt: clock() });

  box.resolveReview({ orderId: order.id, decision: 'reject', note: 'not this customer' });

  const after = box.getOrder(order.id);
  assert.equal(after.status, ORDER.EXPIRED);
  assert.equal(after.closedReason, 'rejected_in_review');
  assert.equal(after.utr, null);
});

test('bad input is rejected instead of guessed at', () => {
  const { box } = makeBox();

  assert.throws(() => box.createOrder({ baseAmountPaise: 249.99 }), /whole number of paise/);
  assert.throws(() => box.createOrder({ baseAmountPaise: 50 }), /at least 100/);
  assert.throws(() => box.ingestAlert({ amountPaise: 1000, utr: '   ' }), /non-empty string/);
  assert.throws(() => box.ingestAlert({ amountPaise: 10.5, utr: 'x' }), /whole number of paise/);
  assert.throws(() => box.resolveReview({ orderId: 'ord_9999', decision: 'maybe' }), /confirm.*reject/);
});
