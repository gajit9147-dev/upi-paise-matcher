/**
 * Build the UPI deep link that a QR code encodes.
 *
 * Every UPI app understands `upi://pay?...`; render the string with any QR
 * library and the customer's app opens with the payee and the exact amount
 * already filled in. The amount is the point: it carries the order.
 */

import { PayBoxError } from './paybox.js';

export function buildUpiUri({ payeeVpa, payeeName, amountPaise, note, transactionRef } = {}) {
  if (typeof payeeVpa !== 'string' || !payeeVpa.includes('@') || /\s/.test(payeeVpa)) {
    throw new PayBoxError('invalid_vpa', 'payeeVpa must look like name@bank.');
  }
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new PayBoxError('invalid_amount', 'amountPaise must be a positive whole number of paise.');
  }

  const params = [`pa=${encodeURIComponent(payeeVpa)}`];
  if (payeeName) params.push(`pn=${encodeURIComponent(payeeName)}`);
  params.push(`am=${(amountPaise / 100).toFixed(2)}`);
  params.push('cu=INR');
  if (note) params.push(`tn=${encodeURIComponent(String(note).slice(0, 50))}`);
  if (transactionRef) params.push(`tr=${encodeURIComponent(String(transactionRef).slice(0, 35))}`);

  return `upi://pay?${params.join('&')}`;
}
