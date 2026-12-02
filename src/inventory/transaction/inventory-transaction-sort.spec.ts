import { assertTransactionSort, transactionOrderBy } from './inventory-transaction-sort';

describe('inventory transaction sort (omf-all-around#379)', () => {
  it('keeps newest first when sort is missing or has no direction', () => {
    expect(transactionOrderBy(assertTransactionSort(undefined))).toEqual([
      { business_date: 'desc' },
      { inventory_transaction_id: 'desc' },
    ]);
    expect(assertTransactionSort('occurredAt')).toEqual({ field: 'occurredAt', direction: 'desc' });
  });

  it('orders by occurred time ascending with the id as tie-breaker', () => {
    expect(transactionOrderBy(assertTransactionSort('occurredAt,asc'))).toEqual([
      { occurred_at: 'asc' },
      { inventory_transaction_id: 'asc' },
    ]);
  });

  it('rejects other columns with 400', () => {
    expect(() => assertTransactionSort('transactionNo')).toThrow();
  });
});
