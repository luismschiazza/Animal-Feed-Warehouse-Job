import { currentCivilExpiry, isOperationalZone, localCivilDay } from './civil-validity';
import { civilExpiry, traceDecision } from './stock-trace.dto';

const scope = { productId: 'a'.repeat(24), locationId: 'b'.repeat(24), quantity: 1 };
const declaration = { lot: '001A', expiry: '2028-02-29' };

describe('synthetic trace civil expiry', () => {
  it.each([
    '2026-02-29',
    '2028-02-30',
    '2028-2-29',
    '2028-02',
    '0000-01-01',
    '2028-02-29Z',
    '2100-02-29',
    '2028-02-29\n',
  ])('does not coerce %s to a date', (value) =>
    expect(() => civilExpiry(value)).toThrow('Invalid civil expiry'),
  );

  it('includes the label day in São Paulo and expires at the local boundary rather than UTC', () => {
    const dto = { ...scope, label: declaration, document: declaration };
    const before = new Date('2028-03-01T02:59:59.999Z');
    const after = new Date('2028-03-01T03:00:00.000Z');
    expect(traceDecision(dto, localCivilDay(before, 'America/Sao_Paulo')).reasons).toEqual([]);
    expect(traceDecision(dto, localCivilDay(after, 'America/Sao_Paulo')).reasons).toEqual([
      'expired',
    ]);
    expect(traceDecision(dto, localCivilDay(before, 'UTC')).reasons).toEqual(['expired']);
  });

  it('uses the zone calendar across the 23-hour day at a DST transition', () => {
    const zone = 'America/New_York';
    const before = new Date('2028-03-13T03:59:59.999Z');
    const after = new Date('2028-03-13T04:00:00.000Z');
    expect(localCivilDay(before, zone)).toBe('2028-03-12');
    expect(localCivilDay(after, zone)).toBe('2028-03-13');
  });

  it('fails closed on missing or unsupported zone, unreadable instant or invalid date', () => {
    const dto = { ...scope, label: declaration, document: declaration };
    for (const zone of [undefined, null, '', '+03:00', 'UTC ', 'Mars/Olympus']) {
      expect(isOperationalZone(zone)).toBe(false);
      expect(localCivilDay(new Date(), zone)).toBeNull();
    }
    expect(localCivilDay(new Date(NaN), 'UTC')).toBeNull();
    expect(traceDecision(dto, null).reasons).toEqual(['expiry_unavailable']);
    expect(currentCivilExpiry('2028-02-30', '2028-02-29')).toBe('undetermined');
    expect(currentCivilExpiry(declaration.expiry, null)).toBe('undetermined');
  });

  it('does not normalize lot identity or suppress multiple reasons', () => {
    const result = traceDecision(
      { ...scope, label: declaration, document: { lot: '001a' } },
      '2028-03-01',
    );
    expect(result.label.lot).toBe('001A');
    expect(result.document).toEqual({ lot: '001a', expiry: null });
    expect(result.reasons).toEqual(['missing', 'divergent', 'expired']);
  });
});
