import {useCallback, useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import {bc} from '../../shared/data/economy-client';
import {agentLabel, isBotDividendIntent} from '../../shared/data/integrations-client';
import type {AgentIntent, IntegrationsClient, SubmitIntegration} from '../../shared/data/integrations-client';
import {Button} from '../../shared/ui/Button';
import {groups} from '../admin/EconomySettingsForm';
import {DividendStart} from '../dividends/DividendViews';
import {ArticleByline, ArticleText} from '../news/PublicationPage';
import {ConnectedTradeReceipt} from '../trading/TradeReceipt';
import {Calculation} from '../trading/TradeSheet';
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
  if (isBotDividendIntent(item)) return 'Изменить дивиденды @' + item.terms.username;
  const post = item.terms.publication;
  if (post) return publicationActions[item.kind]!.button + ' «' + post.draft.title + '»';
  const [target, owner] = item.target.split('/');
  if (target === 'economy_settings') return adminActions[item.kind]!;
  const subject = target === 'system' ? 'Резерв' : target === 'user' ? 'Игрок №' + owner :
    target === 'bot' ? 'Бот №' + owner : '№' + item.target;
  return adminActions[item.kind] + ' ' + subject;
}

export function useExpired(expiresAt?: string): boolean {
  const [now, setNow] = useState((): number => Date.now());
  const deadline = expiresAt ? Date.parse(expiresAt) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(deadline) || now >= deadline) return;
    const refresh = (): void => setNow(Date.now());
    const timer = window.setTimeout(refresh, Math.max(0, deadline - Date.now()));
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [deadline, now]);
  return now >= deadline;
}

const fields: ReadonlyArray<readonly string[]> = Object.values(groups).flatMap(({fields}) => [...fields]);

const SECOND_MS = 1_000;

export function intentExpiresAtMs(item: AgentIntent): number {
  const expiry = Date.parse(item.expiresAt);
  if (item.audience !== 'client') return expiry;
  const quote = item.terms;
  return Math.min(expiry, quote.expiresAt ? Date.parse(quote.expiresAt) : 0,
    quote.deadline ? Date.parse(quote.deadline) : Infinity);
}

export function tradeDeadlineMs(item: AgentIntent): number {
  if (item.audience !== 'client' || item.status !== 'pending') return Infinity;
  const quote = item.terms;
  if (quote.state !== 'active' || !quote.serverTime || item.clientRequestedAtMs === undefined) return 0;
  const serverTime = Date.parse(quote.serverTime);
  if (serverTime < Date.parse(quote.issuedAt)) return 0;
  // Anchor the server's remaining time before transport, connection lookup and rendering.
  return item.clientRequestedAtMs + (intentExpiresAtMs(item) - serverTime);
}

export function useTradeClock(deadlines: number[]): {now: number; refresh: () => void} {
  const [now, setNow] = useState((): number => performance.now());
  const refresh = useCallback((): void => setNow(performance.now()), []);
  const next = Math.min(...deadlines.filter((ms: number): boolean => ms > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const remaining = next - now;
    const delay = remaining % SECOND_MS || SECOND_MS;
    const timer = window.setTimeout(refresh, Math.ceil(now + delay - performance.now()));
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [next, now, refresh]);
  return {now, refresh};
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

function dividendValue(value: string | undefined, fallback: string): string {
  const raw = value ?? fallback;
  const label = raw === 'true' ? 'Включено' : raw === 'false' ? 'Выключено' : raw.replace('.', ',') + '%';
  return value === undefined ? label + ' по умолчанию' : label;
}

function AdminTerms({item}: {item: Extract<AgentIntent, {audience: 'admin'}>}): ReactElement {
  if (isBotDividendIntent(item)) {
    const {before, resetValues, values, clear, reason, expectedDividendDay} = item.terms;
    return <div className={styles.card}>
      <strong>С <DividendStart day={expectedDividendDay} /></strong>
      {groups.dividends.fields.map(([name, label]): ReactElement | null => {
        if (values?.[name] === undefined && !clear?.includes(name)) return null;
        const fallback = resetValues[name]!;
        return <div key={name}>
          <p>{label.replace(', %', '')}</p>
          <strong>{dividendValue(before[name], fallback)} → {dividendValue(values?.[name], fallback)}</strong>
        </div>;
      })}
      <div><p>Причина</p><strong>{reason}</strong></div>
    </div>;
  }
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
  const dividends = isBotDividendIntent(item);
  const adminExpired = useExpired(trade ? undefined : item.expiresAt);
  const deadlineMs = tradeDeadlineMs(item);
  const {now, refresh} = useTradeClock([deadlineMs]);
  const status = item.status === 'pending' && (trade ? now >= deadlineMs : adminExpired)
    ? 'expired' : item.status;
  const review = !trade && item.terms.publication ? publicationActions[item.kind] : undefined;
  const pending = status === 'pending' && Boolean(decision?.active);
  const title = {
    pending: !decision?.active ? 'Подключение отозвано' : review ? 'Публикация №' + item.target : 'Проверьте поручение',
    expired: 'Срок поручения истёк',
    confirmed: review?.result ?? 'Поручение выполнено',
    declined: review ? 'Поручение отменено' : 'Поручение отклонено',
    rejected: 'Операция не выполнена',
  }[status];
  function decide(action: 'confirm' | 'decline'): void {
    if (!pending || !decision) return;
    if (trade && performance.now() >= deadlineMs) {
      refresh();
      return;
    }
    decision.submit(() => decision.client.decide(item, action));
  }
  return <section className={`${styles.page} ${styles.confirm}`}>
    <header>
      <h1>{title}</h1>
      {dividends ? <p>{agentLabel(item.clientId)}</p> : !trade && review ? <>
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
          <Calculation quote={item.terms} activeHold={pending} />
          {pending && <p role="status">Цена зафиксирована. Осталось {Math.ceil((deadlineMs - now) / SECOND_MS)} с.</p>}
        </div> : <AdminTerms item={item} />}
      </>}
    {pending && decision ? <>
      {!trade && <strong className={styles.warning}>Действует до {new Date(item.expiresAt).toLocaleString('ru-RU')}</strong>}
      {(trade || !item.terms.preview?.code) && <Button onClick={(): void => decide('confirm')}>
        {trade ? 'Подтвердить сделку' : dividends ? 'Подтвердить' : review?.button ?? 'Подтвердить действие'}
      </Button>}
      <Button variant="secondary" onClick={(): void => decide('decline')}>
        {review ? 'Отменить поручение' : 'Отклонить'}
      </Button>
    </> : <>
      {(status === 'rejected' || status === 'expired') && <div role="status" className={styles.card}>
        {dividends ? <p>{item.result?.code === 'stale' && 'Настройки или дата изменились. '}Запросите новое поручение.</p> :
        review ? <p>{item.result?.code === 'stale' ? 'Публикация изменилась.' : 'Запросите новое поручение.'}</p> : <>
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
