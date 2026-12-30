/**
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 */
define(['N/search', 'N/record', 'N/log', 'N/runtime'], function (search, record, log, runtime) {

    var SAVED_SEARCH_ID = '';

    var SO_SEARCH_ID = 'customsearch_also_slaes_order_3pl_status';
    var TO_SEARCH_ID = 'customsearch_also_to_line_details';

    var BODY_STATUS_FIELD = 'custbody_3pl_export_status';
    var LINE_STATUS_FIELD = 'custcol_3pl_export_status';
    var EXPORT_QTY_FIELD = 'custcol_3pl_export_quantity';

    var PARENT_COMP_FIELD = 'custcol_item_parentcomp';
    var COMPONENT_PARENT_FIELD = 'custcol_parent_item';
    var RELATED_COMPONENT_FIELD = 'custitem_related_components';

    var PC_PARENT = '1';
    var PC_COMPONENT = '2';
    var PC_ADDON = '3';
    var PC_MERCH = '4';
    var PC_FILLER = '5';

    var STATUS_READY = '1';
    var STATUS_SENT = '2';
    var STATUS_ERROR = '3';
    var STATUS_NOT_RELEASED = '4';
    var STATUS_PARTIAL_READY = '6';
    var STATUS_PARTIAL_SENT = '7';
    var STATUS_FULFILLED = '8';
    var STATUS_PARTIAL_FULFILLED = '9';
    var STATUS_HOLD = '10';

    var SEKO_LOCATION_ID = '7';

    var IGNORE_ITEM_IDS = {
        '907': true,
        '909': true
    };

    var EPSILON = 0.00001;

    function getScriptSearchId() {
        var searchId = runtime.getCurrentScript().getParameter({
            name: 'custscript_3pl_saved_search'
        });

        return String(searchId || '').trim();
    }

    function getInputData() {
        SAVED_SEARCH_ID = getScriptSearchId();

        if (!SAVED_SEARCH_ID) {
            throw 'Missing required script parameter: custscript_3pl_saved_search';
        }

        log.audit('getInputData', 'Loading saved search: ' + SAVED_SEARCH_ID);

        return search.load({
            id: SAVED_SEARCH_ID
        });
    }

    function map(context) {
        try {
            var row = JSON.parse(context.value);
            var recId = '';

            if (row.values && row.values['GROUP(internalid)']) {
                recId = String(row.values['GROUP(internalid)'].value || row.values['GROUP(internalid)'] || '');
            } else if (row.values && row.values.internalid) {
                recId = String(row.values.internalid.value || row.values.internalid || '');
            } else if (row.id) {
                recId = String(row.id || '');
            }

            if (!recId) {
                log.error('MAP ERROR', {
                    message: 'Transaction internal id not found in saved search result',
                    row: context.value
                });
                return;
            }

            context.write({
                key: recId,
                value: recId
            });

        } catch (e) {
            log.error('MAP ERROR', e);
        }
    }

    function reduce(context) {
        try {
            SAVED_SEARCH_ID = getScriptSearchId();

            if (SAVED_SEARCH_ID === TO_SEARCH_ID) {
                processTransferOrder(context.key);
                return;
            }

            if (SAVED_SEARCH_ID !== SO_SEARCH_ID) {
                log.error('UNKNOWN SEARCH ID', {
                    searchId: SAVED_SEARCH_ID,
                    recordId: context.key
                });
                return;
            }

            var soId = context.key;

            log.audit('REDUCE START', {
                soId: soId
            });

            var soRec = record.load({
                type: record.Type.SALES_ORDER,
                id: soId,
                isDynamic: false
            });

            var bodyStatus = String(soRec.getValue({
                fieldId: BODY_STATUS_FIELD
            }) || '');

            if (
                bodyStatus === STATUS_SENT ||
                bodyStatus === STATUS_ERROR ||
                bodyStatus === STATUS_HOLD ||
                bodyStatus === STATUS_FULFILLED
            ) {
                log.debug('SKIP BODY STATUS', {
                    soId: soId,
                    bodyStatus: bodyStatus
                });
                return;
            }

            var parentGroups = {};
            var addonLines = [];
            var merchLines = [];
            var targetByLineKey = {};
            var protectedByLineKey = {};
            var groupExportQtyByLineKey = {};
            var eligibleLineByLineKey = {};
            var countForHeaderByLineKey = {};
            var allowAddonStatusUpdate = false;
            var hasParentItemOnOrder = false;
            var lineCount = soRec.getLineCount({ sublistId: 'item' });
            var i = 0;

            for (i = 0; i < lineCount; i++) {
                var lineUniqueKey = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'lineuniquekey',
                    line: i
                }) || '');

                var itemId = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'item',
                    line: i
                }) || '');

                var locationId = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'location',
                    line: i
                }) || '');

                var qty = Number(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantity',
                    line: i
                }) || 0);

                var qtyCommitted = Number(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantitycommitted',
                    line: i
                }) || 0);

                var qtyFulfilled = Number(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantityfulfilled',
                    line: i
                }) || 0);

                var lineStatus = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: LINE_STATUS_FIELD,
                    line: i
                }) || '');

                var parentComp = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: PARENT_COMP_FIELD,
                    line: i
                }) || '');

                var parentItemId = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: COMPONENT_PARENT_FIELD,
                    line: i
                }) || '');

                if (!isValidForStatus(locationId, itemId)) {
                    continue;
                }

                if (parentComp === PC_PARENT) {
                    hasParentItemOnOrder = true;
                }

                eligibleLineByLineKey[lineUniqueKey] = true;

                if (
                    lineStatus === STATUS_SENT ||
                    lineStatus === STATUS_ERROR ||
                    lineStatus === STATUS_HOLD ||
                    lineStatus === STATUS_FULFILLED
                ) {
                    protectedByLineKey[lineUniqueKey] = true;
                    continue;
                }

                if (!parentComp) {
                    continue;
                }

                var lineObj = {
                    soId: soId,
                    lineUniqueKey: lineUniqueKey,
                    itemId: itemId,
                    qty: qty,
                    qtyCommitted: qtyCommitted,
                    qtyFulfilled: qtyFulfilled,
                    lineStatus: lineStatus,
                    parentComp: parentComp,
                    parentItemId: parentItemId,
                    locationId: locationId
                };

                if (parentComp === PC_PARENT) {
                    if (!parentGroups[itemId]) {
                        parentGroups[itemId] = {
                            parentLines: [],
                            componentLines: []
                        };
                    }
                    parentGroups[itemId].parentLines.push(lineObj);

                } else if (parentComp === PC_COMPONENT || parentComp === PC_FILLER) {
                    if (!parentItemId) {
                        addonLines.push(lineObj);
                    } else {
                        if (!parentGroups[parentItemId]) {
                            parentGroups[parentItemId] = {
                                parentLines: [],
                                componentLines: []
                            };
                        }
                        parentGroups[parentItemId].componentLines.push(lineObj);
                    }

                } else if (parentComp === PC_ADDON) {
                    addonLines.push(lineObj);

                } else if (parentComp === PC_MERCH) {
                    merchLines.push(lineObj);
                }
            }

            var relatedComponentsMap = getRelatedComponentsMap(Object.keys(parentGroups));

            var parentItemKey = '';
            for (parentItemKey in parentGroups) {
                if (!parentGroups.hasOwnProperty(parentItemKey)) continue;

                var grp = parentGroups[parentItemKey];
                var groupEval = evaluateParentGroup(parentItemKey, grp, relatedComponentsMap[parentItemKey]);

                for (var exportKey in groupEval.exportQtyByLineKey) {
                    if (groupEval.exportQtyByLineKey.hasOwnProperty(exportKey)) {
                        groupExportQtyByLineKey[exportKey] = groupEval.exportQtyByLineKey[exportKey];
                    }
                }

                if (groupEval.target === STATUS_READY || groupEval.target === STATUS_PARTIAL_READY) {
                    allowAddonStatusUpdate = true;
                }

                if (groupEval.target) {
                    markGroupLines(grp.parentLines, groupEval.target, targetByLineKey, countForHeaderByLineKey);
                    markGroupLines(grp.componentLines, groupEval.target, targetByLineKey, countForHeaderByLineKey);
                } else {
                    preserveExistingPartialStatuses(grp.parentLines, targetByLineKey, countForHeaderByLineKey);
                    preserveExistingPartialStatuses(grp.componentLines, targetByLineKey, countForHeaderByLineKey);
                }
            }

            if (allowAddonStatusUpdate || !hasParentItemOnOrder) {
                for (i = 0; i < addonLines.length; i++) {
                    var addonTarget = getRegularTarget(addonLines[i]);
                    targetByLineKey[String(addonLines[i].lineUniqueKey)] = addonTarget;
                    countForHeaderByLineKey[String(addonLines[i].lineUniqueKey)] = true;
                }
            }

            for (i = 0; i < merchLines.length; i++) {
                var merchTarget = getRegularTarget(merchLines[i]);
                targetByLineKey[String(merchLines[i].lineUniqueKey)] = merchTarget;
                countForHeaderByLineKey[String(merchLines[i].lineUniqueKey)] = true;
            }

            var changed = false;
            var hasReady = false;
            var hasPartial = false;
            var hasBlankCounted = false;
            var hasCountedLines = false;

            for (i = 0; i < lineCount; i++) {
                var luk = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'lineuniquekey',
                    line: i
                }) || '');

                if (!eligibleLineByLineKey[luk]) {
                    continue;
                }

                var currentParentComp = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: PARENT_COMP_FIELD,
                    line: i
                }) || '');

                if (!currentParentComp) {
                    continue;
                }

                var currentLineStatus = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: LINE_STATUS_FIELD,
                    line: i
                }) || '');

                var currentCommittedQty = Number(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantitycommitted',
                    line: i
                }) || 0);

                var currentParentItemId = String(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: COMPONENT_PARENT_FIELD,
                    line: i
                }) || '');

                var exportQtyToSet = currentCommittedQty;

                if (groupExportQtyByLineKey.hasOwnProperty(luk)) {
                    // parent / component / filler line inside an evaluated bundle group
                    exportQtyToSet = Number(groupExportQtyByLineKey[luk] || 0);
                } else if (currentParentComp === PC_PARENT) {
                    exportQtyToSet = 0;
                } else if ((currentParentComp === PC_COMPONENT || currentParentComp === PC_FILLER) && currentParentItemId) {
                    exportQtyToSet = 0;
                } else {
                    exportQtyToSet = currentCommittedQty;
                }

                var currentExportQty = Number(soRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: EXPORT_QTY_FIELD,
                    line: i
                }) || 0);

                if (!sameNumber(currentExportQty, exportQtyToSet)) {
                    soRec.setSublistValue({
                        sublistId: 'item',
                        fieldId: EXPORT_QTY_FIELD,
                        line: i,
                        value: exportQtyToSet
                    });
                    changed = true;
                }

                if (protectedByLineKey[luk]) {
                    continue;
                }

                var target = '';
                if (targetByLineKey.hasOwnProperty(luk)) {
                    target = String(targetByLineKey[luk] || '');
                }

                if (currentLineStatus !== target) {
                    soRec.setSublistValue({
                        sublistId: 'item',
                        fieldId: LINE_STATUS_FIELD,
                        line: i,
                        value: target || ''
                    });
                    changed = true;
                }

                if (countForHeaderByLineKey[luk]) {
                    hasCountedLines = true;

                    if (target === STATUS_READY) {
                        hasReady = true;
                    } else if (target === STATUS_PARTIAL_READY) {
                        hasPartial = true;
                    } else {
                        hasBlankCounted = true;
                    }
                }
            }

            var newBodyStatus = '';

            if (!hasCountedLines) {
                newBodyStatus = '';
            } else if (hasReady && !hasPartial && !hasBlankCounted) {
                newBodyStatus = STATUS_READY;
            } else if (hasReady || hasPartial) {
                newBodyStatus = STATUS_PARTIAL_READY;
            } else {
                if (
                    String(bodyStatus) === STATUS_PARTIAL_SENT ||
                    String(bodyStatus) === STATUS_PARTIAL_FULFILLED
                ) {
                    newBodyStatus = bodyStatus;
                } else {
                    newBodyStatus = '';
                }
            }

            if (String(bodyStatus) !== String(newBodyStatus || '')) {
                soRec.setValue({
                    fieldId: BODY_STATUS_FIELD,
                    value: newBodyStatus || ''
                });
                changed = true;
            }

            if (changed) {
                var saveId = soRec.save({
                    enableSourcing: false,
                    ignoreMandatoryFields: true
                });

                log.audit('SO SAVED', {
                    soId: soId,
                    saveId: saveId,
                    newBodyStatus: newBodyStatus
                });
            } else {
                log.debug('NO CHANGES', {
                    soId: soId
                });
            }

        } catch (e) {
            log.error('REDUCE ERROR', {
                id: context.key,
                message: e.message,
                stack: e.stack
            });
        }
    }

    function processTransferOrder(toId) {
        try {
            log.audit('TO REDUCE START', { toId: toId });

            var toRec = record.load({
                type: record.Type.TRANSFER_ORDER,
                id: toId,
                isDynamic: false
            });

            var bodyStatus = String(toRec.getValue({
                fieldId: BODY_STATUS_FIELD
            }) || '');

            if (
                bodyStatus === STATUS_SENT ||
                bodyStatus === STATUS_ERROR ||
                bodyStatus === STATUS_HOLD ||
                bodyStatus === STATUS_FULFILLED
            ) {
                log.debug('SKIP TO BODY STATUS', {
                    toId: toId,
                    bodyStatus: bodyStatus
                });
                return;
            }

            var lineCount = toRec.getLineCount({ sublistId: 'item' });

            var changed = false;
            var hasEligibleLine = false;
            var hasAnyCommitted = false;
            var allLinesFullyCommitted = true;

            for (var i = 0; i < lineCount; i++) {

                var itemId = String(toRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'item',
                    line: i
                }) || '');

                if (isIgnoredItem(itemId)) {
                    continue;
                }

                var qty = Number(toRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantity',
                    line: i
                }) || 0);

                var qtyCommitted = Number(toRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: 'quantitycommitted',
                    line: i
                }) || 0);

                var currentLineStatus = String(toRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: LINE_STATUS_FIELD,
                    line: i
                }) || '');

                if (
                    currentLineStatus === STATUS_SENT ||
                    currentLineStatus === STATUS_ERROR ||
                    currentLineStatus === STATUS_HOLD ||
                    currentLineStatus === STATUS_FULFILLED
                ) {
                    continue;
                }

                hasEligibleLine = true;

                var targetLineStatus = '';

                if (qtyCommitted > 0) {
                    hasAnyCommitted = true;
                }

                if (qty > 0 && qtyCommitted >= qty) {
                    targetLineStatus = STATUS_READY;
                } else if (qtyCommitted > 0) {
                    targetLineStatus = STATUS_PARTIAL_READY;
                    allLinesFullyCommitted = false;
                } else {
                    targetLineStatus = '';
                    allLinesFullyCommitted = false;
                }

                if (currentLineStatus !== targetLineStatus) {
                    toRec.setSublistValue({
                        sublistId: 'item',
                        fieldId: LINE_STATUS_FIELD,
                        line: i,
                        value: targetLineStatus
                    });
                    changed = true;
                }

                var currentExportQty = Number(toRec.getSublistValue({
                    sublistId: 'item',
                    fieldId: EXPORT_QTY_FIELD,
                    line: i
                }) || 0);

                if (currentExportQty !== qtyCommitted) {
                    toRec.setSublistValue({
                        sublistId: 'item',
                        fieldId: EXPORT_QTY_FIELD,
                        line: i,
                        value: qtyCommitted
                    });
                    changed = true;
                }
            }

            var newBodyStatus = '';

            if (hasEligibleLine && allLinesFullyCommitted) {
                newBodyStatus = STATUS_READY;
            } else if (hasEligibleLine && hasAnyCommitted) {
                newBodyStatus = STATUS_PARTIAL_READY;
            } else {
                newBodyStatus = '';
            }

            if (bodyStatus !== newBodyStatus) {
                toRec.setValue({
                    fieldId: BODY_STATUS_FIELD,
                    value: newBodyStatus
                });
                changed = true;
            }

            if (changed) {
                var saveId = toRec.save({
                    enableSourcing: false,
                    ignoreMandatoryFields: true
                });

                log.audit('TO SAVED', {
                    toId: toId,
                    saveId: saveId,
                    newBodyStatus: newBodyStatus
                });
            } else {
                log.debug('NO TO CHANGES', { toId: toId });
            }

        } catch (e) {
            log.error('TO REDUCE ERROR', {
                toId: toId,
                message: e.message,
                stack: e.stack
            });
        }
    }

    /*
     * Looks up custitem_related_components for every parent item on the order.
     * Returns { parentItemId: ['childId1', 'childId2', ...] }
     */
    function getRelatedComponentsMap(parentItemIds) {
        var map = {};

        if (!parentItemIds || !parentItemIds.length) {
            return map;
        }

        search.create({
            type: search.Type.ITEM,
            filters: [
                ['internalid', 'anyof', parentItemIds]
            ],
            columns: [
                'internalid',
                RELATED_COMPONENT_FIELD
            ]
        }).run().each(function (result) {
            var parentId = String(result.getValue({ name: 'internalid' }) || '');
            var childValue = String(result.getValue({ name: RELATED_COMPONENT_FIELD }) || '');
            var children = [];

            if (childValue) {
                var arr = childValue.split(',');
                for (var c = 0; c < arr.length; c++) {
                    var childId = String(arr[c]).replace(/\s+/g, '');
                    if (childId) {
                        children.push(childId);
                    }
                }
            }

            if (parentId) {
                map[parentId] = children;
            }

            return true;
        });

        return map;
    }

    /*
     * Evaluates one bundle (parent item) on the order.
     *
     * Handles:
     * - One parent line with qty N and one component line per child with qty N
     * - One parent line with qty N and split component lines (1 + 1 ...)
     * - Multiple parent lines of the same item (qty 1 + qty 1)
     *
     * Logic:
     * - Total parent qty = sum of all parent lines for this parent item
     * - Component and filler lines are totalled per child item
     * - Every related component must be on the order with total qty >= parent qty
     * - Complete bundles committed = min over child items of floor(committed / perUnit)
     *   where perUnit = child total qty / parent total qty
     * - Ready if complete bundles (committed + fulfilled) cover the full parent qty,
     *   Partial Ready if at least one complete bundle is committed
     * - Export qty is spread across the actual lines for the committed bundle count
     */
    function evaluateParentGroup(parentItemId, grp, relatedComponentIds) {
        var result = {
            target: '',
            bundlesCommitted: 0,
            exportQtyByLineKey: {}
        };

        var i = 0;

        if (!grp || !grp.parentLines || !grp.componentLines) {
            return result;
        }

        // default export qty 0 for every line in the group
        for (i = 0; i < grp.parentLines.length; i++) {
            result.exportQtyByLineKey[String(grp.parentLines[i].lineUniqueKey)] = 0;
        }
        for (i = 0; i < grp.componentLines.length; i++) {
            result.exportQtyByLineKey[String(grp.componentLines[i].lineUniqueKey)] = 0;
        }

        if (grp.parentLines.length === 0 || grp.componentLines.length === 0) {
            return result;
        }

        var parentQty = 0;
        for (i = 0; i < grp.parentLines.length; i++) {
            parentQty += Number(grp.parentLines[i].qty || 0);
        }

        if (parentQty <= 0) {
            return result;
        }

        // total component / filler lines per child item
        var children = {};
        for (i = 0; i < grp.componentLines.length; i++) {
            var line = grp.componentLines[i];
            var childKey = String(line.itemId);

            if (!children[childKey]) {
                children[childKey] = {
                    itemId: childKey,
                    parentComp: line.parentComp,
                    qty: 0,
                    committed: 0,
                    fulfilled: 0,
                    lines: []
                };
            }

            children[childKey].qty += Number(line.qty || 0);
            children[childKey].committed += Number(line.qtyCommitted || 0);
            children[childKey].fulfilled += Number(line.qtyFulfilled || 0);
            children[childKey].lines.push(line);
        }

        // completeness check: every related component must be present for the full parent qty
        if (!relatedComponentIds || !relatedComponentIds.length) {
            log.debug('BUNDLE SKIPPED - NO RELATED COMPONENTS SETUP', {
                parentItemId: parentItemId
            });
            return result;
        }

        for (i = 0; i < relatedComponentIds.length; i++) {
            var requiredChild = children[String(relatedComponentIds[i])];

            if (!requiredChild || requiredChild.qty + EPSILON < parentQty) {
                log.debug('BUNDLE INCOMPLETE ON ORDER', {
                    parentItemId: parentItemId,
                    parentQty: parentQty,
                    missingOrShortChild: relatedComponentIds[i],
                    childQtyOnOrder: requiredChild ? requiredChild.qty : 0
                });
                return result;
            }
        }

        // complete bundles that can ship now / are covered overall
        var bundlesCommitted = parentQty;
        var bundlesAvailable = parentQty;

        for (var cKey in children) {
            if (!children.hasOwnProperty(cKey)) continue;

            var child = children[cKey];
            var perUnit = child.qty / parentQty;

            if (perUnit <= 0) {
                continue;
            }

            var childBundlesCommitted = Math.floor((child.committed / perUnit) + EPSILON);
            var childBundlesAvailable = Math.floor(((child.committed + child.fulfilled) / perUnit) + EPSILON);

            if (childBundlesCommitted < bundlesCommitted) {
                bundlesCommitted = childBundlesCommitted;
            }

            if (childBundlesAvailable < bundlesAvailable) {
                bundlesAvailable = childBundlesAvailable;
            }
        }

        result.bundlesCommitted = bundlesCommitted;

        if (bundlesCommitted > 0) {
            if (bundlesAvailable + EPSILON >= parentQty) {
                result.target = STATUS_READY;
            } else {
                result.target = STATUS_PARTIAL_READY;
            }
        }

        // export qty - parent lines: spread committed bundle count across parent lines
        var remainingParent = bundlesCommitted;
        for (i = 0; i < grp.parentLines.length; i++) {
            var pLine = grp.parentLines[i];
            var pOpen = Math.max(Number(pLine.qty || 0) - Number(pLine.qtyFulfilled || 0), 0);
            var pTake = Math.min(pOpen, remainingParent);

            result.exportQtyByLineKey[String(pLine.lineUniqueKey)] = pTake;
            remainingParent -= pTake;
        }

        // export qty - component / filler lines: spread needed qty per child across its lines
        for (var eKey in children) {
            if (!children.hasOwnProperty(eKey)) continue;

            var eChild = children[eKey];
            var needed = bundlesCommitted * (eChild.qty / parentQty);

            for (i = 0; i < eChild.lines.length; i++) {
                var cLine = eChild.lines[i];
                var cTake = Math.min(Number(cLine.qtyCommitted || 0), needed);

                if (cTake < 0) {
                    cTake = 0;
                }

                result.exportQtyByLineKey[String(cLine.lineUniqueKey)] = cTake;
                needed -= cTake;
            }
        }

        log.debug('BUNDLE EVALUATED', {
            parentItemId: parentItemId,
            parentQty: parentQty,
            bundlesCommitted: bundlesCommitted,
            bundlesAvailable: bundlesAvailable,
            target: result.target,
            exportQtyByLineKey: JSON.stringify(result.exportQtyByLineKey)
        });

        return result;
    }

    function markGroupLines(lines, target, targetByLineKey, countForHeaderByLineKey) {
        var i = 0;
        for (i = 0; i < lines.length; i++) {
            targetByLineKey[String(lines[i].lineUniqueKey)] = target;
            countForHeaderByLineKey[String(lines[i].lineUniqueKey)] = true;
        }
    }

    function preserveExistingPartialStatuses(lines, targetByLineKey, countForHeaderByLineKey) {
        var i = 0;
        for (i = 0; i < lines.length; i++) {
            var lineObj = lines[i];
            var luk = String(lineObj.lineUniqueKey || '');

            countForHeaderByLineKey[luk] = true;

            if (
                String(lineObj.lineStatus || '') === STATUS_PARTIAL_FULFILLED ||
                String(lineObj.lineStatus || '') === STATUS_PARTIAL_SENT
            ) {
                targetByLineKey[luk] = String(lineObj.lineStatus || '');
            }
        }
    }

    function isValidForStatus(locationId, itemId) {
        if (String(locationId || '') !== SEKO_LOCATION_ID) {
            return false;
        }

        if (isIgnoredItem(itemId)) {
            return false;
        }

        return true;
    }

    function getRegularTarget(lineObj) {
        var qty = Number(lineObj.qty || 0);
        var committed = Number(lineObj.qtyCommitted || 0);
        var fulfilled = Number(lineObj.qtyFulfilled || 0);
        var currentStatus = String(lineObj.lineStatus || '');

        if (committed > 0) {
            if ((committed + fulfilled) >= qty) {
                return STATUS_READY;
            }
            return STATUS_PARTIAL_READY;
        }

        if (
            currentStatus === STATUS_PARTIAL_FULFILLED ||
            currentStatus === STATUS_PARTIAL_SENT
        ) {
            return currentStatus;
        }

        return '';
    }

    function sameNumber(num1, num2) {
        return Math.abs(Number(num1 || 0) - Number(num2 || 0)) < EPSILON;
    }

    function isIgnoredItem(itemId) {
        return IGNORE_ITEM_IDS[String(itemId || '')] === true;
    }

    function summarize(summary) {
        log.audit('SUMMARY', {
            usage: summary.usage,
            concurrency: summary.concurrency,
            yields: summary.yields
        });

        summary.mapSummary.errors.iterator().each(function (key, error) {
            log.error('MAP SUMMARY ERROR', {
                key: key,
                error: error
            });
            return true;
        });

        summary.reduceSummary.errors.iterator().each(function (key, error) {
            log.error('REDUCE SUMMARY ERROR', {
                key: key,
                error: error
            });
            return true;
        });
    }

    return {
        getInputData: getInputData,
        map: map,
        reduce: reduce,
        summarize: summarize
    };
});