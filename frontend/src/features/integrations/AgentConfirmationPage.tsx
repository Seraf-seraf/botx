import {useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import {bc} from '../../shared/data/economy-client';
import {agentLabel} from '../../shared/data/integrations-client';
import type {AgentIntent, IntegrationsClient, SubmitIntegration} from '../../shared/data/integrations-client';
import {Button} from '../../shared/ui/Button';
import {groups} from '../admin/EconomySettingsForm';
import {ConnectedTradeReceipt} from '../trading/TradeReceipt';
import {Calculation} from '../trading/TradeSheet';
import styles from './Integrations.module.css';

const adminActions: Record<string, string> = {
  approve_listing: 'Одобрить заявку', reject_listing: 'Отклонить заявку', return_listing: 'Вернуть заявку',
  open_market: 'Открыть торги', suspend_market: 'Приостановить торги', resume_market: 'Возобновить торги',
  delist_market: 'Исключить из листинга', set_fee_rules: 'Изменить комиссии',
  set_platform_settings: 'Изменить настройки', issue_bc: 'Выпустить BC', adjust_bc: 'Скорректировать баланс',
};

export function intentName(item: AgentIntent): string {
  if (item.audience === 'client') {
    const q = item.terms;
    return (q.side === 'buy' ? 'Покупка' : 'Продажа') + ' · ' + q.ticker + ' · ' + q.quantity + ' шт.';
  }
  const [target, owner] = item.target.split('/');
  if (target === 'economy_settings') return adminActions[item.kind]!;
  const subject = target === 'system' ? 'Резерв' : target === 'user' ? 'Игрок №' + owner :
    target === 'bot' ? 'Бот №' + owner : '№' + item.target;
  return adminActions[item.kind] + ' · ' + subject;
}

export function useExpired(expiresAt: string): boolean {
  const [expired, setExpired] = useState((): boolean => Date.parse(expiresAt) <= Date.now());
  useEffect(() => {
    const timer = window.setTimeout((): void => setExpired(true), Date.parse(expiresAt) - Date.now());
    return (): void => window.clearTimeout(timer);
  }, [expiresAt]);
  return expired;
}

const fields: ReadonlyArray<readonly string[]> = Object.values(groups).flatMap(({fields}) => [...fields]);

function Setting({name, value}: {name: string; value: string | undefined}): ReactElement {
  const field = fields.find(([key]): boolean => name === key);
  const label = field?.[1] ?? name;
  const kind = field?.[2];
  const display = !value ? 'Снять ограничение' : kind === 'bc' ? bc(value) :
    kind === 'flag' ? value === 'true' ? 'Разрешено' : 'Запрещено' :
      kind === 'rate' ? value.replace('.', ',') + '%' : value;
  return <div className={styles.row}>
    <span>{label}{name === 'adminRate' && ' · ставка не применяется'}</span>
    <strong>{display}</strong>
  </div>;
}

function AdminTerms({item}: {item: Extract<AgentIntent, {audience: 'admin'}>}): ReactElement {
  const t = item.terms;
  const p = t.preview;
  return <div className={styles.card}>
    <strong>Причина</strong><p>{t.reason}</p>
    <p>Версия объекта · {t.expectedRevision}</p>
    {t.ticker && <p>Тикер · {t.ticker}</p>}
    {t.issuedQuantity && <p>Выпуск · {t.issuedQuantity} шт.</p>}
    {t.basePriceMinor && <p>Базовая цена · {bc(t.basePriceMinor)}</p>}
    {t.phase && <p>{t.phase === 'start' ? 'Начать исключение' : 'Завершить расчёты'}</p>}
    {Object.entries(t.values ?? {}).map(([name, value]): ReactElement => <Setting key={name} name={name} value={value} />)}
    {t.clear?.map((name: string): ReactElement => <Setting key={name} name={name} value={t.resetValues?.[name]} />)}
    {t.amountMinor && <strong>Сумма · {bc(t.amountMinor)}</strong>}
    {p?.code ? <p role="alert">{p.code === 'insufficient_funds' ? 'Недостаточно средств.' :
      'Операция недоступна.'} Код отказа · {p.code}</p> : p && t.amountMinor && <>
      <p>Счёт · {bc(p.targetBeforeMinor)} → {bc(p.targetAfterMinor)}</p>
      <p>Резерв · {bc(p.reserveMinor)} → {bc(p.reserveAfterMinor)}</p>
      <p>В обращении · {bc(p.supplyMinor)} → {bc(p.supplyAfterMinor)}</p>
    </>}
    {item.result?.operationId && <strong>Операция №{item.result.operationId}</strong>}
    {item.result?.revision && <p>Новая версия · {item.result.revision}</p>}
    {item.result?.applicationStatus && <p>Статус заявки · {item.result.applicationStatus}</p>}
  </div>;
}

interface Decision {
  active: boolean;
  client: IntegrationsClient;
  submit: SubmitIntegration;
}

export function AgentConfirmationPage({item, decision}: {item: AgentIntent; decision?: Decision}): ReactElement {
  const navigate = useNavigate();
  const expired = useExpired(item.expiresAt);
  const trade = item.audience === 'client';
  const unavailable = item.status === 'pending' && !decision?.active;
  const pending = item.status === 'pending' && !expired && !unavailable;
  const title = unavailable ? 'Подключение отозвано' :
    item.status === 'expired' || item.status === 'pending' && expired ? 'Срок поручения истёк' :
      {pending: 'Проверьте поручение', confirmed: 'Поручение выполнено',
        declined: 'Поручение отклонено', rejected: 'Операция не выполнена'}[item.status];
  return <section className={`${styles.page} ${styles.confirm}`}>
    <header>
      <h1>{title}</h1>
      <p>{agentLabel(item.clientId)} · {trade ? 'Client MCP' : 'Administrative MCP'} · BOTX №{item.userId}</p>
      <p>Поручение №{item.id} · Подключение №{item.connectionId}</p>
      {item.decidedAt && <p>Решение · {new Date(item.decidedAt).toLocaleString('ru-RU')}</p>}
    </header>
    {trade && item.status === 'confirmed' && item.result?.receipt
      ? <ConnectedTradeReceipt receipt={item.result.receipt} />
      : <>
        <h2>{intentName(item)}</h2>
        {trade ? <div className={styles.card}>
          <p>Рынок №{item.terms.marketId}</p>
          <Calculation quote={item.terms} />
          <small>Котировка · {item.terms.quoteId}</small>
        </div> : <AdminTerms item={item} />}
      </>}
    {pending && decision ? <>
      <strong className={styles.warning}>Действует до {new Date(item.expiresAt).toLocaleString('ru-RU')}</strong>
      {(trade || !item.terms.preview?.code) && <Button onClick={(): void => decision.submit(() => decision.client.decide(item, 'confirm'))}>
        {trade ? 'Подтвердить сделку' : 'Подтвердить действие'}
      </Button>}
      <Button variant="secondary" onClick={(): void => decision.submit(() => decision.client.decide(item, 'decline'))}>
        Отклонить
      </Button>
    </> : <>
      {(item.status === 'rejected' || expired && item.status === 'pending' || item.status === 'expired') && <div role="status" className={styles.card}>
        {item.result?.code && <p>Код отказа · {item.result.code}</p>}
        {item.result?.code === 'quote_changed' && <strong>Условия сделки изменились.</strong>}
        <p>Нужно новое поручение. Проверьте его условия перед подтверждением.</p>
      </div>}
      {trade && item.result?.quote?.quoteId && <div className={styles.card}>
        <h2>Новые условия</h2>
        <Calculation quote={item.result.quote} />
        <small>Котировка · {item.result.quote.quoteId}</small>
      </div>}
      <Button variant="secondary" onClick={(): void => void navigate('/integrations/mcp', {replace: true})}>К поручениям</Button>
    </>}
  </section>;
}
