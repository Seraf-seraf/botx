import {initialAdmin} from './demo-admin';
import type {AppSnapshot, PricePoint, Quote} from './contracts';
import type {ListingDraftInput} from './owner-contracts';

export const FILLED_LISTING_DRAFT: ListingDraftInput = {username: '@study_helper_bot', name: 'StudyBot', description: 'Помогает готовиться к экзаменам: короткие уроки, карточки для повторения и ежедневные задания.', category: 'Образование', links: 't.me/study_helper_bot', contact: '@alexey_m', verificationComment: 'Я создал StudyBot и готов подтвердить управление.'};

export const API_KEY_MASK = 'botx_••••••••••••';

const DAY_MS = 24 * 60 * 60 * 1000;
const MARKET_DEPTH_DAYS = 30;
const SEED_POINTS_PER_DAY = 12;

const catalog = [
  {symbol: 'QST', name: 'QuestBot', icon: 'robot', price: 24_800, priorPrice: 22_064, isNew: false, tradingStatus: 'active'},
  {symbol: 'DICE', name: 'DiceLab', icon: 'dice-5', price: 17_600, priorPrice: 18_182, isNew: false, tradingStatus: 'active'},
  {symbol: 'MUSE', name: 'Muse AI', icon: 'brain', price: 9_400, priorPrice: 8_885, isNew: true, tradingStatus: 'active'},
  {symbol: 'NEKO', name: 'NekoBot', icon: 'cat', price: 31_200, priorPrice: 30_439, isNew: true, tradingStatus: 'active'},
] as const satisfies readonly Omit<Quote, 'history'>[];

const rise = [0, 0.07, 0.14, 0.09, 0.3, 0.36, 0.31, 0.49, 0.57, 0.5, 0.66, 0.73, 0.8, 0.74, 0.9, 0.93, 1];

function history(quote: Omit<Quote, 'history'>, now: number): PricePoint[] {
  const count = MARKET_DEPTH_DAYS * SEED_POINTS_PER_DAY;
  const tick = DAY_MS / SEED_POINTS_PER_DAY;
  const change = quote.price - quote.priorPrice;

  return Array.from({length: count + 1}, (_, index) => {
    const age = count - index;
    const cycle = age / (7 * SEED_POINTS_PER_DAY);
    const position = 1 - (cycle % 1);
    const point = position * (rise.length - 1);
    const lower = Math.floor(point);
    const first = rise[lower] ?? 0;
    const next = rise[lower + 1] ?? first;
    const wave = first + (next - first) * (point - lower);
    return {
      at: now - age * tick,
      price: Math.max(1, Math.round(quote.price + (wave - 1 - Math.floor(cycle)) * change)),
    };
  });
}

function atTime(now: number, daysAgo: number, hours: number, minutes: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

export function createDemoFixtures(now: number): AppSnapshot {
  return {
    admin: initialAdmin(),
    reward: {budgets: {}, canIssue: true, history: [
      {id: 'reward-maria', botId: 'telegram-1001', recipientId: 'maria', recipientLabel: 'Мария', amountMinor: 25000, reason: 'Завершён маршрут', createdAt: Date.UTC(2026, 10, 29, 6)},
      {id: 'reward-ivan', botId: 'telegram-1001', recipientId: 'ivan', recipientLabel: 'Иван', amountMinor: 20000, reason: 'Серия заданий', createdAt: Date.UTC(2026, 10, 29, 5, 20)},
    ]},
    owner: {status: 'ready', ownerId: 'owner-1', bots: [
      {botId: 'telegram-1001', ownerId: 'owner-1', applicationId: 'quest-bot', name: 'QuestBot', username: '@quest_bot', symbol: 'QST', balanceMinor: 1_250_000, publicationCount: 3, ticker: 'QST', metadataRevision: 0, publishedMetadata: {username: '@quest_bot', name: 'QuestBot', description: 'Квесты и приключения в Telegram. Проходите задания в одиночку или вместе с друзьями.', category: 'Игры', links: 't.me/quest_bot'}, listingParameters: {initialPriceMinor: 10_000, issuedQuantity: 10_000}, listingHistory: [{at: Date.UTC(2026, 10, 25, 4), event: 'Первичное размещение', quantity: 10_000, administrator: 'Мария Иванова'}]},
      {botId: 'telegram-1002', ownerId: 'owner-1', applicationId: 'study-bot', name: 'StudyBot', username: '@study_helper_bot', symbol: 'STUDY', updatedAt: atTime(now, 0, 12, 10)},
    ], applications: []},
    news: {
      status: 'ready', ownerPublications: [], subscribedBotIds: ['QST', 'MUSE'],
      bots: [{id: 'QST', name: 'QuestBot', username: '@quest_bot'}, {id: 'MUSE', name: 'Muse AI', username: '@muse_ai'},
        {id: 'NEKO', name: 'NekoBot', username: '@neko_bot'}, {id: 'DICE', name: 'DiceLab', username: '@dice_bot'}],
      revisions: [
        {publicationId: 'quest-team', revisionId: 'quest-team-2', version: 2, authorName: 'Алексей Морозов', createdAt: Date.UTC(2026, 10, 29, 5, 10), changeSummary: 'Уточнили максимальный размер команды: пять участников. Добавили описание исправления уведомлений.', paragraphs: ['Теперь приключения можно проходить вместе. Собери команду до пяти человек и выбери общий маршрут.', 'Исправили задержку уведомлений и возврат к последнему заданию после перезапуска.'], heading: 'Что нового', bullets: ['Совместные задания и общий прогресс.', 'Награды за личный вклад в команду.', 'Быстрый поиск квестов по сложности.']},
        {publicationId: 'quest-team', revisionId: 'quest-team-1', version: 1, authorName: 'Алексей Морозов', createdAt: Date.UTC(2026, 10, 29, 4, 30), changeSummary: 'Публикация создана: командные задания, общий прогресс и награды за вклад.', paragraphs: ['Теперь приключения можно проходить вместе.']},
        {publicationId: 'muse-telegram', revisionId: 'muse-telegram-1', version: 1, authorName: 'Анна Белова', createdAt: Date.UTC(2026, 10, 28, 12, 20), changeSummary: 'Публикация создана.', paragraphs: ['Сохраняйте идеи из диалогов одним нажатием. Muse AI соберёт их в отдельный список и поможет найти позже.', 'Добавили поиск по сохранённым заметкам и группировку по темам. Подключение доступно в настройках бота.']},
        {publicationId: 'neko-search', revisionId: 'neko-search-1', version: 1, authorName: 'Илья Соколов', createdAt: Date.UTC(2026, 10, 28, 17), changeSummary: 'Публикация создана.', notice: '29 ноября, 03:00–03:20 UTC+6', paragraphs: ['Во время обновления поиск может отвечать медленнее. Остальные функции доступны.', 'Переносим индекс на новую версию. Сохранённые подборки останутся на месте.', 'Сообщим о завершении в этой публикации.']},
        {publicationId: 'quest-incident', revisionId: 'quest-incident-1', version: 1, authorName: 'Алексей Морозов', createdAt: Date.UTC(2026, 10, 28, 9, 20), changeSummary: 'Публикация создана.', notice: 'Проблема устранена', paragraphs: ['Уведомления о завершённых квестах снова приходят вовремя.', 'С 14:40 до 15:15 часть уведомлений приходила с задержкой.', 'Задания и начисленные награды сохранились. Отложенные сообщения доставлены.']},
        {publicationId: 'quest-winter', revisionId: 'quest-winter-1', version: 1, authorName: 'Алексей Морозов', createdAt: Date.UTC(2026, 10, 28, 6, 10), changeSummary: 'Публикация создана.', paragraphs: ['1 декабря открываем новые маршруты зимнего сезона. Можно проходить задания одному или собрать команду.', 'В первый день появятся три маршрута разной сложности. Следи за новостями QuestBot — расскажем о каждом.']},
        {publicationId: 'botx-history', revisionId: 'botx-history-1', version: 1, authorName: 'Команда BOTX', createdAt: Date.UTC(2026, 10, 29, 3), changeSummary: 'Публикация создана.', paragraphs: ['В истории появились фильтры по покупкам, продажам, переводам и наградам.', 'Открой операцию, чтобы увидеть получателя, комиссию и итоговую сумму. Если результат ещё не известен, его можно проверить из этой же карточки.', 'Все прошлые записи доступны в балансе.']},
        {publicationId: 'botx-maintenance', revisionId: 'botx-maintenance-1', version: 1, authorName: 'Команда BOTX', createdAt: Date.UTC(2026, 10, 28, 10), changeSummary: 'Публикация создана.', notice: 'Работы завершены', paragraphs: ['Все разделы BOTX доступны с 03:18 (UTC+6).', 'Обслуживание было запланировано на 29 ноября с 03:00 до 03:20 (UTC+6). В это время создание новых операций было временно недоступно.', 'Обновление завершилось раньше срока. Балансы, акции и история операций сохранены.']},
        {publicationId: 'quest-december', revisionId: 'quest-december-1', version: 1, authorName: 'Алексей Морозов', createdAt: Date.UTC(2026, 10, 29, 8, 40), changeSummary: 'Публикация создана.', paragraphs: ['Три зимних маршрута откроются 1 декабря. Добавили задания для команд, подбор маршрутов по сложности и отдельные награды за прохождение.']},
      ],
      publications: [
        {publicationId: 'botx-history', revisionId: 'botx-history-1', category: 'announcement', authorId: 'botx', authorName: 'Команда BOTX', publishedAt: Date.UTC(2026, 10, 29, 3), updatedAt: Date.UTC(2026, 10, 29, 3), source: 'system', title: 'История операций стала удобнее', summary: 'Фильтры по типу операции и подробные квитанции в одном месте.', status: 'published'},
        {publicationId: 'botx-maintenance', revisionId: 'botx-maintenance-1', category: 'maintenance', authorId: 'botx', authorName: 'Команда BOTX', publishedAt: Date.UTC(2026, 10, 28, 10), updatedAt: Date.UTC(2026, 10, 28, 21, 18), source: 'system', title: 'Короткое обслуживание ночью', summary: 'Работы завершены. Все разделы снова доступны.', status: 'published'},
        {publicationId: 'quest-december', botId: 'QST', revisionId: 'quest-december-1', category: 'patchnote', authorId: 'alexey', authorName: 'Алексей Морозов', publishedAt: Date.UTC(2026, 10, 29, 8, 40), updatedAt: Date.UTC(2026, 10, 29, 8, 40), source: 'bot', title: 'Новые маршруты декабря', version: '2.5', summary: 'Три зимних маршрута откроются 1 декабря.', status: 'published'},
        {publicationId: 'quest-team', botId: 'QST', revisionId: 'quest-team-2', category: 'patchnote', authorId: 'alexey', authorName: 'Алексей Морозов', publishedAt: Date.UTC(2026, 10, 29, 4, 30), updatedAt: Date.UTC(2026, 10, 29, 5, 10), source: 'bot', title: 'Встречайте командные квесты', version: '2.4', botSummary: 'Совместные задания, прогресс и награды команды.', portfolioSummary: 'Новые задания и награды команды.', summary: 'Проходите приключения вместе и получайте награды за вклад в команду.', status: 'published'},
        {publicationId: 'neko-search', botId: 'NEKO', revisionId: 'neko-search-1', category: 'maintenance', authorId: 'ilya', authorName: 'Илья Соколов', publishedAt: Date.UTC(2026, 10, 28, 17), updatedAt: Date.UTC(2026, 10, 28, 17), source: 'bot', title: 'Обновляем поиск', summary: '29 ноября с 03:00 до 03:20 поиск может отвечать медленнее.', status: 'published'},
        {publicationId: 'muse-telegram', botId: 'MUSE', revisionId: 'muse-telegram-1', category: 'integration', authorId: 'anna', authorName: 'Анна Белова', publishedAt: Date.UTC(2026, 10, 28, 12, 20), updatedAt: Date.UTC(2026, 10, 28, 12, 20), source: 'bot', title: 'Заметки теперь в Telegram', summary: 'Сохраняйте идеи из диалогов одним нажатием.', status: 'published'},
        {publicationId: 'quest-incident', botId: 'QST', revisionId: 'quest-incident-1', category: 'incident', authorId: 'alexey', authorName: 'Алексей Морозов', publishedAt: Date.UTC(2026, 10, 28, 9, 20), updatedAt: Date.UTC(2026, 10, 28, 9, 20), source: 'bot', title: 'Уведомления восстановлены', summary: 'Задержку устранили. Все награды доставлены.', status: 'published'},
        {publicationId: 'quest-winter', botId: 'QST', revisionId: 'quest-winter-1', category: 'announcement', authorId: 'alexey', authorName: 'Алексей Морозов', publishedAt: Date.UTC(2026, 10, 28, 6, 10), updatedAt: Date.UTC(2026, 10, 28, 6, 10), source: 'bot', title: 'Зимний сезон начинается', summary: 'Новые маршруты откроются 1 декабря.', status: 'published'},
      ],
    },
    integrations: {api: {connected: true, scopes: ['quotes', 'history', 'rewards', 'payments']},
      mcp: {connected: true, scopes: ['market', 'trade', 'history'], limitMinor: 50_000}},
    listings: [
      {id: 'study-bot', name: 'Study Bot', username: '@study_bot', status: 'pending', ownerId: 'owner-1', ownerName: 'Алексей Морозов'},
      {id: 'quest-bot', name: 'Quest Bot', username: '@quest_bot', symbol: 'QST', status: 'listed'},
      {id: 'music-bot', name: 'Music Bot', username: '@music_bot', status: 'revision'},
    ],
    marketStatus: 'ready',
    payments: [],
    now,
    fees: {buyBps: 1000, sellBps: 1000, transferBps: 50, serviceBps: 50},
    balance: 328_000,
    quotes: catalog.map((quote) => ({...quote, history: history(quote, now)})),
    holdings: {
      QST: {quantity: 20, cost: 441_200},
      NEKO: {quantity: 15, cost: 419_600},
      DICE: {quantity: 16, cost: 263_200},
    },
    operations: [
      {id: 'demo-buy', kind: 'buy', symbol: 'QST', quantity: 3, date: atTime(now, 0, 14, 40), amount: 74_400},
      {id: 'demo-bonus', kind: 'bonus', date: atTime(now, 1, 9, 0), amount: 10_000},
      {id: 'demo-sell', kind: 'sell', symbol: 'DICE', quantity: 2, date: atTime(now, 1, 17, 18), amount: 35_200},
    ],
    bonusClaimed: false,
  };
}
