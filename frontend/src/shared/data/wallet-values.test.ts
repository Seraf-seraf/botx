import {expect, it} from 'vitest';
import {minorUnits, sameWallet, trimWalletText, walletFee} from './wallet-values';

it('parses BC in whole hundredths using either decimal separator', (): void => {
  expect(minorUnits('12,3')).toBe('1230');
  expect(minorUnits('12.30')).toBe('1230');
  expect(minorUnits('0,01')).toBe('1');
  expect(minorUnits('00,50')).toBe('50');
  expect(minorUnits('01')).toBe('100');
  expect(minorUnits('92233720368547758.07')).toBe('9223372036854775807');
  for (const value of ['0', '00,00', '-1', '0.001', '00,501', '1e2', '92233720368547758.08']) {
    expect(minorUnits(value)).toBeUndefined();
  }
});

it('rounds half of a hundredth of BC upwards using the exact percentage', (): void => {
  expect(walletFee('99', '0.5')).toBe('0');
  expect(walletFee('100', '0.5')).toBe('1');
  expect(walletFee('101', '0.5')).toBe('1');
  expect(walletFee('100', '0.499999999999999999')).toBe('0');
});

it('trims U+0085 at the edges but keeps U+FEFF and internal spaces like the server', (): void => {
  expect(trimWalletText(' \u0085Урок\u0085школы\u0085 ')).toBe('Урок\u0085школы');
  expect(trimWalletText('\ufeffУрок\ufeff')).toBe('\ufeffУрок\ufeff');
  expect(trimWalletText('\u0085\t ')).toBe('');
});

it('identifies a wallet by both kind and ID', (): void => {
  const bot = {kind: 'bot', id: '7'} as const;
  expect(sameWallet(bot, {kind: 'bot', id: '7'})).toBe(true);
  expect(sameWallet(bot, {kind: 'user', id: '7'})).toBe(false);
  expect(sameWallet(bot, {kind: 'bot', id: '8'})).toBe(false);
});
