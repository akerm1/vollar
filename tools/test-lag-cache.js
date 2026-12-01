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

  // A sale must not throw away the 40k-row sales cache: patch it in place.
  let salesTxn = 0;
  const saleRows = [
    { id: 1, timestamp: '2024-01-01T10:00:00.000Z', items: '[{"name":"a"}]' },
    { id: 2, timestamp: '2024-01-02T10:00:00.000Z', items: [] }
  ];
  ctx.__dbTxn = async (store, mode) => { if (mode === 'readonly') salesTxn++; return saleRows; };
  const s1 = await ctx.dbGetAll('sales');
  assert.strictEqual(s1[0].items.length, 1, 'sales items must be parsed on read');
  const sVersion = ctx.getStoreVersion('sales');
  await ctx.dbPut('sales', { id: 3, timestamp: '2024-01-03T10:00:00.000Z', items: '[{"name":"b"}]' });
  const s2 = await ctx.dbGetAll('sales');
  assert.strictEqual(salesTxn, 1, 'a sale must not force a full sales re-read');
  assert.deepStrictEqual(s2.map(x => x.id), [1, 2, 3], 'new sale must appear in the cached sales array');
  assert.strictEqual(s2[2].items[0].name, 'b', 'written sale items must be normalized in the cache');
  assert.strictEqual(ctx.getStoreVersion('sales'), sVersion + 1, 'sale write must still bump the sales version');
  await ctx.dbPut('sales', { id: 2, timestamp: '2024-01-02T11:00:00.000Z', items: [] });
  assert.deepStrictEqual((await ctx.dbGetAll('sales')).map(x => x.id), [1, 2, 3], 'editing a sale must replace it, not duplicate it');
  await ctx.dbDelete('sales', 1);
  assert.deepStrictEqual((await ctx.dbGetAll('sales')).map(x => x.id), [2, 3], 'deleted sale must leave the cache');
  assert.strictEqual(salesTxn, 1, 'delete must not force a full sales re-read');

  // dbMultiOp (completeTransaction) keeps the sales cache in sync too.
  await ctx.dbMultiOp([
    { store: 'sales', op: 'put', value: { id: 4, timestamp: '2024-01-04T10:00:00.000Z', items: [] } },
    { store: 'products', op: 'put', valueBuilder: () => ({ barcode: 'x' }) }
  ]);
  assert.deepStrictEqual((await ctx.dbGetAll('sales')).map(x => x.id), [2, 3, 4], 'multiOp sale must land in the sales cache');
  assert.strictEqual(salesTxn, 1, 'multiOp sale must not force a full sales re-read');
  // valueBuilder sale edits (returns.js) still fall back to a clean re-read.
  await ctx.dbMultiOp([{ store: 'sales', op: 'put', valueBuilder: () => ({ id: 4, items: [] }) }]);
  const beforeFallback = salesTxn;
  await ctx.dbGetAll('sales');
  assert.strictEqual(salesTxn, beforeFallback + 1, 'valueBuilder sale edits must invalidate the cache');

  // Back to the generic stub for the view-cache checks below.
  ctx.__dbTxn = async () => { txnCalls++; return [{ id: 1, name: 'article' }]; };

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
  assert.ok(analyticsSrc.includes('customerMap,'), 'cache must carry customerMap for last sold items');
  assert.ok(analyticsSrc.includes('updateLastSoldItems(cache.processedSales'), 'optimized loader must refresh last sold items');
  const uiSrc = fs.readFileSync('js/analytics/analytics-ui.js', 'utf8');
  const coreSrc = fs.readFileSync('js/analytics/analytics-core.js', 'utf8');
  assert.ok(uiSrc.includes("loadAnalyticsOptimized']({period:'total'})"), 'analytics view must load full history');
  assert.ok(coreSrc.includes("loadAnalyticsOptimized']({period:'total',forceRefresh:true})"), 'analytics refresh must load full history');
  assert.ok(coreSrc.includes("window['currentView']!=='analytics'"), 'refresh must not reload all sales off-screen');
  assert.ok(uiSrc.includes("_0x55886b['slice'](0x0,0x12c)"), 'payment detail rows must be capped');
  assert.ok(uiSrc.includes("window['_dbDayData']"), 'day details must be rendered on demand');

  // Table: visible rows capped, totals still cover every sale.
  const fnStart = analyticsSrc.indexOf('  function _buildSalesTableHtml(');
  const fnEnd = analyticsSrc.indexOf('  // Apply analytics to UI');
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'table builder must be readable');
  const tableCtx = vm.createContext({
    escapeHtml: s => String(s), formatPrice: n => String(n), settings: { currency: 'DA' },
    getSaleDiscountInfo: () => ({ total: 0, discountedItems: 0 }), Map, Date
  });
  vm.runInContext(analyticsSrc.slice(fnStart, fnEnd) + '\nthis.build = _buildSalesTableHtml;', tableCtx);
  const fakeSales = Array.from({ length: 1200 }, (_, i) => ({
    id: i, timestamp: '2024-01-01T10:00:00.000Z', customerName: 'C' + (i % 40),
    items: [{ name: 'x', qty: 1 }], grandTotal: 100, totalProfit: 10,
    _actualRevenue: 100, _actualProfit: 10, _isPaid: true
  }));
  const tableHtml = tableCtx.build(fakeSales, new Map());
  assert.strictEqual((tableHtml.match(/class="analytics-sale-row/g) || []).length, 500, 'table must render at most 500 rows');
  assert.ok(tableHtml.includes('>120000<'), 'grand revenue must cover every sale, not just visible rows');
  assert.ok(tableHtml.includes('Affichage des 500 ventes les plus récentes sur 1200'), 'truncated table must say so');

  // Daily breakdown: day details must render on first expand, not up front.
  const dStart = uiSrc.indexOf('async function renderDailyBreakdown(');
  const dRender = uiSrc.indexOf('function _renderDaySalesHtml(');
  const dToggle = uiSrc.indexOf('function toggleDayDetail(');
  const dToggleEnd = uiSrc.indexOf("window['toggleDayDetail']=toggleDayDetail;", dToggle) + "window['toggleDayDetail']=toggleDayDetail;".length;
  assert.ok(dStart > 0 && dRender > dStart && dToggle > dRender && dToggleEnd > dToggle, 'daily helpers must be readable');
  const dayCtx = vm.createContext({
    window: {}, settings: { currency: 'DA', expensesAffectProfit: false },
    escapeHtml: s => String(s), formatPrice: n => String(n),
    dayKeyLocal: d => d.toISOString().slice(0, 10),
    getSaleDiscountInfo: () => ({ total: 0 }),
    _getDailyRowClass: () => '',
    document: { getElementById: () => null }
  });
  vm.runInContext(uiSrc.slice(dStart, dRender) + uiSrc.slice(dRender, dToggle) + uiSrc.slice(dToggle, dToggleEnd), dayCtx);
  const dailyContainer = { innerHTML: '' };
  dayCtx.document.getElementById = id => id === 'daily-breakdown-container' ? dailyContainer : null;
  const mkSale = (id, iso) => ({
    id, timestamp: iso, customerName: 'C', items: [{ name: 'x', qty: 1 }],
    grandTotal: 100, totalProfit: 10, _actualRevenue: 100, _actualProfit: 10,
    _isPaid: true, _isPartial: false, _remainingAmount: 0, _amountPaid: 100
  });
  await dayCtx.renderDailyBreakdown([mkSale(1, '2024-01-01T10:00:00.000Z'), mkSale(2, '2024-01-02T10:00:00.000Z')], []);
  assert.ok(dailyContainer.innerHTML.includes('db-day-row'), 'daily table must render day rows');
  assert.ok(!dailyContainer.innerHTML.includes('db-day-sales'), 'past day details must not be rendered up front');
  assert.deepStrictEqual(Object.keys(dayCtx.window._dbDayData).sort(), ['2024-01-01', '2024-01-02'], 'day data must be kept for on-demand render');
  const cell = { innerHTML: '' };
  const detailRow = { style: { display: 'none' }, firstElementChild: cell };
  dayCtx.document.getElementById = id => id === 'db-detail-2024-01-01' ? detailRow : null;
  dayCtx.toggleDayDetail('2024-01-01');
  assert.strictEqual(detailRow.style.display, 'table-row', 'expanding a day must show its detail row');
  assert.ok(cell.innerHTML.includes('db-day-sales'), 'day detail must be filled on first expand');
  dayCtx.toggleDayDetail('2024-01-01');
  assert.strictEqual(detailRow.style.display, 'none', 'second click must collapse the day');

  // Analytics view shows a loading row before the (slow) history read finishes.
  assert.ok(uiSrc.includes("t('historyLoading')") && uiSrc.includes("getElementById']('analytics-table-body')"),
    'analytics view must show a loading row in the sales table');

  // Warm-up: fills the cache off-screen, but never mid-sale or on the view itself.
  const warmStart = analyticsSrc.indexOf('  function _warmAnalyticsCache()');
  const warmEnd = analyticsSrc.indexOf("  window.addEventListener('load'");
  assert.ok(warmStart > 0 && warmEnd > warmStart, 'warm-up function must be readable');
  const warmCtx = vm.createContext({
    window: {}, cart: [], db: {}, calls: 0, quiet: false,
    loadAnalyticsOptimized(o) { warmCtx.calls++; warmCtx.options = o; return { catch() {} }; }
  });
  vm.runInContext(analyticsSrc.slice(warmStart, warmEnd) + '\nthis.warm = _warmAnalyticsCache;', warmCtx);
  warmCtx.warm();
  assert.strictEqual(warmCtx.calls, 1, 'idle warm-up must preload the cache');
  assert.strictEqual(warmCtx.options.silent, true, 'warm-up must not touch the screen');
  assert.strictEqual(warmCtx.options.period, 'total', 'warm-up must preload the same query the view uses');
  warmCtx.calls = 0; warmCtx.window.currentView = 'analytics'; warmCtx.warm();
  warmCtx.window.currentView = 'checkout'; warmCtx.cart = [{ barcode: '1' }]; warmCtx.warm();
  warmCtx.cart = []; warmCtx.db = null; warmCtx.warm();
  assert.strictEqual(warmCtx.calls, 0, 'warm-up must stay out of the way (view open, cart busy, db not ready)');

  // Day label formatting: cache per distinct day (40k sales -> 732 Intl formats, not 40k).
  assert.ok(uiSrc.includes('_0xdayLabels') && uiSrc.includes("_0xdayLabels[_0x59129c]"),
    'renderDailyBreakdown must cache the formatted day label per day key');

  // Revisit: skip the 700KB table/daily rebuild when cache+DOM already match.
  assert.ok(analyticsSrc.includes('_lastRenderedSig'),
    'analytics revisit must skip full DOM rebuild when data and DOM already match');
  assert.ok(analyticsSrc.includes("hideAnalyticsLoading"),
    'analytics fast path must still hide the loading overlay');

  console.log('PASS - read cache + view loading');
})().catch(e => { console.error(e); process.exitCode = 1; });
