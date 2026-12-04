import { civilExpiry, traceDecision } from './stock-trace.dto';

const scope = { productId: 'a'.repeat(24), locationId: 'b'.repeat(24), quantity: 1 };
const declaration = { lot: '001A', expiry: '2028-02-29' };

describe('synthetic trace civil expiry', () => {
  it.each(['2026-02-29', '2028-02-30', '2028-2-29', '2028-02', '0000-01-01', '2028-02-29Z'])(
    'does not coerce %s to a date',
    (value) => expect(() => civilExpiry(value)).toThrow('Invalid civil expiry'),
  );

  it('includes the UTC expiry day and expires at the UTC day boundary', () => {
    const dto = { ...scope, label: declaration, document: declaration };
    expect(traceDecision(dto, new Date('2028-02-29T23:59:59.999Z')).reasons).toEqual([]);
    expect(traceDecision(dto, new Date('2028-03-01T00:00:00.000Z')).reasons).toEqual(['expired']);
  });

  it('does not normalize lot identity or suppress multiple reasons', () => {
    const result = traceDecision(
      { ...scope, label: declaration, document: { lot: '001a' } },
      new Date('2028-03-01T00:00:00Z'),
    );
    expect(result.label.lot).toBe('001A');
    expect(result.document).toEqual({ lot: '001a', expiry: null });
    expect(result.reasons).toEqual(['missing', 'divergent', 'expired']);
  });
});
