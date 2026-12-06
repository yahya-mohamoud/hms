import test from 'node:test';
import assert from 'node:assert/strict';
import { dateIntervalsOverlap, formatDateOnly, hotelDateToday, nightsBetween, parseDateOnly, unionNightCount } from './date-only.js';

test('date-only behavior', async (suite) => {
  await suite.test('parsing preserves dates and rejects ambiguous/invalid input', () => {
    assert.equal(formatDateOnly(parseDateOnly('2026-12-04')), '2026-12-04');
    assert.throws(() => parseDateOnly('05/12/2026'));
    assert.throws(() => parseDateOnly('2026-02-30'));
  });

  await suite.test('December 4 to December 5 is one night; equal/earlier dates are invalid extensions', () => {
    assert.equal(nightsBetween('2026-12-04', '2026-12-05'), 1);
    assert.equal(nightsBetween('2026-12-04', '2026-12-04'), 0);
    assert.equal(nightsBetween('2026-12-04', '2026-12-03'), -1);
  });

  await suite.test('checkout-day room turnover uses half-open intervals', () => {
    assert.equal(dateIntervalsOverlap('2026-12-04', '2026-12-05', '2026-12-05', '2026-12-06'), false);
    assert.equal(dateIntervalsOverlap('2026-12-04', '2026-12-06', '2026-12-05', '2026-12-07'), true);
  });

  await suite.test('guest night totals count overlapping room periods once', () => {
    assert.equal(unionNightCount([
      { start: '2026-12-04', end: '2026-12-07' },
      { start: '2026-12-04', end: '2026-12-05' },
      { start: '2026-12-07', end: '2026-12-08' },
    ]), 4);
  });

  await suite.test('the business date changes at midnight in Addis Ababa', () => {
    assert.equal(hotelDateToday(new Date('2026-12-05T20:59:00.000Z')), '2026-12-05');
    assert.equal(hotelDateToday(new Date('2026-12-05T21:00:00.000Z')), '2026-12-06');
  });
});
