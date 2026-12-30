import {useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import {bc} from '../../shared/data/economy-client';
import {agentLabel} from '../../shared/data/integrations-client';
import type {AgentIntent, IntegrationsClient, SubmitIntegration} from '../../shared/data/integrations-client';
import {Button} from '../../shared/ui/Button';
import {groups} from '../admin/EconomySettingsForm';
import {ArticleByline, ArticleText} from '../news/PublicationPage';
import {ConnectedTradeReceipt} from '../trading/TradeReceipt';
import {Calculation} from '../trading/TradeSheet';
import type {ExecutionQuote} from '../../shared/data/contracts';
import styles from './Integrations.module.css';

const adminActions: Record<string, string> = {
  approve_listing: 'Одобрить заявку', reject_listing: 'Отклонить заявку', return_listing: 'Вернуть заявку',
  open_market: 'Открыть торги', suspend_market: 'Приостановить торги', resume_market: 'Возобновить торги',
  delist_market: 'Исключить из листинга', set_fee_rules: 'Изменить комиссии',
  set_platform_settings: 'Изменить настройки', issue_bc: 'Выпустить BC', adjust_bc: 'Скорректировать баланс',
};

const publicationActions: Record<string, {button: string; result: string}> = {
  approve_publication: {button: 'Опубликовать', result: 'Новость опубликована'},
  return_publication: {button: 'Вернуть на доработку', result: 'Публикация возвращена на доработку'},
  reject_publication: {button: 'Отклонить публикацию', result: 'Публикация отклонена'},
};

export function intentName(item: AgentIntent): string {
  if (item.audience === 'client') {
    const q = item.terms;
    const quantity = BigInt(q.quantity);
    const lastTwo = quantity % 100n;
    const lastDigit = quantity % 10n;
    const noun = lastTwo >= 11n && lastTwo <= 14n ? 'акций' :
      lastDigit === 1n ? 'акция' : lastDigit >= 2n && lastDigit <= 4n ? 'акции' : 'акций';
    return (q.side === 'buy' ? 'Покупка' : 'Продажа') + ' ' + q.ticker + ', ' + q.quantity + ' ' + noun;
  }
  const post = item.terms.publication;
  if (post) return publicationActions[item.kind]!.button + ' «' + post.draft.title + '»';
  const [target, owner] = item.target.split('/');
  if (target === 'economy_settings') return adminActions[item.kind]!;
  const subject = target === 'system' ? 'Резерв' : target === 'user' ? 'Игрок №' + owner :
    target === 'bot' ? 'Бот №' + owner : '№' + item.target;
  return adminActions[item.kind] + ' ' + subject;
}

export function useExpired(expiresAt: string, serverTime?: string, clientElapsedMs = 0): boolean {
  const key = `${expiresAt}:${serverTime ?? ''}:${clientElapsedMs}`;
  const [clock, setClock] = useState<{key: string; expired: boolean}>({key: '', expired: false});
  useEffect(() => {
    const duration = Date.parse(expiresAt) - (serverTime ? Date.parse(serverTime) : Date.now()) - clientElapsedMs;
    const started = performance.now();
    const refresh = (): void => setClock({key, expired: performance.now() - started >= duration});
    const immediate = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 250);
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [key, expiresAt, serverTime, clientElapsedMs]);
  return clock.key === key ? clock.expired :
    Boolean(serverTime && Date.parse(expiresAt) <= Date.parse(serverTime) + clientElapsedMs);
}

const fields: ReadonlyArray<readonly string[]> = Object.values(groups).flatMap(({fields}) => [...fields]);

function useQuoteExpired(quote?: ExecutionQuote, clientElapsedMs = 0): {expired: boolean; remaining: number} {
  const key = quote ? `${quote.quoteId ?? ''}:${quote.serverTime ?? ''}:${quote.expiresAt ?? ''}:${quote.state ?? ''}:${clientElapsedMs}` : '';
  const [clock, setClock] = useState<{key: string; remainingMs: number}>({key: '', remainingMs: 0});
  const duration = quote?.expiresAt && quote.serverTime
    ? Math.max(0, Date.parse(quote.expiresAt) - Date.parse(quote.serverTime) - clientElapsedMs) : 0;
  useEffect(() => {
    if (!duration) return;
    const started = performance.now();
    const refresh = (): void => setClock({key, remainingMs: Math.max(0, duration - (performance.now() - started))});
    const immediate = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 250);
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [key, duration]);
  const remainingMs = clock.key === key ? clock.remainingMs : duration;
  return {expired: !quote || quote.state !== 'active' || remainingMs <= 0,
    remaining: Math.max(0, Math.ceil(remainingMs / 1000))};
}

function Setting({name, value}: {name: string; value: string | undefined}): ReactElement {
  const field = fields.find(([key]): boolean => name === key);
  const label = field?.[1] ?? name;
  const kind = field?.[2];
  const display = !value ? 'Снять ограничение' : kind === 'bc' ? bc(value) :
    kind === 'flag' ? value === 'true' ? 'Разрешено' : 'Запрещено' :
      kind === 'rate' ? value.replace('.', ',') + '%' : value;
  return <div className={styles.row}>
    <span>{label}{name === 'adminRate' && ' (не применяется)'}</span>
    <strong>{display}</strong>
  </div>;
}

function AdminTerms({item}: {item: Extract<AgentIntent, {audience: 'admin'}>}): ReactElement {
  const t = item.terms;
  const post = t.publication;
  if (post) return <>
    <article className={styles.publication}>
      <ArticleByline post={{source: 'bot', ...post}} />
      <h2>{post.draft.title}</h2>
      <ArticleText content={post.draft} />
    </article>
    <div><strong>Причина решения</strong><p>{t.reason}</p></div>
  </>;
  const p = t.preview;
  return <div className={styles.card}>
    <strong>Причина</strong><p>{t.reason}</p>
    <p>Версия объекта: {t.expectedRevision}</p>
    {t.ticker && <p>Тикер: {t.ticker}</p>}
    {t.issuedQuantity && <p>Выпуск: {t.issuedQuantity} шт.</p>}
    {t.basePriceMinor && <p>Базовая цена: {bc(t.basePriceMinor)}</p>}
    {t.phase && <p>{t.phase === 'start' ? 'Начать исключение' : 'Завершить расчёты'}</p>}
    {Object.entries(t.values ?? {}).map(([name, value]): ReactElement => <Setting key={name} name={name} value={value} />)}
    {t.clear?.map((name: string): ReactElement => <Setting key={name} name={name} value={t.resetValues?.[name]} />)}
    {t.amountMinor && <strong>Сумма: {bc(t.amountMinor)}</strong>}
    {p?.code ? <p role="alert">{p.code === 'insufficient_funds' ? 'Недостаточно средств.' :
      'Операция недоступна.'} Код отказа: {p.code}</p> : p && t.amountMinor && <>
      <p>Счёт: {bc(p.targetBeforeMinor)} → {bc(p.targetAfterMinor)}</p>
      <p>Резерв: {bc(p.reserveMinor)} → {bc(p.reserveAfterMinor)}</p>
      <p>В обращении: {bc(p.supplyMinor)} → {bc(p.supplyAfterMinor)}</p>
    </>}
    {item.result?.operationId && <strong>Операция №{item.result.operationId}</strong>}
    {item.result?.revision && <p>Новая версия: {item.result.revision}</p>}
    {item.result?.applicationStatus && <p>Статус заявки: {item.result.applicationStatus}</p>}
  </div>;
}

interface Decision {
  active: boolean;
  client: IntegrationsClient;
  submit: SubmitIntegration;
}

export function AgentConfirmationPage({item, decision}: {item: AgentIntent; decision?: Decision}): ReactElement {
  const navigate = useNavigate();
  const trade = item.audience === 'client';
  const expired = useExpired(item.expiresAt, trade ? item.terms.serverTime : undefined, item.clientElapsedMs);
  const quoteClock = useQuoteExpired(trade ? item.terms : undefined, item.clientElapsedMs);
  const review = !trade && item.terms.publication ? publicationActions[item.kind] : undefined;
  const unavailable = item.status === 'pending' && !decision?.active;
  const pending = item.status === 'pending' && !expired && !unavailable;
  const title = unavailable ? 'Подключение отозвано' :
    item.status === 'expired' || item.status === 'pending' && expired ? 'Срок поручения истёк' :
      {pending: review ? 'Публикация №' + item.target : 'Проверьте поручение',
        confirmed: review?.result ?? 'Поручение выполнено',
        declined: review ? 'Поручение отменено' : 'Поручение отклонено', rejected: 'Операция не выполнена'}[item.status];
  return <section className={`${styles.page} ${styles.confirm}`}>
    <header>
      <h1>{title}</h1>
      {!trade && review ? <>
        <p>Поручение №{item.id} от {agentLabel(item.clientId)}</p>
        <p>Редакция {item.terms.reviewedRevision}</p>
      </> : <>
        <p>{agentLabel(item.clientId)}</p>
        <p>{trade ? 'Client MCP' : 'Administrative MCP'}</p>
        <p>BOTX №{item.userId}</p>
        <p>Поручение №{item.id}</p>
        <p>Подключение №{item.connectionId}</p>
      </>}
      {item.decidedAt && <p>Решение принято {new Date(item.decidedAt).toLocaleString('ru-RU')}</p>}
    </header>
    {trade && item.status === 'confirmed' && item.result?.receipt
      ? <ConnectedTradeReceipt receipt={item.result.receipt} />
      : <>
        {!review && <h2>{intentName(item)}</h2>}
        {trade ? <div className={styles.card}>
          <Calculation quote={item.terms} activeHold={pending && !quoteClock.expired} />
          {pending && <p className={styles.warning} role="note">{quoteClock.expired
            ? 'Цена могла измениться. Итоговая сумма будет известна после сделки.'
            : 'Цена зафиксирована на 3 секунды. Затем сделка пройдёт по текущей цене. Сумма может измениться.'}</p>}
          {pending && <p role="status">{quoteClock.expired
            ? 'Котировка истекла. Подтверждение выполнит сделку по текущей цене.'
            : `Цена зафиксирована. Осталось ${quoteClock.remaining} с.`}</p>}
        </div> : <AdminTerms item={item} />}
      </>}
    {pending && decision ? <>
      <strong className={styles.warning}>{trade ? 'Поручение действительно до ' : 'Действует до '}
        {new Date(item.expiresAt).toLocaleString('ru-RU')}</strong>
      {(trade || !item.terms.preview?.code) && <Button onClick={(): void => decision.submit(() =>
        decision.client.decide(item, 'confirm', trade))}>
        {trade ? quoteClock.expired ? 'Исполнить по текущей цене' : 'Подтвердить сделку' : review?.button ?? 'Подтвердить действие'}
      </Button>}
      <Button variant="secondary" onClick={(): void => decision.submit(() => decision.client.decide(item, 'decline'))}>
        {review ? 'Отменить поручение' : 'Отклонить'}
      </Button>
    </> : <>
      {(item.status === 'rejected' || expired && item.status === 'pending' || item.status === 'expired') && <div role="status" className={styles.card}>
        {review ? <p>{item.result?.code === 'stale' ? 'Публикация изменилась.' : 'Запросите новое поручение.'}</p> : <>
          {item.result?.code && <p>Код отказа {item.result.code}</p>}
          {item.result?.code === 'quote_changed' && <strong>Условия сделки изменились.</strong>}
          <p>Нужно новое поручение. Проверьте его условия перед подтверждением.</p>
        </>}
      </div>}
      {trade && item.result?.quote?.quoteId && <div className={styles.card}>
        <h2>Новые условия</h2>
        <Calculation quote={item.result.quote} />
      </div>}
      <Button variant="secondary" onClick={(): void => void navigate('/integrations/mcp', {replace: true})}>К поручениям</Button>
    </>}
  </section>;
}
