import test from 'node:test';
import assert from 'node:assert/strict';

import { buildUpiUri } from '../src/upi-uri.js';

test('builds a UPI link with the exact payable amount', () => {
  const uri = buildUpiUri({
    payeeVpa: 'demo-shop@upi',
    payeeName: 'Demo Shop',
    amountPaise: 24999,
    note: 'Table 4',
    transactionRef: 'ord_0001',
  });

  assert.equal(
    uri,
    'upi://pay?pa=demo-shop%40upi&pn=Demo%20Shop&am=249.99&cu=INR&tn=Table%204&tr=ord_0001',
  );
});

test('always writes two decimal places', () => {
  assert.match(buildUpiUri({ payeeVpa: 'a@b', amountPaise: 25000 }), /am=250\.00&/);
  assert.match(buildUpiUri({ payeeVpa: 'a@b', amountPaise: 101 }), /am=1\.01&/);
});

test('rejects a payee that is not a UPI id', () => {
  assert.throws(() => buildUpiUri({ payeeVpa: 'demo-shop', amountPaise: 100 }), /name@bank/);
  assert.throws(() => buildUpiUri({ payeeVpa: 'a b@c', amountPaise: 100 }), /name@bank/);
  assert.throws(() => buildUpiUri({ payeeVpa: 'a@b', amountPaise: 0 }), /positive whole number/);
});
