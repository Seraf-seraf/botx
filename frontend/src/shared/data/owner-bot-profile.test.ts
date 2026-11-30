import {expect, it} from 'vitest';
import {DemoDataSource} from './demo-source';
import {createDemoFixtures} from './demo-fixtures';
import type {AccountStorage} from './storage';

function setup(scenario: string): () => DemoDataSource {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  return () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario});
}

it('submits metadata once, preserves published data and reloads the pending edit', async () => {
  const create = setup('owner-bot-active');
  const data = create();
  const bot = data.getSnapshot().owner.bots.find((item) => item.botId === 'telegram-1001')!;
  expect(bot.publishedMetadata?.description).toContain('Квесты');
  const input = {...bot.publishedMetadata!, description: 'Новое описание'};
  const first = await data.submitBotMetadata(bot.botId, input, 0, 'metadata-1');
  expect(first).toMatchObject({ok: true, metadata: {status: 'pending', input}});
  expect(await data.submitBotMetadata(bot.botId, input, 0, 'metadata-1')).toEqual(first);
  expect(await data.submitBotMetadata(bot.botId, {...input, name: 'Другой'}, 0, 'metadata-1')).toMatchObject({ok: false});
  const saved = create().getSnapshot().owner.bots.find((item) => item.botId === bot.botId)!;
  expect(saved.publishedMetadata).toEqual(bot.publishedMetadata);
  expect(saved.metadataReview).toMatchObject({status: 'pending', input});
  expect(await data.submitBotMetadata(bot.botId, input, 0, 'stale')).toMatchObject({ok: false});
});

it('keeps listing history available while trading is paused and retains the archive', async () => {
  const paused = setup('owner-bot-paused')();
  const bot = paused.getSnapshot().owner.bots.find((item) => item.botId === 'telegram-1001')!;
  expect(bot.listingHistory?.[0]).toMatchObject({quantity: 10000});
  expect(bot.listingParameters).toMatchObject({initialPriceMinor: 10000, issuedQuantity: 10000});
  expect(paused.getSnapshot().quotes.find((item) => item.symbol === 'QST')?.tradingStatus).toBe('paused');
  expect(await paused.buy({id: 'paused-order', symbol: 'QST', quantity: 1, unitPrice: 24800, feeBps: 500})).toEqual({ok: false, reason: 'invalid'});
  const archived = setup('owner-bot-archived')();
  expect(archived.getSnapshot().owner.bots.find((item) => item.name === 'ArchiveBot')).toMatchObject({username: '@archive_bot', ticker: 'ARCH'});
});

it('rejects invalid or unauthorized requests and retains state when storage fails', async () => {
  const data = setup('owner-bot-active')();
  const bot = data.getSnapshot().owner.bots.find((item) => item.botId === 'telegram-1001')!;
  const input = bot.publishedMetadata!;
  expect(await data.submitBotMetadata('missing', input, 0, 'missing')).toEqual({ok: false, reason: 'invalid'});
  expect(await data.submitBotMetadata(bot.botId, {...input, description: ''}, 0, 'empty')).toEqual({ok: false, reason: 'invalid'});
  expect(await data.submitBotMetadata(bot.botId, input, 1, 'stale')).toEqual({ok: false, reason: 'invalid'});
  const storage: AccountStorage = {getItem: () => null, setItem: () => { throw new Error('unavailable'); }};
  const failing = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'owner-bot-active'});
  const before = failing.getSnapshot().owner;
  expect(await failing.submitBotMetadata(bot.botId, input, 0, 'failed')).toEqual({ok: false, reason: 'storage'});
  expect(failing.getSnapshot().owner).toEqual(before);
  expect((await data.submitBotMetadata(bot.botId, input, 0, 'retry')).ok).toBe(true);
});

it('derives a profile from a listed legacy application without inventing missing metadata', async () => {
  const create = setup('payment-open');
  const data = create();
  expect(await data.approveListing('study-bot', {price: 12_300, quantity: 456}, 'list-study')).toMatchObject({ok: true});
  const bot = create().getSnapshot().owner.bots.find((item) => item.botId === 'telegram-1002')!;
  expect(bot.publishedMetadata).toMatchObject({name: 'StudyBot', username: '@study_helper_bot', description: ''});
  expect(bot.listingParameters).toEqual({initialPriceMinor: 12_300, issuedQuantity: 456});
  expect(bot.listingHistory).toMatchObject([{quantity: 456, event: 'Первичное размещение'}]);
});
