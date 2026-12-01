// === ANALYTICS OPTIMIZED LOADER ===
// Provides chunked, date-bounded analytics loading to avoid main-thread blocking

(function () {
  'use strict';

  // Default chunk size for processing sales
  const CHUNK_SIZE = 200;
  // Maximum time per chunk (ms) - yields to browser so scroll/paint stays alive
  const CHUNK_BUDGET_MS = 60;

  // Get timestamp boundaries for common periods
  function getPeriodRange(period) {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
    
    switch (period) {
      case 'today':
        return { from: todayStart.getTime(), to: todayEnd.getTime() };
      case 'week': {
        const day = now.getDay() === 0 ? 6 : now.getDay() - 1; // Monday = 0
        const weekStart = new Date(todayStart);
        weekStart.setDate(todayStart.getDate() - day);
        const weekEnd = new Date(weekStart);
        weekEnd.setDate(weekStart.getDate() + 6);
        weekEnd.setHours(23, 59, 59, 999);
        return { from: weekStart.getTime(), to: weekEnd.getTime() };
      }
      case 'month': {
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        return { from: monthStart.getTime(), to: monthEnd.getTime() };
      }
      case 'total':
      default:
        return { from: 0, to: Date.now() + 86400000 }; // All time
    }
  }

  // Sleep/yield helper using requestIdleCallback
  function yieldToMainThread() {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  // Main optimized analytics loader
  async function loadAnalyticsOptimized(options = {}) {
    const {
      period = 'today',           // 'today' | 'week' | 'month' | 'total'
      fromTs = null,              // Custom from timestamp (ms)
      toTs = null,                // Custom to timestamp (ms)
      onProgress = null,          // Callback: (processed, total) => void
      forceRefresh = false,       // Bypass cache
      silent = false              // Warm the cache without touching the DOM
    } = options;

    try {
    if (!silent && typeof window.showAnalyticsLoading === 'function') window.showAnalyticsLoading();
    console.log('📊 Loading analytics (optimized)...', { period, fromTs, toTs });

    // Reuse computed analytics only when no store changed and the query matches
    const _versionSig = typeof getStoreVersion === 'function'
      ? ['sales', 'products', 'customers', 'expenses', 'settings'].map(getStoreVersion).join('|')
      : '';
    const _querySig = period + '|' + (fromTs === null ? '' : fromTs) + '|' + (toTs === null ? '' : toTs);
    if (!forceRefresh && _analyticsCache.isValid &&
        _analyticsCache.cacheDate === new Date().toISOString().split('T')[0] &&
        _analyticsCache.versionSig === _versionSig && _analyticsCache.querySig === _querySig) {
      console.log('✅ Analytics loaded from cache');
      if (silent) return _analyticsCache;
      return _applyCachedAnalytics();
    }

    // Determine timestamp range
    let range = { from: 0, to: Date.now() + 86400000 };
    if (fromTs !== null && toTs !== null) {
      range = { from: fromTs, to: toTs };
    } else {
      range = getPeriodRange(period);
    }

    // Load reference data (products, customers, expenses) - these are small
    const [products, customers, expenses] = await Promise.all([
      dbGetAll('products'),
      dbGetAll('customers'),
      dbGetAll('expenses')
    ]);

    const productMap = new Map(products.map(p => [p.barcode, p]));
    const customerMap = new Map(customers.map(c => [c.id, c]));
    const debtIndex = _buildDebtIndex(customers);

    // Load sales using date-bounded query
    let sales;
    if (period === 'total' && fromTs === null) {
      // Load all sales for "total" period
      sales = await dbGetAll('sales');
    } else {
      // Use date-bounded index query
      sales = await dbGetSalesRange('sales', range.from, range.to);
    }

    console.log(`📊 Processing ${sales.length} sales in chunks...`);

    // Add timestamps for sorting
    sales.forEach(s => { s._ts = new Date(s.timestamp).getTime(); });
    sales.sort((a, b) => b._ts - a._ts); // Newest first

    // Process sales in chunks to avoid blocking main thread
    const processedSales = [];
    const metrics = {
      today: { revenue: 0, profit: 0, netProfit: 0, expenses: 0, items: 0, sales: 0 },
      week: { revenue: 0, profit: 0, netProfit: 0, expenses: 0, items: 0, sales: 0 },
      month: { revenue: 0, profit: 0, netProfit: 0, expenses: 0, items: 0, sales: 0 },
      total: { revenue: 0, profit: 0, netProfit: 0, expenses: 0, items: 0, sales: 0, avgOrder: 0, margin: 0 }
    };

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    
    const weekStart = new Date(todayStart);
    const day = todayStart.getDay() === 0 ? 6 : todayStart.getDay() - 1;
    weekStart.setDate(todayStart.getDate() - day);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);
    
    const monthStart = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);
    const monthEnd = new Date(todayStart.getFullYear(), todayStart.getMonth() + 1, 0, 23, 59, 59, 999);

    // Helper to add sale to period metrics
    function addToPeriod(periodKey, sale, revenue, profit, itemCount, isReturn) {
      if (revenue !== 0) {
        metrics[periodKey].revenue += revenue;
        metrics[periodKey].profit += profit;
        if (!isReturn) {
          metrics[periodKey].items += itemCount;
          metrics[periodKey].sales += 1;
        }
      }
    }

    // Process in chunks
    let lastYield = Date.now();
    for (let i = 0; i < sales.length; i += CHUNK_SIZE) {
      const chunk = sales.slice(i, i + CHUNK_SIZE);
      
      for (const sale of chunk) {
        const ts = sale._ts;
        const isReturn = sale.isReturn === true || sale.type === 'retour';
        const itemCount = (sale.items || []).reduce((sum, it) => sum + (it.qty || 0), 0);
        
        // Calculate actual revenue/profit (same as original)
        let actualRevenue = 0, actualProfit = 0;
        if (sale._actualRevenue !== undefined) {
          actualRevenue = sale._actualRevenue;
          actualProfit = sale._actualProfit || 0;
        } else {
          // Will be calculated later by calculateActualRevenueAndProfit if needed
          const calc = await calculateActualRevenueAndProfit(sale, productMap, debtIndex);
          actualRevenue = calc.actualRevenue;
          actualProfit = calc.actualProfit;
          sale._actualRevenue = actualRevenue;
          sale._actualProfit = actualProfit;
          sale._isPaid = calc.isPaid;
          sale._isPartial = calc.isPartial;
          sale._remainingAmount = calc.remainingAmount;
          sale._amountPaid = calc.amountPaid;
        }

        processedSales.push(sale);

        // Add to relevant periods
        if (ts >= todayStart.getTime() && ts < todayEnd.getTime()) {
          addToPeriod('today', sale, actualRevenue, actualProfit, itemCount, isReturn);
        }
        if (ts >= weekStart.getTime() && ts <= weekEnd.getTime()) {
          addToPeriod('week', sale, actualRevenue, actualProfit, itemCount, isReturn);
        }
        if (ts >= monthStart.getTime() && ts <= monthEnd.getTime()) {
          addToPeriod('month', sale, actualRevenue, actualProfit, itemCount, isReturn);
        }
        addToPeriod('total', sale, actualRevenue, actualProfit, itemCount, isReturn);
      }

      // Report progress
      if (onProgress) {
        onProgress(Math.min(i + CHUNK_SIZE, sales.length), sales.length);
      }

      // ponytail: yield on a time budget, not every chunk — 200 idle round-trips
      // cost seconds on a 40k history. Revisit if one chunk ever exceeds ~50 ms.
      if (i + CHUNK_SIZE < sales.length && Date.now() - lastYield >= CHUNK_BUDGET_MS) {
        await yieldToMainThread();
        lastYield = Date.now();
      }
    }

    // Calculate expenses by period
    const expenseTotals = { today: 0, week: 0, month: 0, total: 0 };
    for (const exp of expenses) {
      const expDate = new Date(exp.date).getTime();
      const amount = parseFloat(exp.amount) || 0;
      if (expDate >= todayStart.getTime() && expDate < todayEnd.getTime()) expenseTotals.today += amount;
      if (expDate >= weekStart.getTime() && expDate <= weekEnd.getTime()) expenseTotals.week += amount;
      if (expDate >= monthStart.getTime() && expDate <= monthEnd.getTime()) expenseTotals.month += amount;
      expenseTotals.total += amount;
    }

    // Apply expenses to net profit
    const expensesAffectProfit = typeof window.expensesAffectProfit === 'function' ? !window.expensesAffectProfit() : false;
    if (!expensesAffectProfit) {
      metrics.today.netProfit = metrics.today.profit - expenseTotals.today;
      metrics.week.netProfit = metrics.week.profit - expenseTotals.week;
      metrics.month.netProfit = metrics.month.profit - expenseTotals.month;
      metrics.total.netProfit = metrics.total.profit - expenseTotals.total;
    } else {
      metrics.today.netProfit = metrics.today.profit;
      metrics.week.netProfit = metrics.week.profit;
      metrics.month.netProfit = metrics.month.profit;
      metrics.total.netProfit = metrics.total.profit;
    }
    metrics.today.expenses = expenseTotals.today;
    metrics.week.expenses = expenseTotals.week;
    metrics.month.expenses = expenseTotals.month;
    metrics.total.expenses = expenseTotals.total;

    // Calculate total metrics
    metrics.total.avgOrder = metrics.total.sales > 0 ? metrics.total.revenue / metrics.total.sales : 0;
    metrics.total.margin = metrics.total.revenue > 0 ? (metrics.total.profit / metrics.total.revenue) * 100 : 0;

    // Build customer debt summary
    let totalDebt = 0, customersWithDebt = 0;
    for (const cust of customers) {
      if (cust.debts) {
        const debt = cust.debts.reduce((sum, d) => sum + (d.remainingAmount || 0), 0);
        if (debt > 0) {
          totalDebt += debt;
          customersWithDebt++;
        }
      }
    }

    // Build main table HTML (simplified - only for visible period)
    const tableHtml = _buildSalesTableHtml(processedSales, customerMap);

    // Update cache
    const cacheDate = new Date().toISOString().split('T')[0];
    const fingerprint = sales.length + '|' + customers.length + '|' + products.length + '|' + expenses.length;
    _analyticsCache = {
      processedSales,
      metrics,
      mainTableHtml: tableHtml,
      totalDebtText: formatPrice(totalDebt) + ' ' + (settings?.currency || 'DA'),
      customersWithDebt,
      lastSalesCount: sales.length,
      lastCustomersCount: customers.length,
      lastProductsCount: products.length,
      lastExpensesCount: expenses.length,
      cacheDate,
      fingerprint,
      versionSig: _versionSig,
      querySig: _querySig,
      expensesData: expenses,
      products,
      debtIndex,
      customerMap,
      isValid: true
    };

    // Apply to UI (deferred)
    if (!silent) _applyAnalyticsToUI(_analyticsCache);

    console.log('✅ Analytics loaded successfully (optimized)');
    return _analyticsCache;
    } catch (_ae) { console.error('Analytics load failed', _ae); if (!silent && typeof window.hideAnalyticsLoading === 'function') window.hideAnalyticsLoading(); throw _ae; }
  }

  // Build sales table HTML (extracted from original)
  function _buildSalesTableHtml(processedSales, customerMap) {
    const customerGroups = new Map();
    for (const sale of processedSales) {
      const customerName = sale.customerName || 'Client régulier';
      if (!customerGroups.has(customerName)) customerGroups.set(customerName, []);
      customerGroups.get(customerName).push(sale);
    }

    let html = '';
    let grandRevenue = 0, grandProfit = 0;
    // ponytail: render at most this many sale rows; totals still cover every sale.
    // Older sales stay reachable via the per-day detail table.
    const ROW_CAP = 500;
    let rowsRendered = 0;

    for (const [customerName, sales] of customerGroups) {
      let custRevenue = 0, custProfit = 0;
      html += `<tr class="customer-group-header"><td colspan="10"><strong>${escapeHtml(customerName)}</strong></td></tr>`;

      for (const sale of sales) {
        custRevenue += sale._actualRevenue || 0;
        custProfit += sale._actualProfit || 0;
        grandRevenue += sale._actualRevenue || 0;
        grandProfit += sale._actualProfit || 0;
        if (rowsRendered >= ROW_CAP) continue;
        rowsRendered++;
        const date = new Date(sale.timestamp);
        const dateStr = date.toLocaleString('fr-FR');
        const [datePart, timePart] = dateStr.split(' ');
        
        let itemsHtml = '';
        for (let i = 0; i < (sale.items || []).length; i++) {
          if (i > 0) itemsHtml += ', ';
          const it = sale.items[i];
          itemsHtml += `${escapeHtml(it.name)}×${it.qty}`;
          if (it.soldPrice != null && it.originalPrice != null && it.soldPrice < it.originalPrice) {
            const discount = (it.originalPrice - it.soldPrice) * (it.qty || 0);
            itemsHtml += ` (−${formatPrice(discount)})`;
          }
        }

        const revenue = sale._actualRevenue || 0;
        const profit = sale._actualProfit || 0;
        const isPaid = sale._isPaid === true;
        const isPartial = sale._isPartial === true;
        const remaining = sale._remainingAmount || 0;
        const amountPaid = sale._amountPaid || 0;
        const discountInfo = getSaleDiscountInfo ? getSaleDiscountInfo(sale) : { total: 0, discountedItems: 0 };
        const discountHtml = discountInfo.total > 0 
          ? `<span class="an-badge an-badge-promo" title="Remise totale : ${formatPrice(discountInfo.total)} ${settings?.currency} (${discountInfo.discountedItems} article(s) concerné(s))">🏷️ −${formatPrice(discountInfo.total)}</span>`
          : '';
        const quickBadge = sale.quickCustomerSale ? '<span class="quick-sale-badge">⚡</span>' : '';

        let statusHtml = '✅ Payé', statusClass = 'status-paid';
        if (!isPaid) {
          if (isPartial) { statusHtml = '⏳ Partiel'; statusClass = 'status-partial'; }
          else { statusHtml = '⚠️ Non Payé'; statusClass = 'status-debt'; }
        }
        const unpaidBadge = !isPaid && !isPartial ? '<span class="an-badge an-badge-unpaid">Non payé</span>' : '';
        const partialBadge = isPartial ? '<span class="an-badge an-badge-partial">Partiel</span>' : '';
        const paidDebtBadge = isPaid && sale.isDebt ? '<span class="an-badge an-badge-paid">Payée</span>' : '';

        const rowClass = 'analytics-sale-row' + (sale.quickCustomerSale ? ' quick-sale-row' : '') + (isPaid ? ' debt-paid' : ' debt-unpaid');
        html += `<tr data-sale-id="${sale.id}" class="${rowClass}">
          <td><div class="sale-id-row"><span class="sale-id">#${sale.id}${quickBadge}</span>${unpaidBadge}${partialBadge}${paidDebtBadge}${discountHtml}
            <button type="button" class="an-btn an-btn-restore" data-sale-id="${sale.id}" title="Restaurer">↩</button>
            <button type="button" class="an-btn an-btn-edit" data-sale-id="${sale.id}" title="Modifier">✏️</button>
            <button type="button" class="an-btn an-btn-delete" data-sale-id="${sale.id}" title="Supprimer">🗑</button>
          </div></td>
          <td><div class="date-cell"><div class="date-main">${datePart}</div><div class="date-time">${timePart || ''}</div></div></td>
          <td class="customer-cell">${escapeHtml(customerName)}</td>
          <td class="items-cell" title="${escapeHtml(itemsHtml)}">${escapeHtml(itemsHtml)}</td>
          <td class="amount-cell"><strong>${formatPrice(revenue)}</strong></td>
          <td class="amount-cell paid">${formatPrice(amountPaid)}</td>
          <td class="amount-cell${remaining > 0 ? ' remaining' : ''}">${formatPrice(remaining)}</td>
          <td class="profit-cell ${profit >= 0 ? 'positive' : 'negative'}">${formatPrice(profit)}</td>
          <td class="margin-cell">${sale.grandTotal > 0 ? ((sale.totalProfit || 0) / sale.grandTotal * 100).toFixed(1) : '0.0'}%</td>
          <td class="status-cell"><span class="${statusClass}">${statusHtml}</span></td>
        </tr>`;
      }
      html += `<tr class="customer-total-row"><td colspan="4" class="ctr-label">Sous-total ${escapeHtml(customerName)}:</td><td class="ctr-revenue">${formatPrice(custRevenue)}</td><td colspan="2"></td><td class="ctr-profit">${formatPrice(custProfit)}</td><td colspan="2"></td></tr>`;
    }

    const marginPct = grandRevenue > 0 ? (grandProfit / grandRevenue * 100).toFixed(1) : '0.0';
    html += `<tr class="grand-total-row"><td colspan="4" class="gtr-label">📊 TOTAL GÉNÉRAL:</td><td class="gtr-revenue">${formatPrice(grandRevenue)}</td><td colspan="2"></td><td class="gtr-profit">${formatPrice(grandProfit)}</td><td class="gtr-margin">${marginPct}%</td><td></td></tr>`;

    if (rowsRendered >= ROW_CAP && processedSales.length > rowsRendered) {
      html += `<tr class="grand-total-row"><td colspan="10" class="gtr-label" style="font-weight:500;">Affichage des ${rowsRendered} ventes les plus récentes sur ${processedSales.length} — les sous-totaux couvrent tout l'historique. Ventes plus anciennes : « Détail par jour ».</td></tr>`;
    }

    return html || '<tr><td colspan="10" class="empty-state"><div class="empty-icon">📊</div><div class="empty-text">Aucune vente enregistrée</div></td></tr>';
  }

  // Apply analytics to UI (deferred with requestIdleCallback)
  function _applyAnalyticsToUI(cache) {
    const apply = async () => {
      updateMetricCards(cache.metrics);
      updateInventoryMetrics(cache.products || []);
      
      if (typeof window.domainSupportsCredit === 'function' && window.domainSupportsCredit()) {
        updateCard('analytics-total-debt', cache.totalDebtText);
        updateCard('analytics-customers-with-debt', cache.customersWithDebt);
      }

      const tableBody = document.getElementById('analytics-table-body');
      if (tableBody && cache.mainTableHtml) {
        tableBody.innerHTML = cache.mainTableHtml;
        // Re-attach click listeners
        if (!tableBody.dataset.listenerAttached) {
          tableBody.dataset.listenerAttached = 'true';
          tableBody.addEventListener('click', function (e) {
            const restoreBtn = e.target.closest('.an-btn-restore');
            if (restoreBtn) { e.stopPropagation(); restoreTransactionToCart(restoreBtn.dataset.saleId); return; }
            const editBtn = e.target.closest('.an-btn-edit');
            if (editBtn) { e.stopPropagation(); openEditSaleModal(editBtn.dataset.saleId); return; }
            const deleteBtn = e.target.closest('.an-btn-delete');
            if (deleteBtn) { e.stopPropagation(); deleteSale(deleteBtn.dataset.saleId); return; }
            const row = e.target.closest('.analytics-sale-row');
            if (row && !e.target.closest('button')) restoreTransactionToCart(row.dataset.saleId);
          });
        }
      }

      // Last sold / scanned items panel (same call as the original loader).
      if (typeof updateLastSoldItems === 'function') {
        await updateLastSoldItems(cache.processedSales, cache.customerMap, true, cache.debtIndex);
      }

      if (typeof window.hideAnalyticsLoading === 'function') window.hideAnalyticsLoading();
      // Render daily breakdown, payment details, expenses (deferred)
      if (window.requestIdleCallback) {
        window.requestIdleCallback(() => renderDailyBreakdown(cache.processedSales, cache.expensesData), { timeout: 2000 });
        window.requestIdleCallback(() => renderPaymentDetails(cache.processedSales), { timeout: 2000 });
        window.requestIdleCallback(() => { if (typeof window.renderAnalyticsExpenses === 'function') window.renderAnalyticsExpenses(cache.expensesData); }, { timeout: 2000 });
      } else {
        setTimeout(() => renderDailyBreakdown(cache.processedSales, cache.expensesData), 0);
        setTimeout(() => renderPaymentDetails(cache.processedSales), 0);
        setTimeout(() => { if (typeof window.renderAnalyticsExpenses === 'function') window.renderAnalyticsExpenses(cache.expensesData); }, 0);
      }
    };

    if (window.requestIdleCallback) {
      window.requestIdleCallback(apply, { timeout: 100 });
    } else {
      setTimeout(apply, 0);
    }
  }

  // Apply cached analytics (when cache is valid)
  let _lastRenderedSig=null;
  function _applyCachedAnalytics() {
    const cache=_analyticsCache;
    const sig=(cache.versionSig||'')+'|'+(cache.querySig||'');
    const tableReady=!!document.getElementById('analytics-table-body');
    const dailyReady=!!(document.getElementById('daily-breakdown-container')&&document.getElementById('daily-breakdown-container').innerHTML);
    if(_lastRenderedSig===sig&&tableReady&&dailyReady){
      updateMetricCards(cache.metrics);
      updateInventoryMetrics(cache.products||[]);
      if(typeof window.domainSupportsCredit==='function'&&window.domainSupportsCredit()){updateCard('analytics-total-debt',cache.totalDebtText);updateCard('analytics-customers-with-debt',cache.customersWithDebt);}
      if(typeof window.hideAnalyticsLoading==='function')window.hideAnalyticsLoading();
      return Promise.resolve(cache);
    }
    _lastRenderedSig=sig;
    _applyAnalyticsToUI(cache);
    return Promise.resolve(cache);
  }

  // Warm the cache once, off the critical path, so the first analytics open is
  // instant. ponytail: one shot only — a sale invalidates it anyway, and a
  // per-sale precompute belongs in completeTransaction if it ever matters.
  function _warmAnalyticsCache() {
    try {
      if (window['currentView'] === 'analytics') return;
      if (typeof cart !== 'undefined' && cart && cart['length']) return;
      if (typeof db === 'undefined' || !db) return;
      loadAnalyticsOptimized({ period: 'total', silent: true })['catch'](function () {});
    } catch (e) { /* warming is best-effort */ }
  }
  window.addEventListener('load', function () { setTimeout(_warmAnalyticsCache, 6000); });
  window['_warmAnalyticsCache'] = _warmAnalyticsCache;

  // Export
  window.loadAnalyticsOptimized = loadAnalyticsOptimized;
  window.getPeriodRange = getPeriodRange;
  
  console.log('📊 Analytics optimized loader ready');
})();