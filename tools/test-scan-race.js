// Small runnable check: a scan arriving at validation must survive the sale.
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const txSrc = fs.readFileSync('js/transactions/transaction.js', 'utf8');
const block = txSrc.match(/var _dropSoldLines = function\(target\) \{[\s\S]*?\n    \};/);
assert.ok(block, 'sold-line cleanup must exist');

function drop(soldQty, cart) {
  const ctx = vm.createContext({ window: { cart }, _soldQty: soldQty, Number, console });
  vm.runInContext(block[0], ctx);
  ctx._dropSoldLines('cart');
  return ctx.window.cart;
}

const sold = { id: 1, qty: 2 }, nextScan = { id: 2, qty: 1 };
let cart = drop(new Map([[sold, 2]]), [sold, nextScan]);
assert.strictEqual(JSON.stringify(cart.map(x => x.id)), '[2]', 'sold line must be removed, later scan kept');

sold.qty = 5;
cart = drop(new Map([[sold, 2]]), [sold, nextScan]);
assert.strictEqual(cart[0].qty, 3, 'only the sold quantity may be deducted');

assert.ok(txSrc.includes('!window.meterPromptActive'), 'post-commit reset must spare an active next sale');
assert.ok(fs.readFileSync('js/settings/keyboard.js', 'utf8').includes("window['cart']['length']>0x0||window['quickCart']"), '800ms Space reset must spare a new scan');
assert.ok(fs.readFileSync('js/core/utils.js', 'utf8').includes('},0x708);'), 'toast lifetime must be shortened');

console.log('PASS - scan race / toast timing');
