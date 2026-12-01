import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeInventoryTransition,
  deriveStockStatus,
  InventoryDomainError,
  parseInventoryMutationInput,
  parseMovementsListQuery,
  parseReceiptsListQuery,
  parseStoreInventoryQuery,
  parseSupplierReceiptInput
} from '../../services/api-gateway/src/services/inventory';

function runUnitTests(): void {
  const passed: string[] = [];

  // 1. Stock status derivation & balance invariant math
  {
    assert.equal(deriveStockStatus(0, 0), 'OUT_OF_STOCK');
    assert.equal(deriveStockStatus(10, 0), 'IN_STOCK');
    assert.equal(deriveStockStatus(10, 4), 'IN_STOCK');
    assert.equal(deriveStockStatus(4, 4), 'RESERVED_ONLY');

    const alloc = computeInventoryTransition({
      currentAllocated: 5,
      currentReserved: 2,
      movementType: 'ONLINE_ALLOCATION',
      quantityDelta: 7
    });
    assert.deepEqual(alloc, {
      resultingAllocated: 12,
      resultingAvailable: 10,
      resultingStatus: 'IN_STOCK'
    });

    const walkInToExactReserved = computeInventoryTransition({
      currentAllocated: 5,
      currentReserved: 2,
      movementType: 'WALK_IN_CONSUMPTION',
      quantityDelta: -3
    });
    assert.deepEqual(walkInToExactReserved, {
      resultingAllocated: 2,
      resultingAvailable: 0,
      resultingStatus: 'RESERVED_ONLY'
    });

    assert.throws(
      () =>
        computeInventoryTransition({
          currentAllocated: 5,
          currentReserved: 0,
          movementType: 'ALLOCATION_REDUCTION',
          quantityDelta: -6
        }),
      (err: unknown) =>
        err instanceof InventoryDomainError &&
        err.code === 'NEGATIVE_ALLOCATED_QUANTITY' &&
        err.status === 409
    );

    assert.throws(
      () =>
        computeInventoryTransition({
          currentAllocated: 5,
          currentReserved: 3,
          movementType: 'WALK_IN_CONSUMPTION',
          quantityDelta: -3
        }),
      (err: unknown) =>
        err instanceof InventoryDomainError &&
        err.code === 'EXCEEDS_RESERVED_STOCK' &&
        err.status === 409 &&
        err.message.includes('committed online orders')
    );

    passed.push('status-derivation-and-reserved-invariants');
  }

  // 2. Mutation payload validation (allocations, reductions, walk-in, damage, corrections)
  {
    const alloc = parseInventoryMutationInput({
      forcedMovementType: 'ONLINE_ALLOCATION',
      body: {
        quantity: 12,
        supplierReceiptItemId: '11111111-1111-4111-8111-111111111111',
        notes: 'Morning shelf allocation'
      },
      headerIdempotencyKey: 'alloc-key-1'
    });
    assert.equal(alloc.quantityDelta, 12);
    assert.equal(alloc.movementType, 'ONLINE_ALLOCATION');
    assert.equal(alloc.idempotencyKey, 'alloc-key-1');

    const walkIn = parseInventoryMutationInput({
      forcedMovementType: 'WALK_IN_CONSUMPTION',
      body: { quantity: 4, notes: 'Walk-in counter sale' }
    });
    assert.equal(walkIn.quantityDelta, -4);

    assert.throws(
      () =>
        parseInventoryMutationInput({
          forcedMovementType: 'ONLINE_ALLOCATION',
          body: { quantity: 2.5 }
        }),
      (err: unknown) => err instanceof InventoryDomainError && err.code === 'INVALID_QUANTITY'
    );

    assert.throws(
      () =>
        parseInventoryMutationInput({
          forcedMovementType: 'DAMAGE_EXPIRY',
          body: {
            quantity: 2,
            supplierReceiptItemId: '11111111-1111-4111-8111-111111111111'
          }
        }),
      (err: unknown) => err instanceof InventoryDomainError && err.code === 'RECEIPT_LINK_NOT_ALLOWED'
    );

    assert.throws(
      () =>
        parseInventoryMutationInput({
          forcedMovementType: 'CORRECTION',
          body: { quantityDelta: -2, reason: '  ' }
        }),
      (err: unknown) => err instanceof InventoryDomainError && err.code === 'CORRECTION_REASON_REQUIRED'
    );

    const corr = parseInventoryMutationInput({
      forcedMovementType: 'CORRECTION',
      body: { quantityDelta: 3, reason: 'Recounted shelf units' }
    });
    assert.equal(corr.quantityDelta, 3);
    assert.equal(corr.reason, 'Recounted shelf units');

    passed.push('mutation-input-parsing-and-correction-reasons');
  }

  // 3. Supplier receipt input validation
  {
    const receipt = parseSupplierReceiptInput({
      supplierName: 'Sahyadri Dairy Distributors',
      receiptReference: 'INV-2026-1127-A',
      receiptDate: '2026-11-27',
      items: [
        { listingId: '22222222-2222-4222-8222-222222222201', receivedQuantity: 24 },
        { listingId: '22222222-2222-4222-8222-222222222202', receivedQuantity: 10, unitCostNote: 'Rs 30/unit' }
      ]
    });
    assert.equal(receipt.items.length, 2);
    assert.equal(receipt.receiptDate, '2026-11-27');

    assert.throws(
      () =>
        parseSupplierReceiptInput({
          supplierName: 'X',
          receiptReference: 'R1',
          receiptDate: '2026-02-30',
          items: [{ listingId: '22222222-2222-4222-8222-222222222201', receivedQuantity: 5 }]
        }),
      (err: unknown) => err instanceof InventoryDomainError && err.code === 'INVALID_SUPPLIER_RECEIPT'
    );

    assert.throws(
      () =>
        parseSupplierReceiptInput({
          supplierName: 'X',
          receiptReference: 'R1',
          receiptDate: '2026-11-27',
          items: [
            { listingId: '22222222-2222-4222-8222-222222222201', receivedQuantity: 5 },
            { listingId: '22222222-2222-4222-8222-222222222201', receivedQuantity: 3 }
          ]
        }),
      (err: unknown) => err instanceof InventoryDomainError && err.code === 'DUPLICATE_RECEIPT_LISTING'
    );

    passed.push('supplier-receipt-validation');
  }

  // 4. List query validators & public catalogue stock-privacy check
  {
    const qInv = parseStoreInventoryQuery({ status: 'in_stock', q: 'milk%_', limit: '20', offset: '10' });
    assert.equal(qInv.stockStatus, 'IN_STOCK');
    assert.equal(qInv.q, 'milk\\%\\_');
    assert.equal(qInv.limit, 20);
    assert.equal(qInv.offset, 10);

    const qMov = parseMovementsListQuery({
      listingId: '22222222-2222-4222-8222-222222222201',
      movementType: 'walk_in_consumption',
      limit: '15',
      offset: '0'
    });
    assert.equal(qMov.movementType, 'WALK_IN_CONSUMPTION');

    const qRec = parseReceiptsListQuery({ limit: '10', offset: '5' });
    assert.equal(qRec.limit, 10);

    // Ensure public Buyer catalogue endpoints never expose exact stock quantities or ledger data
    const catalogueSrc = fs.readFileSync(
      path.resolve(__dirname, '../../services/api-gateway/src/routes/catalogue.ts'),
      'utf8'
    );
    const publicPart = catalogueSrc.slice(0, catalogueSrc.indexOf("const seller = Router({ mergeParams: true });"));
    assert.equal(publicPart.includes('allocated_quantity'), false, 'Public catalogue must not expose allocated_quantity');
    assert.equal(publicPart.includes('reserved_quantity'), false, 'Public catalogue must not expose reserved_quantity');
    assert.equal(publicPart.includes('inventory_stock_movements'), false, 'Public catalogue must not touch inventory_stock_movements');
    assert.equal(/AS\s+available_quantity\b/i.test(publicPart), false, 'Public catalogue must never project available_quantity');

    passed.push('query-validators-and-public-stock-privacy');
  }

  console.log(`PASS p2-2a-inventory (${passed.length}/4 unit groups)`);
  for (const label of passed) {
    console.log(` - ${label}`);
  }
}

runUnitTests();
