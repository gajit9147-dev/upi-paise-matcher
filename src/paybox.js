/**
 * PayBox core: match incoming UPI credits to orders without a payment gateway.
 *
 * The trick is the amount itself. Instead of asking the customer to type a
 * reference code, every order gets a payable amount that no other open order is
 * using: the base amount minus a discount of 1 to 99 paise. A credit of exactly
 * that amount, seen shortly after the order was created, can only belong to
 * that order.
 *
 * Everything is integer paise. 1 rupee = 100 paise.
 *
 * The store is in memory on purpose. Swap it for your database; the matching
 * rules are the part worth reading.
 */

export const ORDER = Object.freeze({
  OPEN: 'open',
  CONFIRMED: 'confirmed',
  REVIEW: 'review',
  EXPIRED: 'expired',
});

export const DECISION = Object.freeze({
  CONFIRMED: 'confirmed',
  REVIEW: 'review',
  IGNORE: 'ignore',
});

/** Why a decision came out the way it did. Useful in logs and in the review queue. */
export const REASON = Object.freeze({
  MATCHED: 'matched_amount_and_window',
  DUPLICATE_UTR: 'duplicate_utr',
  AMBIGUOUS_SHARED_AMOUNT: 'ambiguous_shared_amount',
  ORDER_ALREADY_IN_REVIEW: 'order_already_in_review',
  DUPLICATE_PAYMENT: 'duplicate_payment',
  LATE_PAYMENT: 'late_payment',
  BEFORE_WINDOW: 'alert_before_window',
  PAID_WITHOUT_DISCOUNT: 'paid_without_discount',
  NEAR_MISS: 'near_miss_amount',
  NO_MATCH: 'no_matching_order',
});

export class PayBoxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PayBoxError';
    this.code = code;
  }
}

/** 24999 -> "₹249.99". Only for display and error messages. */
export function formatPaise(paise) {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}₹${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

const MIN_BASE_PAISE = 100; // ₹1.00, so the discounted amount stays above zero
const MAX_DISCOUNT_PAISE = 99;

function requireIntegerPaise(value, field) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new PayBoxError(
      'invalid_amount',
      `${field} must be a positive whole number of paise (integers only, no floats).`,
    );
  }
  return value;
}

function requireUtr(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PayBoxError('invalid_utr', 'utr must be a non-empty string: the bank reference of the credit.');
  }
  return value.trim();
}

function toDate(value, field) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new PayBoxError('invalid_date', `${field} is not a valid date.`);
  }
  return date;
}

export class PayBox {
  #orders = new Map(); // orderId -> order
  #byPayable = new Map(); // payableAmountPaise -> Set<orderId>
  #utr = new Map(); // utr -> orderId that it paid for
  #review = []; // review queue, oldest first
  #alerts = []; // every alert seen, with the decision it got
  #counters = new Map(); // id counters, one per prefix

  #windowMs;
  #lateMs;
  #skewMs;
  #nearMissPaise;
  #random;
  #now;

  /**
   * @param {object} [options]
   * @param {number} [options.windowMinutes=5]      how long an order accepts a payment
   * @param {number} [options.lateWindowHours=24]   how far back a credit can be and still reach review
   * @param {number} [options.clockSkewSeconds=120] tolerance for a bank clock that is behind yours
   * @param {number} [options.nearMissPaise=100]    how close an amount can be and still reach review
   * @param {() => number} [options.random]         seed source, inject for deterministic tests
   * @param {() => Date} [options.now]              clock, inject for tests
   */
  constructor(options = {}) {
    const {
      windowMinutes = 5,
      lateWindowHours = 24,
      clockSkewSeconds = 120,
      nearMissPaise = 100,
      random = Math.random,
      now = () => new Date(),
    } = options;

    if (!(windowMinutes > 0)) throw new PayBoxError('invalid_option', 'windowMinutes must be greater than zero.');
    if (!(lateWindowHours > 0)) throw new PayBoxError('invalid_option', 'lateWindowHours must be greater than zero.');
    if (!(clockSkewSeconds >= 0)) throw new PayBoxError('invalid_option', 'clockSkewSeconds cannot be negative.');
    if (!(nearMissPaise >= 0)) throw new PayBoxError('invalid_option', 'nearMissPaise cannot be negative.');

    this.#windowMs = windowMinutes * 60_000;
    this.#lateMs = lateWindowHours * 3_600_000;
    this.#skewMs = clockSkewSeconds * 1_000;
    this.#nearMissPaise = nearMissPaise;
    this.#random = random;
    this.#now = now;
  }

  // ---------------------------------------------------------------- orders

  /**
   * Create an order and give it a payable amount that nobody else is using.
   *
   * @param {object} input
   * @param {number} input.baseAmountPaise  what the customer owes, in paise
   * @param {string} [input.note]           free text, e.g. "Table 4"
   * @param {string} [input.reference]      your own order id from another system
   * @param {number} [input.windowMinutes]  override the window for this order
   * @param {Date|string} [input.createdAt] override the creation time (tests, imports)
   */
  createOrder(input) {
    const baseAmountPaise = requireIntegerPaise(input?.baseAmountPaise, 'baseAmountPaise');
    if (baseAmountPaise < MIN_BASE_PAISE) {
      throw new PayBoxError(
        'invalid_amount',
        `baseAmountPaise must be at least ${MIN_BASE_PAISE} (₹1.00) so a discount still leaves an amount to pay.`,
      );
    }

    const createdAt = toDate(input?.createdAt ?? this.#now(), 'createdAt');
    const windowMs = input?.windowMinutes ? input.windowMinutes * 60_000 : this.#windowMs;
    const discountPaise = this.#pickDiscount(baseAmountPaise);
    const payableAmountPaise = baseAmountPaise - discountPaise;

    const order = {
      id: this.#nextId('ord'),
      reference: input?.reference ?? null,
      note: input?.note ?? '',
      baseAmountPaise,
      discountPaise,
      payableAmountPaise,
      status: ORDER.OPEN,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + windowMs),
      confirmedAt: null,
      confirmedBy: null,
      utr: null,
      closedReason: null,
    };

    this.#orders.set(order.id, order);
    if (!this.#byPayable.has(payableAmountPaise)) this.#byPayable.set(payableAmountPaise, new Set());
    this.#byPayable.get(payableAmountPaise).add(order.id);

    return { ...order };
  }

  getOrder(orderId) {
    const order = this.#orders.get(orderId);
    return order ? { ...order } : null;
  }

  listOrders({ status } = {}) {
    const all = [...this.#orders.values()];
    const filtered = status ? all.filter((order) => order.status === status) : all;
    return filtered.map((order) => ({ ...order }));
  }

  /** Close open orders whose window has passed. Matching works without this call; this only tidies state. */
  expireOrders(at = this.#now()) {
    const when = toDate(at, 'at');
    let closed = 0;
    for (const order of this.#orders.values()) {
      if (order.status === ORDER.OPEN && when > order.expiresAt) {
        order.status = ORDER.EXPIRED;
        order.closedReason = 'window_elapsed';
        closed += 1;
      }
    }
    return closed;
  }

  // ---------------------------------------------------------------- alerts

  /**
   * Feed one incoming credit: a bank SMS, an email alert, a notification, or a
   * person typing it in. Returns what the system decided and why.
   *
   * @param {object} input
   * @param {number} input.amountPaise       the credited amount, in paise
   * @param {string} input.utr               bank reference of the credit (dedupe key)
   * @param {Date|string} [input.receivedAt] when the bank says it arrived
   * @param {string} [input.source]          where this alert came from, for your logs
   */
  ingestAlert(input) {
    const amountPaise = requireIntegerPaise(input?.amountPaise, 'amountPaise');
    const utr = requireUtr(input?.utr);
    const receivedAt = toDate(input?.receivedAt ?? this.#now(), 'receivedAt');
    const source = input?.source ?? 'manual';

    const alert = {
      id: this.#nextId('alt'),
      amountPaise,
      utr,
      receivedAt,
      source,
      recordedAt: this.#now(),
      decision: null,
      reason: null,
      orderId: null,
    };
    this.#alerts.push(alert);

    // 1. One credit can only ever pay for one order.
    const alreadyUsed = this.#utr.get(utr);
    if (alreadyUsed) return this.#decide(alert, DECISION.IGNORE, REASON.DUPLICATE_UTR, alreadyUsed);

    const claimed = this.#ordersAt(amountPaise, receivedAt);
    const live = claimed.filter(
      (order) => order.status === ORDER.OPEN && this.#inWindow(order, receivedAt),
    );

    // 2. The happy path: exactly one open order owns this amount, and we are inside its window.
    if (live.length === 1 && claimed.length === 1) {
      return this.#confirm(alert, live[0]);
    }

    // 3. The amount fits more than one order. Never guess between them.
    if (live.length > 0) {
      return this.#toReview(
        alert,
        live[0],
        REASON.AMBIGUOUS_SHARED_AMOUNT,
        claimed.map((order) => order.id),
      );
    }

    // 4. The order this amount belongs to is already waiting for a human.
    const inReview = claimed.filter((order) => order.status === ORDER.REVIEW);
    if (inReview.length > 0) return this.#toReview(alert, inReview[0], REASON.ORDER_ALREADY_IN_REVIEW);

    // 5. This amount was already paid for. A second credit is a refund decision.
    const alreadyPaid = claimed.filter((order) => order.status === ORDER.CONFIRMED);
    if (alreadyPaid.length > 0) return this.#toReview(alert, alreadyPaid[0], REASON.DUPLICATE_PAYMENT);

    // 6. Inside our records but outside the window: late.
    const late = claimed.filter(
      (order) => order.status === ORDER.EXPIRED || (order.status === ORDER.OPEN && receivedAt > order.expiresAt),
    );
    if (late.length > 0) return this.#toReview(alert, late[0], REASON.LATE_PAYMENT);

    // 7. The credit is older than the order it matches.
    const early = claimed.filter((order) => receivedAt < new Date(order.createdAt.getTime() - this.#skewMs));
    if (early.length > 0) return this.#toReview(alert, early[0], REASON.BEFORE_WINDOW);

    // 8. The customer paid the round amount and ignored the paise discount.
    const scope = this.#ordersInScope(receivedAt);
    const baseMatch = scope.find((order) => order.baseAmountPaise === amountPaise);
    if (baseMatch) return this.#toReview(alert, baseMatch, REASON.PAID_WITHOUT_DISCOUNT);

    // 9. Close enough to be a typo, a rounded amount, or a part payment. Not close enough to confirm.
    const nearMiss = scope.find(
      (order) => Math.abs(order.payableAmountPaise - amountPaise) <= this.#nearMissPaise,
    );
    if (nearMiss) return this.#toReview(alert, nearMiss, REASON.NEAR_MISS);

    // 10. Nothing in our records. Not our payment.
    return this.#decide(alert, DECISION.IGNORE, REASON.NO_MATCH, null);
  }

  listAlerts() {
    return this.#alerts.map((alert) => ({ ...alert }));
  }

  // ---------------------------------------------------------------- review queue

  listReview({ status = 'pending' } = {}) {
    const items = status ? this.#review.filter((item) => item.status === status) : this.#review;
    return items.map((item) => ({ ...item }));
  }

  /**
   * A human settles a review item.
   *
   * @param {object} input
   * @param {string} input.orderId
   * @param {'confirm'|'reject'} input.decision
   * @param {string} [input.note]
   * @param {Date|string} [input.at]
   */
  resolveReview(input) {
    const orderId = input?.orderId;
    const decision = input?.decision;
    if (decision !== 'confirm' && decision !== 'reject') {
      throw new PayBoxError('invalid_decision', "decision must be 'confirm' or 'reject'.");
    }

    const item = [...this.#review]
      .reverse()
      .find((entry) => entry.orderId === orderId && entry.status === 'pending');
    if (!item) {
      throw new PayBoxError('review_item_not_found', `No pending review item for order ${orderId}.`);
    }

    const order = this.#orders.get(orderId);
    const resolvedAt = toDate(input?.at ?? this.#now(), 'at');

    if (decision === 'confirm') {
      if (!order) throw new PayBoxError('order_not_found', `Order ${orderId} does not exist.`);
      order.status = ORDER.CONFIRMED;
      order.confirmedAt = resolvedAt;
      order.confirmedBy = 'manual';
      order.utr = item.utr;
      this.#utr.set(item.utr, order.id);
    } else if (order) {
      // Rejected: the money is not for this order, so the order closes. Create a
      // new one if the customer still wants to pay.
      order.status = ORDER.EXPIRED;
      order.closedReason = 'rejected_in_review';
    }

    item.status = 'resolved';
    item.resolution = decision;
    item.resolvedAt = resolvedAt;
    item.note = input?.note ?? null;

    return { ...item };
  }

  // ---------------------------------------------------------------- internals

  #nextId(prefix) {
    const next = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, next);
    return `${prefix}_${next.toString(36).padStart(4, '0')}`;
  }

  /**
   * Pick a discount that gives this order an amount nobody else is holding.
   * Start at a random point in 1..99 so consecutive orders spread out, then walk
   * the whole range looking for a free slot.
   */
  #pickDiscount(baseAmountPaise) {
    const maxDiscount = Math.min(MAX_DISCOUNT_PAISE, baseAmountPaise - 1);
    const start = 1 + (Math.floor(this.#random() * maxDiscount) % maxDiscount);

    for (let attempt = 0; attempt < maxDiscount; attempt += 1) {
      const discount = 1 + ((start - 1 + attempt) % maxDiscount);
      if (!this.#claimed(baseAmountPaise - discount)) return discount;
    }

    throw new PayBoxError(
      'no_unique_amount',
      `All ${maxDiscount} payable amounts for ${formatPaise(baseAmountPaise)} are in use. ` +
        'Settle or expire some orders before creating more.',
    );
  }

  /** Is another order currently holding this exact payable amount? */
  #claimed(payableAmountPaise) {
    const ids = this.#byPayable.get(payableAmountPaise);
    if (!ids) return false;
    for (const id of ids) {
      const order = this.#orders.get(id);
      if (order && (order.status === ORDER.OPEN || order.status === ORDER.REVIEW)) return true;
    }
    return false;
  }

  #inWindow(order, at) {
    const ms = at.getTime();
    return ms >= order.createdAt.getTime() - this.#skewMs && ms <= order.expiresAt.getTime();
  }

  #withinLateWindow(order, at) {
    return at.getTime() <= order.expiresAt.getTime() + this.#lateMs;
  }

  #ordersAt(payableAmountPaise, at) {
    const ids = this.#byPayable.get(payableAmountPaise);
    if (!ids) return [];
    const out = [];
    for (const id of ids) {
      const order = this.#orders.get(id);
      if (order && this.#withinLateWindow(order, at)) out.push(order);
    }
    return out;
  }

  #ordersInScope(at) {
    const out = [];
    for (const order of this.#orders.values()) {
      if (order.status === ORDER.CONFIRMED) continue;
      if (this.#withinLateWindow(order, at)) out.push(order);
    }
    return out;
  }

  #confirm(alert, order) {
    order.status = ORDER.CONFIRMED;
    order.confirmedAt = alert.receivedAt;
    order.confirmedBy = 'alert';
    order.utr = alert.utr;
    this.#utr.set(alert.utr, order.id);
    return this.#decide(alert, DECISION.CONFIRMED, REASON.MATCHED, order.id);
  }

  #toReview(alert, order, reason, candidateOrderIds = null) {
    if (order && order.status === ORDER.OPEN) order.status = ORDER.REVIEW;

    this.#review.push({
      id: this.#nextId('rev'),
      orderId: order ? order.id : null,
      candidateOrderIds: candidateOrderIds ?? (order ? [order.id] : []),
      alertId: alert.id,
      amountPaise: alert.amountPaise,
      utr: alert.utr,
      receivedAt: alert.receivedAt,
      reason,
      status: 'pending',
      createdAt: this.#now(),
      resolvedAt: null,
      resolution: null,
      note: null,
    });

    return this.#decide(alert, DECISION.REVIEW, reason, order ? order.id : null);
  }

  #decide(alert, decision, reason, orderId) {
    alert.decision = decision;
    alert.reason = reason;
    alert.orderId = orderId;
    return {
      decision,
      reason,
      orderId,
      alert: { ...alert },
    };
  }
}
