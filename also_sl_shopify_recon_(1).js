/**
 * ALSO – Shopify ↔ NetSuite reconciliation viewer (READ-ONLY)
 *
 * Two views:
 *   1. Order check   – one order: live Shopify status vs every NetSuite record attached to it
 *                      (SO, customer deposits, invoices, deposit applications, RMAs, credit memos,
 *                      customer refunds, bank deposits) + Celigo payout variance records + mismatches.
 *   2. Payout check  – one Shopify payout: every Shopify balance transaction vs the NetSuite
 *                      bank deposit(s) for that payout, line by line.
 *
 * The script never creates, edits or deletes anything (no record.save / submitFields / delete).
 * The Shopify Admin API token is read from a NetSuite API Secret (see README) – never hard-code it.
 *
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 */
define(['N/ui/serverWidget', 'N/search', 'N/record', 'N/https', 'N/url', 'N/runtime', 'N/log'],
(serverWidget, search, record, https, url, runtime, log) => {

    // ---------- configuration (script parameters, with defaults) ----------
    const cfg = () => {
        const s = runtime.getCurrentScript();
        return {
            shop: s.getParameter({ name: 'custscript_also_shop_domain' }) || 'ride-also.myshopify.com',
            apiVersion: s.getParameter({ name: 'custscript_also_shop_api_version' }) || '2024-10',
            secretId: s.getParameter({ name: 'custscript_also_shop_secret_id' }) || 'custsecret_also_shopify_token'
        };
    };

    const TOL = 0.05;                       // amount tolerance
    const num = v => Math.abs(parseFloat(v) || 0);
    const r2 = v => Math.round(v * 100) / 100;
    const money = v => (v === null || v === undefined || v === '') ? '' :
        (parseFloat(v) < 0 ? '-' : '') + '$' + Math.abs(parseFloat(v)).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const esc = s => String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // plain strings: NetSuite does not allow N/record enums to be read while the module loads
    const RECTYPE = {
        SalesOrd: 'salesorder', CustDep: 'customerdeposit', CustInvc: 'invoice',
        RtnAuth: 'returnauthorization', CustCred: 'creditmemo', CustRfnd: 'customerrefund',
        DepAppl: 'depositapplication', Deposit: 'deposit', CashRfnd: 'cashrefund'
    };
    const link = (type, id, text) => {
        if (!id) return esc(text || '');
        try {
            const href = url.resolveRecord({ recordType: RECTYPE[type] || type, recordId: id });
            return `<a href="${href}" target="_blank">${esc(text || id)}</a>`;
        } catch (e) { return esc(text || id); }
    };

    // ---------- generic search helper (read-only) ----------
    const runSearch = (type, filters, columns, max) => {
        const out = [];
        const s = search.create({ type, filters, columns });
        const paged = s.runPaged({ pageSize: 1000 });
        paged.pageRanges.forEach(range => {
            if (max && out.length >= max) return;
            paged.fetch({ index: range.index }).data.forEach(r => {
                const o = { id: r.id, recordType: r.recordType };
                columns.forEach(c => {
                    const name = typeof c === 'string' ? c : c.name;
                    const join = typeof c === 'string' ? null : c.join;
                    const key = join ? join + '.' + name : name;
                    o[key] = r.getValue(typeof c === 'string' ? c : c);
                    const t = r.getText(typeof c === 'string' ? c : c);
                    if (t && t !== o[key]) o[key + '_t'] = t;
                });
                out.push(o);
            });
        });
        return out;
    };

    // ---------- Shopify (read-only GET / GraphQL query) ----------
    const shopHeaders = () => ({
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': https.createSecureString({ input: '{' + cfg().secretId + '}' })
    });

    const shopGraphQL = (query, variables) => {
        const c = cfg();
        const resp = https.post({
            url: `https://${c.shop}/admin/api/${c.apiVersion}/graphql.json`,
            headers: shopHeaders(),
            body: JSON.stringify({ query, variables })
        });
        if (resp.code !== 200) throw new Error('Shopify GraphQL HTTP ' + resp.code + ': ' + resp.body.slice(0, 300));
        const j = JSON.parse(resp.body);
        if (j.errors) throw new Error('Shopify GraphQL: ' + JSON.stringify(j.errors).slice(0, 300));
        return j.data;
    };

    const shopRestAll = (path) => {          // follows Link: rel="next" pagination
        const c = cfg();
        let next = `https://${c.shop}/admin/api/${c.apiVersion}/${path}`;
        const all = []; let guard = 0;
        while (next && guard++ < 40) {
            const resp = https.get({ url: next, headers: shopHeaders() });
            if (resp.code !== 200) throw new Error('Shopify REST HTTP ' + resp.code + ': ' + resp.body.slice(0, 300));
            const j = JSON.parse(resp.body);
            const key = Object.keys(j)[0];
            (j[key] || []).forEach(x => all.push(x));
            const lh = resp.headers.Link || resp.headers.link || '';
            const m = lh.match(/<([^>]+)>;\s*rel="next"/);
            next = m ? m[1] : null;
        }
        return all;
    };

    const ORDER_QUERY = `query($id: ID!) {
      order(id: $id) {
        id legacyResourceId name createdAt cancelledAt closedAt
        displayFinancialStatus displayFulfillmentStatus returnStatus
        totalPriceSet { shopMoney { amount } }
        totalRefundedSet { shopMoney { amount } }
        currentTotalPriceSet { shopMoney { amount } }
        transactions(first: 100) { id kind status gateway processedAt amountSet { shopMoney { amount } } }
        refunds(first: 50) { id legacyResourceId createdAt note
          totalRefundedSet { shopMoney { amount } }
          transactions(first: 20) { nodes { kind status gateway amountSet { shopMoney { amount } } } } }
        returns(first: 20) { nodes { name status } }
      } }`;

    const getShopifyOrder = (shopifyOrderId) => {
        const d = shopGraphQL(ORDER_QUERY, { id: 'gid://shopify/Order/' + shopifyOrderId });
        return d.order;
    };

    // ---------- NetSuite: everything attached to one order ----------
    const findSalesOrder = (key) => {
        key = String(key || '').trim();
        if (!key) return null;
        let f;
        if (/^SO\d+$/i.test(key)) f = [['type', 'anyof', 'SalesOrd'], 'and', ['mainline', 'is', 'T'], 'and', ['numbertext', 'is', key.toUpperCase()]];
        else if (/^#?\d{6,}$/.test(key) && key.replace('#', '').length >= 12) f = [['type', 'anyof', 'SalesOrd'], 'and', ['mainline', 'is', 'T'], 'and', ['custbody_celigo_etail_order_id', 'is', key.replace('#', '')]];
        else f = [['type', 'anyof', 'SalesOrd'], 'and', ['mainline', 'is', 'T'], 'and', ['formulatext: {otherrefnum}', 'is', key.startsWith('#') ? key : '#' + key]];
        const r = runSearch('transaction', f, ['tranid', 'trandate', 'entity', 'total', 'statusref', 'custbody_celigo_etail_order_id', 'otherrefnum'], 5);
        return r[0] || null;
    };

    const nsOrderData = (so) => {
        const shId = so.custbody_celigo_etail_order_id;
        const cols = ['type', 'tranid', 'trandate', 'total', 'amountremaining', 'statusref', 'createdfrom',
            'deposittransaction', 'custbody_celigo_etail_order_id', 'custbody_celigo_etail_refund_id', 'memo', 'postingperiod'];
        // records linked by Celigo order id, by sales order, or created from the SO
        const byOrder = shId ? runSearch('transaction', [['mainline', 'is', 'T'], 'and',
            ['type', 'anyof', ['CustDep', 'CustInvc', 'RtnAuth', 'CustCred', 'CustRfnd', 'CashRfnd']], 'and',
            ['custbody_celigo_etail_order_id', 'is', shId]], cols) : [];
        const byCreated = runSearch('transaction', [['mainline', 'is', 'T'], 'and',
            ['type', 'anyof', ['CustInvc', 'RtnAuth', 'CustDep']], 'and',
            [['createdfrom', 'anyof', so.id], 'or', ['salesorder', 'anyof', so.id]]], cols);
        const all = {}; byOrder.concat(byCreated).forEach(r => { all[r.id] = r; });
        let recs = Object.values(all);
        // credit memos created from the RMAs / invoices
        const parents = recs.filter(r => r.type === 'RtnAuth' || r.type === 'CustInvc').map(r => r.id);
        if (parents.length) {
            runSearch('transaction', [['mainline', 'is', 'T'], 'and', ['type', 'anyof', ['CustCred']], 'and',
                ['createdfrom', 'anyof', parents]], cols).forEach(r => { all[r.id] = r; });
            recs = Object.values(all);
        }
        // deposit applications of the customer deposits
        const cdIds = recs.filter(r => r.type === 'CustDep').map(r => r.id);
        const depAppl = cdIds.length ? runSearch('transaction', [['mainline', 'is', 'T'], 'and', ['type', 'anyof', 'DepAppl'], 'and',
            ['createdfrom', 'anyof', cdIds]], ['tranid', 'trandate', 'total', 'createdfrom', 'appliedtotransaction']) : [];
        // Celigo payout variance records for this order
        const variance = shId ? runSearch('customrecord_celigo_shpf_payout_var_tran',
            [['custrecord_celigo_shpf_tran_src_ordr_id', 'is', shId]],
            ['custrecord_celigo_shpf_orgn_payout_id', 'custrecord_celigo_shpf_payout_tran_type', 'custrecord_celigo_shpf_payout_tran_amnt',
             'custrecord_celigo_shpf_trans_var_type', 'custrecord_celigo_shpf_trans_var_amnt', 'custrecord_celigo_shpf_payout_ns_tran',
             'custrecord_celigo_shpf_trans_deposit_id', 'created']) : [];
        // Celigo eTail order transactions (Shopify payments as synced by Celigo)
        const etail = shId ? runSearch('customrecord_celigo_etail_odr_trnsaction',
            [['custrecord_celigo_etail_trans_orderid', 'is', shId]],
            ['custrecord_celigo_etail_trans_kind', 'custrecord_celigo_etail_trans_gateway', 'custrecord_celigo_etail_trans_amount',
             'custrecord_celigo_etail_trans_status', 'custrecord_celigo_etail_trans_id']) : [];
        return { recs, depAppl, variance, etail };
    };

    // ---------- mismatch rules ----------
    const compareOrder = (so, ns, sh) => {
        const issues = [];
        const add = (sev, area, text) => issues.push({ sev, area, text });
        const of = t => ns.recs.filter(r => r.type === t);
        const cds = of('CustDep'), invs = of('CustInvc'), rmas = of('RtnAuth'), cms = of('CustCred'), rfs = of('CustRfnd').concat(of('CashRfnd'));
        const cdTot = r2(cds.reduce((a, r) => a + num(r.total), 0));
        const daTot = r2(ns.depAppl.reduce((a, r) => a + num(r.total), 0));
        const rfTot = r2(rfs.reduce((a, r) => a + num(r.total), 0));
        const sum = {};
        sum.cdTot = cdTot; sum.daTot = daTot; sum.rfTot = rfTot;

        if (sh) {
            const ok = t => t.status === 'SUCCESS';
            const capt = sh.transactions.filter(t => ok(t) && (t.kind === 'CAPTURE' || t.kind === 'SALE'));
            const card = r2(capt.filter(t => t.gateway !== 'gift_card').reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0));
            const gc = r2(capt.filter(t => t.gateway === 'gift_card').reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0));
            const shRef = sh.transactions.filter(t => ok(t) && t.kind === 'REFUND');
            const shRefCard = r2(shRef.filter(t => t.gateway !== 'gift_card').reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0));
            const shRefGc = r2(shRef.filter(t => t.gateway === 'gift_card').reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0));
            Object.assign(sum, { card, gc, shRefCard, shRefGc });

            // payments
            if (card > TOL && !cds.length) add('High', 'Customer deposit', `Shopify captured ${money(card)} (card) but there is no customer deposit in NetSuite.`);
            else if (Math.abs(cdTot - card) > TOL) add('High', 'Customer deposit', `Customer deposits ${money(cdTot)} vs Shopify card captures ${money(card)} (difference ${money(cdTot - card)}).`);
            if (gc > TOL) add('Info', 'Gift card', `Gift card paid ${money(gc)} – not part of the customer deposit; any refund of the full order must split card / gift card.`);
            const auths = sh.transactions.filter(t => ok(t) && t.kind === 'AUTHORIZATION' && t.gateway !== 'gift_card');
            const captured = capt.filter(t => t.gateway !== 'gift_card').length;
            if (auths.length > captured) add('Medium', 'Customer deposit', `${auths.length - captured} authorization(s) never captured in Shopify – no deposit should exist for them.`);

            // refunds: by Celigo refund id, then by amount
            const nsByRid = {}; rfs.forEach(r => { if (r.custbody_celigo_etail_refund_id) nsByRid[r.custbody_celigo_etail_refund_id] = r; });
            sh.refunds.forEach(rf => {
                const cardAmt = r2((rf.transactions.nodes || []).filter(t => t.status === 'SUCCESS' && t.kind === 'REFUND' && t.gateway !== 'gift_card')
                    .reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0));
                if (cardAmt <= TOL) return;   // $0 order-edit or gift-card-only refund: nothing in NS expected
                const m = nsByRid[rf.legacyResourceId];
                if (!m) {
                    const byAmt = rfs.find(r => !r.custbody_celigo_etail_refund_id && Math.abs(num(r.total) - cardAmt) <= TOL);
                    if (byAmt) add('Medium', 'Refund', `Shopify refund ${rf.legacyResourceId} (${money(cardAmt)}, ${rf.createdAt.slice(0, 10)}) matches NS refund ${byAmt.tranid} by amount but the Celigo refund ID is empty – link it.`);
                    else add('High', 'Refund', `Shopify refund ${rf.legacyResourceId} (${money(cardAmt)}, ${rf.createdAt.slice(0, 10)}) has no NetSuite customer refund.`);
                } else if (Math.abs(num(m.total) - cardAmt) > TOL) {
                    add('High', 'Refund', `NS refund ${m.tranid} = ${money(num(m.total))} but Shopify refund ${rf.legacyResourceId} = ${money(cardAmt)} (difference ${money(num(m.total) - cardAmt)}).`);
                }
            });
            if (Math.abs(rfTot - shRefCard) > TOL) add('High', 'Refund', `Total NS refunds ${money(rfTot)} vs Shopify card refunds ${money(shRefCard)} (difference ${money(rfTot - shRefCard)}).`);

            // status
            const soClosed = /closed|fullyBilled/.test(so.statusref);
            if (sh.cancelledAt && !/closed/.test(so.statusref)) add('Medium', 'Order status', `Order cancelled in Shopify on ${sh.cancelledAt.slice(0, 10)} but the sales order is "${so.statusref_t || so.statusref}".`);
            if (/IN_PROGRESS|RETURN_REQUESTED|OPEN/i.test(sh.returnStatus || '')) {
                const openRma = rmas.filter(r => /pending|partially/i.test(r.statusref));
                add('Medium', 'Return', `Shopify return status ${sh.returnStatus}; NetSuite RMAs open: ${openRma.length ? openRma.map(r => r.tranid).join(', ') : 'none'}.` +
                    (rmas.length ? '' : ' No RMA exists in NetSuite.'));
            }
            if (/RETURNED|CLOSED/i.test(sh.returnStatus || '') && rmas.some(r => /pending/i.test(r.statusref)))
                add('Medium', 'Return', 'Return closed in Shopify but the NetSuite RMA is still pending.');
            if (!soClosed && /REFUNDED/.test(sh.displayFinancialStatus) && !sh.cancelledAt)
                add('Low', 'Order status', 'Fully refunded in Shopify; sales order still open.');
        }

        // NetSuite-only checks
        cds.forEach(c => {
            if (c.statusref === 'notDeposited') add('High', 'Bank deposit', `Customer deposit ${c.tranid} (${money(num(c.total))}, ${c.trandate}) is still in Undeposited Funds.`);
            else if (!c.deposittransaction) add('Medium', 'Bank deposit', `Customer deposit ${c.tranid} is applied but was never included in a bank deposit.`);
        });
        rfs.forEach(r => { if (!r.deposittransaction) add('High', 'Bank deposit', `Customer refund ${r.tranid} (${money(num(r.total))}, ${r.trandate}) is not in any bank deposit.`); });
        invs.forEach(v => { if (num(v.amountremaining) > TOL) add('Medium', 'Invoice', `Invoice ${v.tranid} has an open balance of ${money(num(v.amountremaining))} (deposit did not cover it – check discount / tax / shipping).`); });
        cms.forEach(v => { if (num(v.amountremaining) > TOL) add('Medium', 'Credit memo', `Credit memo ${v.tranid} has ${money(num(v.amountremaining))} not refunded or applied.`); });
        rmas.forEach(v => { if (/pending/i.test(v.statusref)) add('Medium', 'Return', `RMA ${v.tranid} is ${v.statusref_t || v.statusref}.`); });
        const amts = {}; cds.forEach(c => { amts[c.total] = (amts[c.total] || 0) + 1; });
        if (Object.values(amts).some(n => n > 1)) add('High', 'Customer deposit', 'Two or more customer deposits with the same amount – possible duplicate.');
        ns.variance.forEach(v => {
            add('Info', 'Payout variance', `Celigo variance (${v.custrecord_celigo_shpf_trans_var_type}, ${v.custrecord_celigo_shpf_payout_tran_type}) ` +
                `payout ${v.custrecord_celigo_shpf_orgn_payout_id}: Shopify ${money(v.custrecord_celigo_shpf_payout_tran_amnt)}, variance ${money(v.custrecord_celigo_shpf_trans_var_amnt)}, created ${v.created}. Check it is resolved by the records above.`);
        });
        return { issues, sum };
    };

    const selfUrl = (params) => {
        const s = runtime.getCurrentScript();
        return url.resolveScript({ scriptId: s.id, deploymentId: s.deploymentId, params });
    };

    // ---------- HTML pieces ----------
    const CSS = `<style>
      .ar{font-family:Arial,sans-serif;font-size:12px;color:#222;max-width:1400px}
      .ar h2{font-size:16px;margin:18px 0 6px} .ar h3{font-size:13px;margin:14px 0 4px}
      .ar table{border-collapse:collapse;width:100%;margin-bottom:8px}
      .ar th{background:#1F3864;color:#fff;text-align:left;padding:4px 6px;font-weight:bold}
      .ar td{border-bottom:1px solid #ddd;padding:4px 6px;vertical-align:top}
      .ar .num{text-align:right;white-space:nowrap}
      .ar .High{background:#F8CBAD}.ar .Medium{background:#FFE699}.ar .Low,.ar .OK{background:#E2EFDA}.ar .Info{background:#DDEBF7}
      .ar .kpi{display:inline-block;border:1px solid #ccc;padding:6px 10px;margin:0 8px 8px 0;min-width:140px}
      .ar .kpi b{display:block;font-size:14px} .ar .muted{color:#777}
    </style>`;
    const table = (head, rows) => `<table><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr>` +
        (rows.length ? rows.map(r => `<tr${r.cls ? ` class="${r.cls}"` : ''}>${r.cells.map((c, i) => `<td${r.num && r.num.indexOf(i) >= 0 ? ' class="num"' : ''}>${c}</td>`).join('')}</tr>`).join('')
            : `<tr><td colspan="${head.length}" class="muted">None</td></tr>`) + '</table>';
    const kpi = (label, value) => `<span class="kpi">${esc(label)}<b>${value}</b></span>`;

    const renderOrder = (key) => {
        const so = findSalesOrder(key);
        if (!so) return `<p>No sales order found for <b>${esc(key)}</b> (use SO number, Shopify order ID, or Shopify order name like #3351402509).</p>`;
        const ns = nsOrderData(so);
        let sh = null, shErr = '';
        if (so.custbody_celigo_etail_order_id) {
            try { sh = getShopifyOrder(so.custbody_celigo_etail_order_id); }
            catch (e) { shErr = e.message; log.error('Shopify', e.message); }
        }
        const { issues, sum } = compareOrder(so, ns, sh);
        const sevOrder = { High: 0, Medium: 1, Low: 2, Info: 3 };
        issues.sort((a, b) => sevOrder[a.sev] - sevOrder[b.sev]);

        let h = `<h2>${link('SalesOrd', so.id, so.tranid)} · ${esc(so.otherrefnum)} · ${esc(so.entity_t || '')}</h2>`;
        h += kpi('NS sales order', `${esc(so.statusref_t || so.statusref)} · ${money(so.total)}`);
        if (sh) {
            h += kpi('Shopify', `${esc(sh.displayFinancialStatus)} · ${esc(sh.displayFulfillmentStatus)}${sh.cancelledAt ? ' · CANCELLED' : ''}${sh.returnStatus && sh.returnStatus !== 'NO_RETURN' ? ' · ' + esc(sh.returnStatus) : ''}`);
            h += kpi('Shopify paid (card / gift card)', `${money(sum.card)} / ${money(sum.gc)}`);
            h += kpi('Shopify refunded (card / gift card)', `${money(sum.shRefCard)} / ${money(sum.shRefGc)}`);
        } else h += kpi('Shopify', shErr ? 'Error: ' + esc(shErr) : 'No Shopify order ID on SO');
        h += kpi('NS deposits / applied / refunds', `${money(sum.cdTot)} / ${money(sum.daTot)} / ${money(sum.rfTot)}`);
        h += kpi('Records attached', String(ns.recs.length + ns.depAppl.length + 1));

        h += '<h3>What does not match</h3>' + table(['Severity', 'Area', 'Finding'],
            issues.length ? issues.map(i => ({ cls: i.sev, cells: [i.sev, esc(i.area), esc(i.text)] })) : [{ cls: 'OK', cells: ['OK', '', 'NetSuite matches Shopify for this order.'] }]);

        const order = { CustDep: 1, CustInvc: 2, RtnAuth: 3, CustCred: 4, CustRfnd: 5, CashRfnd: 5 };
        const recRows = ns.recs.sort((a, b) => (order[a.type] || 9) - (order[b.type] || 9)).map(r => ({
            num: [3, 4], cells: [esc(r.type_t || r.type), link(r.type, r.id, r.tranid), esc(r.trandate), money(num(r.total)),
                r.amountremaining !== '' ? money(num(r.amountremaining)) : '', esc(r.statusref_t || r.statusref),
                esc(r.postingperiod_t || ''), r.deposittransaction ? link('Deposit', r.deposittransaction, r.deposittransaction_t) : (/CustDep|CustRfnd|CashRfnd/.test(r.type) ? '<b>Not banked</b>' : ''),
                esc(r.custbody_celigo_etail_refund_id || '')]
        }));
        h += `<h3>NetSuite records attached (${ns.recs.length})</h3>` + table(['Type', 'Number', 'Date', 'Amount', 'Open', 'Status', 'Period', 'Bank deposit', 'Celigo refund ID'], recRows);
        h += `<h3>Deposit applications (${ns.depAppl.length})</h3>` + table(['Number', 'Date', 'Amount', 'From deposit', 'Applied to'],
            ns.depAppl.map(d => ({ num: [2], cells: [link('DepAppl', d.id, d.tranid), esc(d.trandate), money(num(d.total)), esc(d.createdfrom_t || ''), esc(d.appliedtotransaction_t || '')] })));
        if (sh) {
            h += `<h3>Shopify transactions (${sh.transactions.length})</h3>` + table(['Kind', 'Status', 'Gateway', 'Amount', 'Date'],
                sh.transactions.map(t => ({ num: [3], cells: [esc(t.kind), esc(t.status), esc(t.gateway), money(t.amountSet.shopMoney.amount), esc((t.processedAt || '').slice(0, 10))] })));
            h += `<h3>Shopify refunds (${sh.refunds.length})</h3>` + table(['Refund ID', 'Date', 'Total refunded', 'Card part', 'Note'],
                sh.refunds.map(rf => {
                    const card = (rf.transactions.nodes || []).filter(t => t.status === 'SUCCESS' && t.kind === 'REFUND' && t.gateway !== 'gift_card').reduce((a, t) => a + num(t.amountSet.shopMoney.amount), 0);
                    return { num: [2, 3], cells: [esc(rf.legacyResourceId), esc(rf.createdAt.slice(0, 10)), money(rf.totalRefundedSet.shopMoney.amount), money(card), esc(rf.note || '')] };
                }));
            h += `<h3>Shopify returns</h3>` + table(['Return', 'Status'], (sh.returns.nodes || []).map(x => ({ cells: [esc(x.name), esc(x.status)] })));
        }
        h += `<h3>Celigo payout variance records (${ns.variance.length})</h3>` + table(['Payout', 'Type', 'Variance type', 'Shopify amount', 'Variance', 'NS transaction', 'Created'],
            ns.variance.map(v => ({ num: [3, 4], cells: [esc(v.custrecord_celigo_shpf_orgn_payout_id), esc(v.custrecord_celigo_shpf_payout_tran_type), esc(v.custrecord_celigo_shpf_trans_var_type),
                money(v.custrecord_celigo_shpf_payout_tran_amnt), money(v.custrecord_celigo_shpf_trans_var_amnt), esc(v.custrecord_celigo_shpf_payout_ns_tran_t || v.custrecord_celigo_shpf_payout_ns_tran || ''), esc(v.created)] })));
        h += `<h3>Celigo eTail transactions synced (${ns.etail.length})</h3>` + table(['Kind', 'Gateway', 'Status', 'Amount', 'Shopify transaction ID'],
            ns.etail.map(e => ({ num: [3], cells: [esc(e.custrecord_celigo_etail_trans_kind), esc(e.custrecord_celigo_etail_trans_gateway), esc(e.custrecord_celigo_etail_trans_status), money(e.custrecord_celigo_etail_trans_amount), esc(e.custrecord_celigo_etail_trans_id)] })));
        return h;
    };

    // ---------- payout view ----------
    const renderPayout = (payoutId) => {
        payoutId = String(payoutId || '').trim();
        const deps = runSearch('transaction', [['type', 'anyof', 'Deposit'], 'and', ['mainline', 'is', 'T'], 'and', ['memo', 'is', payoutId]],
            ['tranid', 'trandate', 'total', 'postingperiod']);
        const poRec = runSearch('customrecord_celigo_shopify_payout', [['custrecord_celigo_shopify_payout_id', 'is', payoutId]],
            ['custrecord_celigo_shopify_payout_date', 'custrecord_celigo_shopify_payout_amount'], 1)[0];

        // Shopify balance transactions for this payout
        let bt = [], shErr = '';
        try { bt = shopRestAll(`shopify_payments/balance/transactions.json?payout_id=${encodeURIComponent(payoutId)}&limit=250`).filter(t => t.type !== 'payout'); }
        catch (e) { shErr = e.message; }

        // NS deposit lines (read only: load, never save)
        const inDep = {}; let nsLines = [], misc = [], fees = 0;
        deps.forEach(d => {
            const rec = record.load({ type: 'deposit', id: d.id });
            for (let i = 0; i < rec.getLineCount({ sublistId: 'payment' }); i++) {
                if (!rec.getSublistValue({ sublistId: 'payment', fieldId: 'deposit', line: i })) continue;
                const l = { dep: d, id: rec.getSublistValue({ sublistId: 'payment', fieldId: 'id', line: i }),
                    type: rec.getSublistValue({ sublistId: 'payment', fieldId: 'type', line: i }),
                    doc: rec.getSublistValue({ sublistId: 'payment', fieldId: 'docnumber', line: i }),
                    amt: parseFloat(rec.getSublistValue({ sublistId: 'payment', fieldId: 'paymentamount', line: i })) || 0 };
                nsLines.push(l); inDep[l.id] = d;
            }
            ['cashback', 'other'].forEach(sub => {
                for (let i = 0; i < rec.getLineCount({ sublistId: sub }); i++) {
                    const acct = rec.getSublistText({ sublistId: sub, fieldId: 'account', line: i });
                    const amt = parseFloat(rec.getSublistValue({ sublistId: sub, fieldId: 'amount', line: i })) || 0;
                    if (/fee/i.test(acct)) fees += amt; else misc.push({ dep: d, acct, amt: sub === 'cashback' ? -amt : amt, memo: rec.getSublistValue({ sublistId: sub, fieldId: 'memo', line: i }) });
                }
            });
        });

        // NS customer deposits / refunds for the orders in the payout, to see what exists outside this deposit
        const orderIds = [...new Set(bt.map(t => t.source_order_id).filter(Boolean).map(String))];
        const nsByOrder = {};
        for (let k = 0; k < orderIds.length; k += 200) {
            const chunk = orderIds.slice(k, k + 200); const f = [];
            chunk.forEach((o, i) => { if (i) f.push('or'); f.push(['custbody_celigo_etail_order_id', 'is', o]); });
            runSearch('transaction', [['mainline', 'is', 'T'], 'and', ['type', 'anyof', ['CustDep', 'CustRfnd']], 'and', f],
                ['type', 'tranid', 'total', 'statusref', 'deposittransaction', 'custbody_celigo_etail_order_id'])
                .forEach(r => { (nsByOrder[r.custbody_celigo_etail_order_id] = nsByOrder[r.custbody_celigo_etail_order_id] || []).push(r); });
        }
        const soByOrder = {};
        for (let k = 0; k < orderIds.length; k += 200) {
            const chunk = orderIds.slice(k, k + 200); const f = [];
            chunk.forEach((o, i) => { if (i) f.push('or'); f.push(['custbody_celigo_etail_order_id', 'is', o]); });
            runSearch('transaction', [['type', 'anyof', 'SalesOrd'], 'and', ['mainline', 'is', 'T'], 'and', f], ['tranid', 'custbody_celigo_etail_order_id'])
                .forEach(r => { soByOrder[r.custbody_celigo_etail_order_id] = r; });
        }

        const used = {}; const rows = []; let shTot = 0;
        bt.forEach(t => {
            const amt = parseFloat(t.amount) || 0; shTot += parseFloat(t.net) || 0;
            const oid = t.source_order_id ? String(t.source_order_id) : '';
            const so = soByOrder[oid];
            let status = 'OK', cls = 'OK', ns = '';
            if (t.type === 'charge' || t.type === 'refund') {
                const want = t.type === 'charge' ? 'CustDep' : 'CustRfnd';
                const cands = (nsByOrder[oid] || []).filter(r => r.type === want);
                const exact = cands.find(r => !used[r.id] && Math.abs(num(r.total) - Math.abs(amt)) <= TOL);
                if (!exact) {
                    status = cands.length ? `NS ${want === 'CustDep' ? 'deposit' : 'refund'} exists but amount differs (${cands.map(r => r.tranid + ' ' + money(num(r.total))).join(', ')})` : `Missing in NetSuite (no ${want === 'CustDep' ? 'customer deposit' : 'customer refund'})`;
                    cls = 'High';
                } else {
                    used[exact.id] = 1;
                    ns = link(want, exact.id, exact.tranid);
                    if (!inDep[exact.id]) { status = exact.deposittransaction ? `In another bank deposit (${esc(exact.deposittransaction_t)})` : 'Exists but NOT in this bank deposit'; cls = 'High'; }
                }
            } else { status = `Shopify ${t.type} – should be its own line (fee/adjustment)`; cls = 'Info'; }
            const orderLink = oid ? `<a href="${selfUrl({ custpage_mode: 'order', custpage_key: oid })}" target="_blank">${esc(oid)}</a>` : '';
            rows.push({ cls, num: [4, 5, 6], cells: [esc(t.processed_at ? t.processed_at.slice(0, 10) : ''), esc(t.type), so ? link('SalesOrd', so.id, so.tranid) : esc(oid ? 'no SO' : ''), orderLink,
                money(amt), money(-(parseFloat(t.fee) || 0)), money(t.net), ns, status] });
        });
        // NS lines in the deposit that Shopify does not have in this payout
        const extra = nsLines.filter(l => !used[l.id]).map(l => ({ cls: 'Medium', num: [3], cells: [link('Deposit', l.dep.id, l.dep.tranid), esc(l.type), esc(l.doc), money(l.amt), 'In NS deposit but not matched to a Shopify transaction of this payout'] }));

        const depTot = deps.reduce((a, d) => a + (parseFloat(d.total) || 0), 0);
        let h = `<h2>Shopify payout ${esc(payoutId)}${poRec ? ' · ' + esc(poRec.custrecord_celigo_shopify_payout_date) : ''}</h2>`;
        h += kpi('Shopify payout (net of transactions)', bt.length ? money(r2(shTot)) : (poRec ? money(poRec.custrecord_celigo_shopify_payout_amount) : '?'));
        h += kpi('NetSuite deposit(s)', deps.length ? deps.map(d => link('Deposit', d.id, d.tranid)).join(', ') + ' · ' + money(depTot) : '<b>NONE</b>');
        h += kpi('Difference', money(r2((bt.length ? shTot : num(poRec && poRec.custrecord_celigo_shopify_payout_amount)) - depTot)));
        h += kpi('Fees in NS deposit', money(fees));
        h += kpi('Misc adjustment lines', `${misc.length} · ${money(misc.reduce((a, m) => a + m.amt, 0))}`);
        if (shErr) h += `<p class="High">Shopify error: ${esc(shErr)}</p>`;
        const bad = rows.filter(r => r.cls === 'High').length;
        h += `<h3>Shopify transactions in this payout (${rows.length}; ${bad} not matching)</h3>` +
            table(['Date', 'Type', 'Sales order', 'Shopify order ID', 'Amount', 'Fee', 'Net', 'NS record', 'Status'],
                rows.sort((a, b) => (a.cls === 'High' ? 0 : 1) - (b.cls === 'High' ? 0 : 1)));
        h += `<h3>NS deposit lines not matched to this payout (${extra.length})</h3>` + table(['Deposit', 'Type', 'Document', 'Amount', 'Status'], extra);
        h += `<h3>Misc / other lines in the NS deposit (${misc.length})</h3>` + table(['Deposit', 'Account', 'Amount', 'Memo'],
            misc.map(m => ({ num: [2], cells: [link('Deposit', m.dep.id, m.dep.tranid), esc(m.acct), money(m.amt), esc(m.memo || '')] })));
        return h;
    };

    // ---------- entry ----------
    const onRequest = (ctx) => {
        const p = ctx.request.parameters;
        const form = serverWidget.createForm({ title: 'Shopify ↔ NetSuite Reconciliation (read-only)' });
        const mode = form.addField({ id: 'custpage_mode', type: serverWidget.FieldType.SELECT, label: 'View' });
        mode.addSelectOption({ value: 'order', text: 'Order check', isSelected: p.custpage_mode !== 'payout' });
        mode.addSelectOption({ value: 'payout', text: 'Payout / bank deposit check', isSelected: p.custpage_mode === 'payout' });
        const key = form.addField({ id: 'custpage_key', type: serverWidget.FieldType.TEXT,
            label: 'SO number, Shopify order ID / #name, or Shopify payout ID' });
        key.defaultValue = p.custpage_key || '';
        form.addSubmitButton({ label: 'Check' });
        const out = form.addField({ id: 'custpage_out', type: serverWidget.FieldType.INLINEHTML, label: ' ' });
        out.updateLayoutType({ layoutType: serverWidget.FieldLayoutType.OUTSIDEBELOW });
        let html = '';
        try {
            if (p.custpage_key) html = p.custpage_mode === 'payout' ? renderPayout(p.custpage_key) : renderOrder(p.custpage_key);
            else html = '<p class="muted">Enter an order or payout and click Check. Nothing is created or changed.</p>';
        } catch (e) {
            log.error('recon', e);
            html = `<p class="High">Error: ${esc(e.message || e)}</p>`;
        }
        out.defaultValue = CSS + '<div class="ar">' + html + '</div>';
        ctx.response.writePage(form);
    };

    return { onRequest };
});
