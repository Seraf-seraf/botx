import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page} from '@playwright/test';

const primaryViewport = {width: 390, height: 844};
const ownerTelegramId = 200;
const otherTelegramId = 300;
const adminTelegramId = 100;
const botTelegramId = '9007199254740993';
const botName = 'Навигатор';
const username = 'navi_helper_bot';
const contact = '@navigation_owner';
const verificationNote = 'Проверено в личных сообщениях';
const failedCheck = 'Не удалось связаться с владельцем';
const rejectionReason = 'Данные сервиса не подтверждены';
const returnReason = 'Опишите, как пользователь выбирает маршрут';
const correctedDescription = 'Введи начальную и конечную точки, чтобы сравнить маршруты.';
const maxDescriptionCodePoints = 4096;

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

// Sign WebAppData with a fresh query ID on each document load.
function initData(id: number): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  fields.set('hash', createHmac('sha256', key)
    .update([...fields].map(([name, value]) => name + '=' + value).join('\n'))
    .digest('hex'));
  return fields.toString();
}

async function open(browser: Browser, id: number, grants?: Set<string>): Promise<Page> {
  const page = await browser.newPage({viewport: primaryViewport});
  await page.route('https://telegram.org/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {platform: 'web', initData: initData(id)}}),
  }));
  let grantSettled = false;
  page.on('response', (response) => {
    if (!response.url().endsWith('/api/v1/wallet/initial-grant')) return;
    grants?.add(response.request().postDataJSON().requestId);
    grantSettled = true;
  });
  const wallet = page.waitForResponse((response) => response.url().endsWith('/api/v1/wallet'));
  await page.goto('/#/balance');
  await heading(page, 'Баланс');
  if (!(await (await wallet).json()).granted) await expect.poll(() => grantSettled).toBe(true);
  return page;
}

async function heading(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('heading', {name, exact: true})).toBeVisible();
}

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

const capture = mobileScreens('listing-');

function economySnapshot(grants: ReadonlySet<string> = new Set()): string {
  // The extra admin tab logs in twice. With the reserve exhausted,
  // each login persists a rejected grant. Match only observed grant requests.
  const excluded = new Set<string>();
  const operations = query(`SELECT to_jsonb(o) || jsonb_build_object('telegramId',u.telegram_id)
    FROM operations o JOIN users u ON u.id=o.actor_id ORDER BY o.id`).split('\n').filter((row) => {
    const operation = JSON.parse(row);
    if (!grants.has(operation.request_id)) return true;
    expect(operation).toMatchObject({telegramId: adminTelegramId, kind: 'grant', status: 'rejected'});
    expect(excluded.has(operation.request_id)).toBe(false);
    excluded.add(operation.request_id);
    return false;
  });
  expect(excluded).toEqual(grants);
  const balances = query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY operation_id, wallet_id) FROM postings p),
    (SELECT count(*) FROM admin_audit), (SELECT revision FROM economy_settings)`);
  return [balances, ...operations].join('\n');
}

function expectListingDatabase(): void {
  const files = readdirSync('../backend/internal/migrate/sql').filter((name: string): boolean => name.endsWith('.sql')).sort();
  const versions = files.map((name: string): number => Number(name.slice(0, 4)));
  expect(versions.slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
  expect(query('SELECT version,name FROM schema_migrations ORDER BY version')).toBe(
    files.map((name: string, index: number): string => (index + 1) + '|' + name).join('\n'),
  );
  expect(query('SELECT count(*) FROM bots')).toBe('1');
  expect(query('SELECT count(*) FROM markets')).toBe('1');
  expect(query(`SELECT b.telegram_id, b.username, u.telegram_id, m.ticker, m.base_price_minor,
      m.issued_quantity, m.reserve_quantity, m.status, a.status
    FROM bots b JOIN users u ON u.id=b.owner_user_id JOIN markets m ON b.id=m.bot_id
    JOIN listing_applications a ON a.id=m.application_id`)).toBe(
    [botTelegramId, username, ownerTelegramId, 'NAVI', '10000', '10000', '10000', 'awaiting_open', 'approved'].join('|'),
  );
  expect(query(`SELECT status, count(*) FROM listing_applications GROUP BY status ORDER BY status`)).toBe('approved|1\nrejected|1');
  expect(query("SELECT count(*) FROM listing_events WHERE kind='shares_issued'")).toBe('1');
  expect(query(`SELECT count(*) FROM listing_requests r
    JOIN listing_events e USING (actor_id,request_id,application_id)
    JOIN listing_events d USING (actor_id,request_id,application_id)
    JOIN markets m ON m.application_id=r.application_id
    WHERE e.kind='shares_issued' AND d.kind='approved' AND r.admin AND r.result->>'status'='confirmed'
      AND m.issued_quantity=m.reserve_quantity AND r.result->'application'->'market'->>'id'=m.id::text`)).toBe('1');
  expect(query(`SELECT count(*) FROM listing_requests r JOIN operations o ON o.request_id=r.request_id::text`)).toBe('0');
  expect(query("SELECT count(*) FROM wallets WHERE kind='bot'")).toBe('0');
  expect(query("SELECT count(*) FROM listing_events WHERE kind='submitted'")).toBe('3');
  expect(query("SELECT count(*) FROM listing_events WHERE kind='returned'")).toBe('1');
}

async function requestCheck(owner: Page, first: boolean): Promise<string> {
  await click(owner, first ? 'Подать заявку' : 'Добавить бота');
  await heading(owner, 'Добавить бота');
  if (first) {
    await capture(owner, 'owner-new');
    await owner.getByLabel('Описание').fill('я'.repeat(maxDescriptionCodePoints + 1));
    await expect(owner.getByText('Сократите описание до 4096 символов')).toBeVisible();
    await expect(owner.getByRole('button', {name: 'Сохранить черновик'})).toBeDisabled();
    await capture(owner, 'owner-description-too-long');
  }
  await owner.getByLabel(/Telegram username/).fill('@' + username);
  await owner.getByLabel('Название').fill(botName);
  await owner.getByLabel('Описание').fill('Помогает выбрать маршрут.');
  await owner.getByLabel('Категория').selectOption({label: 'Сервисы'});
  await owner.getByLabel(/Ссылка/).fill('https://t.me/' + username);
  if (first) {
    await capture(owner, 'owner-filled');
    await owner.goBack();
    await heading(owner, 'Сохранить изменения?');
    await capture(owner, 'owner-unsaved');
    await click(owner, 'Продолжить');
    await expect(owner.getByLabel('Название')).toHaveValue(botName);
    await click(owner, 'Сохранить черновик');
    await heading(owner, 'Черновик сохранён');
    await capture(owner, 'owner-saved');
    await click(owner, 'К моим ботам');
    await owner.reload();
    await expect(owner.getByRole('link', {name: /Черновик заявки/})).toBeVisible();
    await capture(owner, 'owner-draft');
    await owner.getByRole('link', {name: /Черновик заявки/}).click();
    await expect(owner.getByLabel('Название')).toHaveValue(botName);
  }
  await click(owner, 'Продолжить');
  await heading(owner, 'Подтверди управление');
  await owner.getByLabel('Контакт в Telegram').fill(contact);
  await owner.getByLabel('Комментарий').fill('Можно связаться вечером.');
  if (first) await capture(owner, 'owner-verification');
  await click(owner, 'Запросить проверку');
  await heading(owner, 'Проверяем управление');
  if (first) await capture(owner, 'owner-check-pending');
  const id = owner.url().match(/applications\/(\d+)\/verification/)?.[1];
  if (!id) throw Error('Missing application ID');
  return id;
}

async function review(admin: Page, id: string, filter: string): Promise<void> {
  if (!admin.url().endsWith('#/admin/listings')) await admin.goto('/#/admin/listings');
  await heading(admin, 'Листинг');
  await click(admin, filter);
  const card = admin.locator('a[href="#/admin/listings/' + id + '"]');
  await expect(card).toContainText(botName);
  await capture(admin, filter === 'Модерация' ? 'admin-moderation' : 'admin-verification');
  await card.click();
}

async function verify(owner: Page, admin: Page, id: string, accept: boolean): Promise<void> {
  await review(admin, id, 'Проверка управления');
  await heading(admin, 'Проверка управления');
  await expect(admin.getByText(contact)).toBeVisible();
  if (accept) {
    await admin.getByLabel('Telegram ID бота').fill(botTelegramId);
    await admin.getByLabel('Фактический username').fill('@' + username);
  }
  await admin.getByLabel('Причина или служебная заметка').fill(accept ? verificationNote : failedCheck);
  if (accept) await capture(admin, 'manual-review');
  await click(admin, accept ? 'Подтвердить управление' : 'Отказать в подтверждении');
  await click(admin, 'Сохранить результат');
  await heading(admin, accept ? 'Управление подтверждено' : 'Управление не подтверждено');
  await click(owner, 'Проверить статус');
  await heading(owner, accept ? 'Управление подтверждено' : 'Нужно подтверждение');
  if (accept) {
    await expect(owner.getByText(verificationNote)).toHaveCount(0);
    await capture(owner, 'owner-verified');
    const actions = owner.getByRole('button', {name: /^(Открыть кошелёк бота|Проверить заявку|В кабинет бота)$/});
    await expect(actions).toHaveCount(3);
    const aligned = await actions.evaluateAll((buttons: Element[]): boolean => {
      const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--botx-space-8'));
      const [wallet, review, cabinet] = buttons.map((button: Element): DOMRect => button.getBoundingClientRect());
      return wallet!.left === review!.left && review!.left === cabinet!.left &&
        wallet!.width === review!.width && review!.width === cabinet!.width &&
        review!.top - wallet!.bottom === gap && cabinet!.top - review!.bottom === gap;
    });
    expect(aligned).toBe(true);
  } else {
    await expect(owner.getByText(failedCheck)).toBeVisible();
    await capture(owner, 'owner-check-failed');
    await click(owner, 'Дополнить данные');
    await click(owner, 'Запросить проверку');
    await heading(owner, 'Проверяем управление');
  }
}

async function submit(owner: Page, corrected: boolean = false): Promise<void> {
  if (!corrected) await click(owner, 'Проверить заявку');
  await heading(owner, 'Проверь заявку');
  if (corrected) await expect(owner.getByText(correctedDescription)).toBeVisible();
  await capture(owner, 'owner-review');
  await click(owner, 'Отправить заявку');
  await heading(owner, 'Заявка отправлена');
  await capture(owner, 'owner-submitted');
}

async function expectPrivate(other: Page, id: string): Promise<void> {
  await other.goto('/#/admin/listings/' + id);
  await expect(other).toHaveURL(/#\/balance$/);
  const detail = other.waitForResponse((response) => response.url().endsWith('/api/v1/owner/listings/' + id));
  await other.goto('/#/owner/applications/' + id + '/edit');
  expect((await detail).status()).toBe(404);
  await expect(other.getByText('Заявка не найдена.')).toBeVisible();
  await expect(other.getByText(contact)).toHaveCount(0);
  await click(other, 'Назад');
  await expect(other.getByText('Добавь своего бота')).toBeVisible();
}

async function expectApproved(owner: Page): Promise<void> {
  await heading(owner, botName + ' одобрен');
  await expect(owner.getByText('NAVI')).toBeVisible();
  await expect(owner.getByText('Базовая цена')).toBeVisible();
  await expect(owner.getByText('100,00 BC', {exact: true})).toBeVisible();
  await expect(owner.getByText('1 000 000,00 BC', {exact: true})).toBeVisible();
  await expect(owner.getByText('10 000 акций')).toHaveCount(2);
  await expect(owner.getByText(/Торги ещё не открыты/)).toBeVisible();
  await expect(owner.getByRole('link', {name: 'Текущий статус на бирже'})).toHaveCount(0);
  await expect(owner.getByRole('link', {name: /Публикации/})).toBeVisible();
}

// Keep the undelivered command in its own tab so the main flow can proceed
// without clearing a recovery key or inventing a receipt.
async function expectReadOnlyRecovery(browser: Browser, id: string, otherId: string, role: 'owner' | 'admin'): Promise<Set<string>> {
  const admin = role === 'admin';
  const grants = new Set<string>();
  const page = await open(browser, admin ? adminTelegramId : ownerTelegramId, grants);
  if (admin) {
    await page.goto('/#/admin/listings/' + id);
    await page.getByLabel('Причина или служебная заметка').fill(failedCheck);
    await click(page, 'Отказать в подтверждении');
    await heading(page, 'Отказать в подтверждении');
  } else {
    await page.goto('/#/owner/applications/' + id + '/edit');
    await page.getByLabel('Описание').fill('Несохранённое изменение');
  }
  await page.context().setOffline(true);
  await click(page, admin ? 'Сохранить результат' : 'Сохранить черновик');
  await heading(page, 'Проверяем результат');
  await page.context().setOffline(false);
  const lookup = page.waitForResponse((response) => response.url().includes('/api/v1/listing/requests/'));
  const grant = admin ? page.waitForResponse((response) => response.url().endsWith('/api/v1/wallet/initial-grant')) : undefined;
  await page.reload();
  expect((await lookup).status()).toBe(404);
  if (grant) {
    await grant;
    expect(grants.size).toBe(2);
  }
  await click(page, 'К списку заявок');
  const other = page.getByRole('link', {name: /[Оо]тклонена/});
  await expect(other).toBeVisible();
  await capture(page, role + '-recovery-list');
  await other.click();
  await expect(page.getByText('Заявка №' + otherId + ' · ' + botName)).toBeVisible();
  await expect(page.getByText('Заявка №' + id, {exact: true})).toBeVisible();
  await capture(page, role + '-recovery-detail');
  await click(page, 'Сверить данные');
  await expect(page.getByText('Заявка №' + id + ' · ' + botName)).toBeVisible();
  await page.close();
  return grants;
}

test('listing initial', async ({browser}) => {
  const owner = await open(browser, ownerTelegramId);
  const admin = await open(browser, adminTelegramId);
  const other = await open(browser, otherTelegramId);
  const before = economySnapshot();
  await click(owner, 'Мои боты');
  await click(admin, 'Администрирование');
  await admin.getByRole('link', {name: 'Листинг'}).click();
  await expect(admin.getByText('Нет заявок')).toBeVisible();
  const rejectedId = await requestCheck(owner, true);
  await expectPrivate(other, rejectedId);
  await verify(owner, admin, rejectedId, false);
  await verify(owner, admin, rejectedId, true);
  await submit(owner);
  await review(admin, rejectedId, 'Модерация');
  await click(admin, 'Отклонить заявку');
  await admin.getByLabel('Причина отказа').fill(rejectionReason);
  await capture(admin, 'admin-reject');
  await click(admin, 'Отклонить заявку');
  await heading(admin, 'Заявка отклонена');
  await capture(admin, 'admin-rejected');
  await click(owner, 'Проверить статус');
  await heading(owner, 'Заявка отклонена');
  await expect(owner.getByText(rejectionReason)).toBeVisible();
  await capture(owner, 'owner-rejected');
  expect(query('SELECT count(*) FROM markets')).toBe('0');

  await click(owner, 'К моим ботам');
  const id = await requestCheck(owner, false);
  expect(id).not.toBe(rejectedId);
  await expectReadOnlyRecovery(browser, id, rejectedId, 'owner');
  expect(economySnapshot()).toBe(before);
  const grants = await expectReadOnlyRecovery(browser, id, rejectedId, 'admin');
  expect(economySnapshot(grants)).toBe(before);
  const afterLogins = economySnapshot();
  await verify(owner, admin, id, true);
  await submit(owner);
  await review(admin, id, 'Модерация');
  await click(admin, 'Вернуть на доработку');
  await admin.getByLabel('Причина', {exact: true}).fill(returnReason);
  await capture(admin, 'admin-return');
  await click(admin, 'Продолжить');
  await capture(admin, 'admin-confirm-return');
  await click(admin, 'Вернуть заявку');
  await heading(admin, 'Заявка возвращена');
  await expect(admin.getByText('Время', {exact: true}).locator('..')).toHaveText(/^Время\d{1,2} [а-я]+, \d{2}:\d{2}$/);
  await capture(admin, 'admin-returned');
  await click(owner, 'Проверить статус');
  await heading(owner, 'Заявку нужно дополнить');
  await expect(owner.getByText(returnReason)).toBeVisible();
  await capture(owner, 'owner-revision');
  await click(owner, 'Исправить заявку');
  await owner.getByLabel('Описание').fill(correctedDescription);
  await click(owner, 'Продолжить');
  await submit(owner, true);

  await review(admin, id, 'Модерация');
  await admin.getByLabel('Тикер').fill('navi');
  await admin.getByLabel(/Базовая цена акции/).fill('100');
  await admin.getByLabel(/Количество акций/).fill('10000');
  await capture(admin, 'admin-approve');
  await click(admin, 'Одобрить листинг');
  await capture(admin, 'admin-confirm-approval');
  let posts = 0;
  let receipts = 0;
  admin.on('response', (response) => {
    if (response.url().includes('/api/v1/listing/requests/') && response.ok()) receipts++;
  });
  await admin.route('**/api/v1/admin/listings/' + id + '/decision', async (route) => {
    posts++;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort('failed');
  });
  await click(admin, 'Выпустить акции в резерв');
  await heading(admin, 'Заявка одобрена');
  expect(posts).toBe(1);
  expect(receipts).toBe(1);
  await expect(admin.getByText(/Торги ещё не открыты/)).toBeVisible();
  await admin.getByText('История действий').click();
  await expect(admin.getByText('Акции выпущены в резерв')).toBeVisible();
  await capture(admin, 'admin-reserve');
  await click(owner, 'Проверить статус');
  await expectApproved(owner);
  await capture(owner, 'owner-approved');
  await owner.reload();
  await expectApproved(owner);
  expectListingDatabase();
  expect(economySnapshot()).toBe(afterLogins);
  for (const page of [owner, admin, other]) await page.close();
});

test('listing restart', async ({browser}) => {
  const owner = await open(browser, ownerTelegramId);
  const admin = await open(browser, adminTelegramId);
  const before = economySnapshot();
  await click(owner, 'Мои боты');
  await expect(owner.getByRole('link', {name: /Одобрен.*NAVI/})).toBeVisible();
  await capture(owner, 'owner-approved-and-rejected');
  await owner.getByRole('link', {name: /Одобрен.*NAVI/}).click();
  await expectApproved(owner);
  await click(owner, 'К моим ботам');
  await owner.getByRole('link', {name: /Заявка отклонена/}).click();
  await expect(owner.getByText(rejectionReason)).toBeVisible();
  await click(admin, 'Администрирование');
  await admin.getByRole('link', {name: 'Листинг'}).click();
  await admin.getByRole('link', {name: /Одобрена/}).click();
  await heading(admin, 'Заявка одобрена');
  await expect(admin.getByLabel('Тикер')).toHaveCount(0);
  await admin.getByText('История действий').click();
  await expect(admin.getByText('Акции выпущены в резерв')).toHaveCount(1);
  await expect(admin.getByText(returnReason)).toBeVisible();
  expectListingDatabase();
  expect(economySnapshot()).toBe(before);
  await owner.close();
  await admin.close();
});
