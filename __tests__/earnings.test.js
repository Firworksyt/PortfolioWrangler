import {
    coerceDate,
    pickNextEarningsDate,
    formatEarningsLabel,
    buildEarningsPayload,
} from '../lib/earnings.js';

describe('earnings helpers', () => {
    const now = new Date(2026, 8, 10); // local Sep 10, 2026

    test('coerceDate handles Date, ms, seconds, ISO', () => {
        expect(coerceDate(new Date('2026-09-12T12:00:00Z')).toISOString()).toContain('2026-09-12');
        expect(coerceDate(Date.parse('2026-09-12T00:00:00Z')).getTime()).toBe(Date.parse('2026-09-12T00:00:00Z'));
        expect(coerceDate(1726185600).getFullYear()).toBeGreaterThan(2010);
        expect(coerceDate('not-a-date')).toBeNull();
        expect(coerceDate(null)).toBeNull();
    });

    test('pickNextEarningsDate skips past and picks earliest upcoming', () => {
        const next = pickNextEarningsDate(
            ['2026-09-01T00:00:00', '2026-09-12T00:00:00', '2026-09-15T00:00:00'],
            now,
        );
        expect(next.getFullYear()).toBe(2026);
        expect(next.getMonth()).toBe(8);
        expect(next.getDate()).toBe(12);
    });

    test('pickNextEarningsDate returns null when all past or empty', () => {
        expect(pickNextEarningsDate(['2026-09-01'], now)).toBeNull();
        expect(pickNextEarningsDate([], now)).toBeNull();
        expect(pickNextEarningsDate(null, now)).toBeNull();
    });

    test('formatEarningsLabel today/tomorrow/M/D', () => {
        expect(formatEarningsLabel(new Date(2026, 8, 10), now)).toBe('Earn today');
        expect(formatEarningsLabel(new Date(2026, 8, 11), now)).toBe('Earn tomorrow');
        expect(formatEarningsLabel(new Date(2026, 8, 12), now)).toBe('Earn 9/12');
    });

    test('buildEarningsPayload hides when unknown', () => {
        expect(buildEarningsPayload('AAPL', null, now)).toEqual({
            symbol: 'AAPL',
            date: null,
            label: null,
            isEstimate: false,
        });
    });

    test('buildEarningsPayload formats estimate', () => {
        const payload = buildEarningsPayload(
            'AAPL',
            {
                earnings: {
                    earningsDate: [new Date(2026, 8, 12)],
                    isEarningsDateEstimate: true,
                },
            },
            now,
        );
        expect(payload.label).toBe('Earn ~9/12');
        expect(payload.isEstimate).toBe(true);
        expect(payload.date).toBeTruthy();
    });

    test('buildEarningsPayload falls back to earningsCallDate when earningsDate is stale', () => {
        const payload = buildEarningsPayload(
            'ZS',
            {
                earnings: {
                    earningsDate: [new Date(2026, 8, 1, 8, 30)],
                    earningsCallDate: [new Date(2026, 8, 14, 15, 30)],
                    isEarningsDateEstimate: false,
                },
            },
            now,
        );
        expect(payload.label).toBe('Earn 9/14');
        expect(payload.isEstimate).toBe(false);
        expect(payload.date).toBe(new Date(2026, 8, 14).toISOString().slice(0, 10));
    });

    test('buildEarningsPayload shows an earlier earningsCallDate over a later upcoming earningsDate', () => {
        const payload = buildEarningsPayload(
            'ZS',
            {
                earnings: {
                    earningsDate: [new Date(2026, 8, 12)],
                    earningsCallDate: [new Date(2026, 8, 11)],
                },
            },
            now,
        );
        expect(payload.label).toBe('Earn tomorrow');
    });

    test('buildEarningsPayload hides when both earningsDate and earningsCallDate are past', () => {
        const payload = buildEarningsPayload(
            'ZS',
            {
                earnings: {
                    earningsDate: [new Date(2026, 8, 1)],
                    earningsCallDate: [new Date(2026, 8, 2)],
                },
            },
            now,
        );
        expect(payload.date).toBeNull();
        expect(payload.label).toBeNull();
    });

    test('buildEarningsPayload uses earningsCallDate when earningsDate is missing', () => {
        const payload = buildEarningsPayload(
            'ZS',
            { earnings: { earningsCallDate: [new Date(2026, 8, 11, 15, 30)] } },
            now,
        );
        expect(payload.label).toBe('Earn tomorrow');
    });
});

describe('earningsCallDate fallback (ZS live shape)', () => {
    // Yahoo response for ZS on 2026-11-30: earningsDate still on the past
    // report, the upcoming date only in earningsCallDate.
    const zs = {
        earnings: {
            earningsDate: ['2026-11-23T13:30:00.000Z'],
            earningsCallDate: ['2026-12-02T21:30:00.000Z'],
            isEarningsDateEstimate: false,
        },
    };
    const now = new Date(2026, 10, 30, 13, 0); // local Nov 30, 2026 1:00 PM

    test('ZS shows the upcoming call date', () => {
        const p = buildEarningsPayload('ZS', zs, now);
        expect(p.date).toBe(new Date(2026, 11, 2).toISOString().slice(0, 10));
        expect(p.label).toBe('Earn 12/2');
        expect(p.isEstimate).toBe(false);
    });

    test('call-date fallback is not marked as an estimate', () => {
        const p = buildEarningsPayload('ZS', { earnings: { ...zs.earnings, isEarningsDateEstimate: true } }, now);
        expect(p.isEstimate).toBe(false);
        expect(p.label).toBe('Earn 12/2');
    });

    test('an upcoming estimated earningsDate keeps the ~ marker', () => {
        const p = buildEarningsPayload('X', {
            earnings: {
                earningsDate: ['2026-12-03T13:30:00.000Z'],
                earningsCallDate: ['2026-12-10T21:30:00.000Z'],
                isEarningsDateEstimate: true,
            },
        }, now);
        expect(p.label).toBe('Earn ~12/3');
        expect(p.isEstimate).toBe(true);
    });

    test('hidden when both dates are missing or invalid', () => {
        const hidden = { symbol: 'X', date: null, label: null, isEstimate: false };
        expect(buildEarningsPayload('X', { earnings: {} }, now)).toEqual(hidden);
        expect(buildEarningsPayload('X', { earnings: { earningsDate: ['bad'], earningsCallDate: ['bad'] } }, now)).toEqual(hidden);
        expect(buildEarningsPayload('X', null, now)).toEqual(hidden);
    });

    test('an earlier call date wins over a later estimated earningsDate, without ~', () => {
        const p = buildEarningsPayload('X', {
            earnings: {
                earningsDate: ['2026-12-10T13:30:00.000Z'],
                earningsCallDate: ['2026-12-03T21:30:00.000Z'],
                isEarningsDateEstimate: true,
            },
        }, now);
        expect(p.label).toBe('Earn 12/3');
        expect(p.isEstimate).toBe(false);
    });

    test('same-day earningsDate and call date use earningsDate (keeps ~ if estimated)', () => {
        const p = buildEarningsPayload('X', {
            earnings: {
                earningsDate: ['2026-12-03T13:30:00.000Z'],
                earningsCallDate: ['2026-12-03T21:30:00.000Z'],
                isEarningsDateEstimate: true,
            },
        }, now);
        expect(p.label).toBe('Earn ~12/3');
        expect(p.isEstimate).toBe(true);
    });
});
