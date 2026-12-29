import {expect, it} from 'vitest';
import {count, decimal, instant, positiveInt64, record} from './wire-values';

it('allows a zero count but requires a positive ID or amount', (): void => {
  expect(count('0')).toBe(true);
  expect(positiveInt64('0')).toBe(false);
  expect(positiveInt64('1')).toBe(true);
});

it('accepts canonical integer strings up to the signed 64-bit limit', (): void => {
  const maximum = '9223372036854775807';
  expect(count(maximum)).toBe(true);
  expect(positiveInt64(maximum)).toBe(true);
  for (const value of ['9223372036854775808', '01', '-1', '1.0', '1e2', '', 1]) {
    expect(count(value)).toBe(false);
    expect(positiveInt64(value)).toBe(false);
  }
});

it('reads signed decimal strings without accepting locale separators or exponents', (): void => {
  expect(decimal('-0.000000000000000001')).toBe(true);
  expect(decimal('0')).toBe(true);
  expect(decimal('0,5')).toBe(false);
  expect(decimal('1e-2')).toBe(false);
});

it('requires a UTC timestamp with seconds and an optional fractional part', (): void => {
  expect(instant('2026-12-27T13:15:01Z')).toBe(true);
  expect(instant('2026-12-27T13:15:01.123456Z')).toBe(true);
  expect(instant('2026-12-27T13:15:01+00:00')).toBe(false);
  expect(instant('2026-13-27T13:15:01Z')).toBe(false);
});

it('accepts an empty JSON object and excludes arrays and null', (): void => {
  expect(record({})).toBe(true);
  expect(record([])).toBe(false);
  expect(record(null)).toBe(false);
});
