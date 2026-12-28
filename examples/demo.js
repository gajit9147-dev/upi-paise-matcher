/**
 * A run-through of the whole idea with fake data. No network, no real UPI ID.
 *
 *   npm run demo
 */

import { PayBox, buildUpiUri, formatPaise, ORDER, DECISION } from '../src/index.js';

const clock = () => new Date('2026-01-01T12:00:00.000Z');
const box = new PayBox({ now: clock, random: () => 0.4 });

// 1. A customer orders. ₹250 on the bill.
const order = box.createOrder({ baseAmountPaise: 25000, note: 'Table 4', reference: 'bill-1042' });
console.log(`Bill:     ${formatPaise(order.baseAmountPaise)}`);
console.log(`Discount: ${order.discountPaise} paise`);
console.log(`Pay:      ${formatPaise(order.payableAmountPaise)}  <- this amount is the fingerprint`);

// 2. That amount goes into the QR the customer scans.
console.log(
  '\nQR payload:\n  ' +
    buildUpiUri({
      payeeVpa: 'demo-shop@upi',
      payeeName: 'Demo Shop',
      amountPaise: order.payableAmountPaise,
      note: `Order ${order.id}`,
      transactionRef: order.id,
    }),
);

// 3. Two minutes later an alert arrives from the bank.
const onTime = box.ingestAlert({
  amountPaise: order.payableAmountPaise,
  utr: '415612345678',
  receivedAt: new Date('2026-01-01T12:02:00.000Z'),
  source: 'sms',
});
console.log(`\nAlert 1 -> ${onTime.decision} (${onTime.reason})`);
console.log(`Order status: ${box.getOrder(order.id).status}`);

// 4. The same alert again, because alert sources repeat themselves.
const duplicate = box.ingestAlert({
  amountPaise: order.payableAmountPaise,
  utr: '415612345678',
  receivedAt: new Date('2026-01-01T12:02:00.000Z'),
  source: 'sms',
});
console.log(`Alert 2 -> ${duplicate.decision} (${duplicate.reason})`);

// 5. A second order whose payment lands after its window closed.
const late = box.createOrder({ baseAmountPaise: 12000, note: 'Table 7' });
const lateResult = box.ingestAlert({
  amountPaise: late.payableAmountPaise,
  utr: '415687654321',
  receivedAt: new Date('2026-01-01T12:40:00.000Z'),
  source: 'email',
});
console.log(`\nAlert 3 -> ${lateResult.decision} (${lateResult.reason})`);
console.log('Review queue:', box.listReview().map((item) => `${item.orderId} ${item.reason}`));

// 6. The owner looks at the bank app and settles it.
box.resolveReview({ orderId: late.id, decision: 'confirm', note: 'seen in bank app' });
console.log(`Order ${late.id} is now ${box.getOrder(late.id).status}`);

console.log('\nOrders:', box.listOrders().map((o) => `${o.id} ${o.status} ${formatPaise(o.payableAmountPaise)}`));
console.log('Decisions used:', Object.values(DECISION).join(', '), '| statuses:', Object.values(ORDER).join(', '));
