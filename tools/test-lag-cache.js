// Small runnable check for the view/read cache (no framework, no fixtures).
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const ctx = vm.createContext({
  window: {}, console: { log() {}, warn() {}, error() {} },
  setTimeout, clearTimeout, Object, Map, Promise, Error, Date, JSON,
  IDBKeyRange: { bound: (from, to) => ({ from, to }) }
});
vm.runInContext(fs.readFileSync('js/core/database.js', 'utf8'), ctx);

let txnCalls = 0;
ctx.__dbTxn = async () => { txnCalls++; return [{ id: 1, name: 'article' }]; };

(async () => {
  const first = await ctx.dbGetAll('products');
  const second = await ctx.dbGetAll('products');
  assert.strictEqual(txnCalls, 1, 'dbGetAll must hit IndexedDB once');
  assert.notStrictEqual(first, second, 'cache must return a fresh array');
  assert.deepStrictEqual(first, second);

  const version = ctx.getStoreVersion('products');
  await ctx.dbPut('products', { id: 2 });
  assert.strictEqual(ctx.getStoreVersion('products'), version + 1, 'write must bump version');
  await ctx.dbGetAll('products');
  assert.strictEqual(txnCalls, 3, 'write must invalidate cache (1 read + 1 put + 1 reread)');

  const deleteVersion = ctx.getStoreVersion('customers');
  await ctx.dbDelete('customers', 1);
  assert.strictEqual(ctx.getStoreVersion('customers'), deleteVersion + 1, 'delete must bump version');

  const clearVersion = ctx.getStoreVersion('categories');
  await ctx.dbClear('categories');
  assert.strictEqual(ctx.getStoreVersion('categories'), clearVersion + 1, 'clear must bump version');

  const multiVersion = ctx.getStoreVersion('expenses');
  ctx.db = {};
  ctx.runDbMultiOpChain = (ops, ok) => ok(ops.map(op => op.value || null));
  await ctx.dbMultiOp([{ store: 'expenses', op: 'put', value: { id: 1 } }]);
  assert.strictEqual(ctx.getStoreVersion('expenses'), multiVersion + 1, 'multiOp must bump version');

  const router = fs.readFileSync('js/cart/cart-router.js', 'utf8');
  vm.runInContext(router.slice(0, router.indexOf('function switchView')), ctx);
  let loads = 0;
  ctx._runViewLoad('inventory', () => { loads++; });
  ctx._runViewLoad('inventory', () => { loads++; });
  assert.strictEqual(loads, 1, 'unchanged view must not reload');
  await ctx.dbPut('products', { id: 3 });
  ctx._runViewLoad('inventory', () => { loads++; });
  assert.strictEqual(loads, 2, 'changed store must reload view');

  let pendingLoads = 0;
  ctx._runViewLoad('settings', () => { pendingLoads++; return Promise.resolve(); });
  ctx._runViewLoad('settings', () => { pendingLoads++; });
  assert.strictEqual(pendingLoads, 1, 'pending view load must not repeat');

  // checkout loader calls applySettings() which persists settings — must not self-dirty.
  let checkoutLoads = 0;
  ctx._runViewLoad('checkout', () => { checkoutLoads++; ctx._invalidateStore('settings'); });
  ctx._runViewLoad('checkout', () => { checkoutLoads++; });
  assert.strictEqual(checkoutLoads, 1, 'loader that persists settings must not trigger another checkout load');

  const beforeReload = txnCalls;
  await ctx.dbGetAll('products');
  assert.strictEqual(txnCalls, beforeReload + 1, 'view reload uses invalidated cache');

  let salesBounds = null;
  ctx.IDBKeyRange = { bound: (from, to) => { salesBounds = [from, to]; return { from, to }; } };
  ctx.__dbTxn = async (store, mode, cb) => cb({
    index: () => ({ getAll: () => [] })
  });
  assert.strictEqual(JSON.stringify(await ctx.dbGetSalesRange('sales', 0, 1)), '[]', 'sales range uses the object store directly');
  assert.ok(/^\d{4}-/.test(salesBounds[0]) && /^\d{4}-/.test(salesBounds[1]), 'sales range bounds must be ISO strings');

  const analyticsSrc = fs.readFileSync('js/analytics/analytics-optimized.js', 'utf8');
  assert.ok(analyticsSrc.includes('updateLastSoldItems(cache.processedSales'), 'optimized loader must refresh last sold items');
  console.log('PASS - read cache + view loading');
})().catch(e => { console.error(e); process.exitCode = 1; });
