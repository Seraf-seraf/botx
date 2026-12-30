import {useCallback, useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {useWalletData} from '../wallet/WalletPage';
import {useAdminCommand} from './useAdminCommand';
import type {ServerSource} from '../../shared/data/server-source';
import type {Policy} from '../../shared/data/economy-client';
import {count, positiveInt64} from '../../shared/data/wire-values';
import styles from './AdminInitialBalancePage.module.css';
import admin from './Admin.module.css';
import {AdminInitialBalancePageFields} from './AdminInitialBalancePage';
import {FeesPageFields} from './FeesPage';
import {AdminGlobalLimitsPageFields} from './AdminGlobalLimitsPage';
import {AdminExchangeSettingsPageFields} from './AdminExchangeSettingsPage';

export const groups = {
  start: {title: 'Стартовый баланс', path: 'economy/initial-balance', fields: AdminInitialBalancePageFields},
  fees: {title: 'Комиссии', path: 'fees', fields: FeesPageFields},
  limits: {
    title: 'Лимиты и бюджеты',
    path: 'settings/limits',
    fields: AdminGlobalLimitsPageFields,
  },
  issuance: {title: 'Разрешения на выпуск BC', path: 'settings/issuance', fields: AdminExchangeSettingsPageFields},
};
export function SettingsMenu(): ReactElement {
  return (
    <div className={styles.page}>
      <h1>Настройки платформы</h1>
      <Link className={styles.row} to="/admin/economy">Экономика и резерв</Link>
      <Link className={styles.row} to="/admin/listings">Листинг</Link>
      <Link className={styles.row} to="/admin/audit">Журнал аудита</Link>
      {Object.values(groups).map((g) => (
        <Link className={styles.row} to={'/admin/' + g.path} key={g.path}>
          {g.title}
        </Link>
      ))}
    </div>
  );
}
type FieldKind = 'bc' | 'seconds' | 'rate' | 'flag';
const maxSaleRatePercent = 100;
const formatError = {
  bc: 'Укажите сумму от 0 BC с точностью до сотых.',
  seconds: 'Укажите целое число секунд больше нуля.',
  rate: 'Введите число от 0 без знака %.',
  flag: 'Выберите значение.',
};

function exceedsSaleRate(value: string): boolean {
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) > maxSaleRatePercent || (Number(whole) === maxSaleRatePercent && /[1-9]/.test(fraction));
}

export function parseSetting(kind: FieldKind, raw: string): string | null {
  const value = raw.trim().replace(',', '.');
  if (!value) return '';
  if (kind === 'flag') return ['true', 'false'].includes(value) ? value : null;
  if (kind === 'seconds') return positiveInt64(value) ? value : null;
  if (kind === 'rate') return /^\d+(\.\d+)?$/.test(value) ? value : null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const minor = String(BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0')));
  return count(minor) ? minor : null;
}
function display(kind: FieldKind, value?: string): string {
  if (!value) return '';
  if (kind === 'bc') return String(BigInt(value) / 100n) + ',' + String(BigInt(value) % 100n).padStart(2, '0');
  return value;
}
function readable(kind: FieldKind, value?: string, fallback?: string): string {
  const raw = value || fallback;
  if (!raw) return 'Не задано';
  const text = kind === 'flag' ? (raw === 'true' ? 'Разрешено' : 'Запрещено') :
    kind === 'rate' ? raw.replace('.', ',') + '%' : display(kind, raw);
  return value ? text : text + ' по умолчанию';
}

export function EconomySettingsForm({
  source,
  group,
}: {
  source: ServerSource;
  group: keyof typeof groups;
}): ReactElement {
  const {title, fields} = groups[group];
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState(false);
  const path = '/admin/economy/settings';
  const read = useCallback((signal: AbortSignal): Promise<Policy> =>
    source.api.request<Policy>(path, 'GET', undefined, {signal}), [source]);
  const {data: policy, notice, refresh} = useWalletData(read);
  const {busy, pending, send} = useAdminCommand(source, (result): void => {
    setReview(false);
    if (result.status === 'confirmed') {
      setDraft({});
      setReason('');
      setMessage('Настройки сохранены.');
    } else setMessage('Данные изменились. Сверьте значения и подтвердите заново.');
    refresh();
  });
  const pageStyle = group === 'fees' ? admin.page : styles.page;
  const heading = <>
    <h1>{title}</h1>
    {message && <p role="status">{message}</p>}
  </>;
  if (!policy) return <div className={pageStyle}>{heading}{notice}</div>;
  const values: Record<string, string> = {};
  const clear: string[] = [];
  const changes: ReactElement[] = [];
  const errors: Record<string, string> = {};
  for (const [key, label, kind] of fields) {
    const raw = draft[key];
    if (raw === undefined) continue;
    const v = parseSetting(kind, raw);
    if (v === null) {
      errors[key] = formatError[kind];
      continue;
    }
    if (!v && ['startMinor', 'buyRate', 'sellRate'].includes(key)) {
      errors[key] = key === 'startMinor' ? 'Укажите стартовый баланс.' : 'Укажите комиссию.';
      continue;
    }
    if (key === 'sellRate' && exceedsSaleRate(v)) {
      errors[key] = `Комиссия продажи не может превышать ${maxSaleRatePercent}%.`;
      continue;
    }
    if (v === (policy.values[key] ?? '')) continue;
    if (v) values[key] = v;
    else clear.push(key);
    changes.push(
      <div key={key}>
        <p>{label}</p>
        <strong>
          {readable(kind, policy.values[key], policy.resetValues?.[key])} → {readable(kind, v, policy.resetValues?.[key])}
        </strong>
      </div>,
    );
  }
  if (group === 'limits' && !errors.transferBudgetMinor && !errors.transferPeriodSeconds) {
    const budget = (draft.transferBudgetMinor ?? policy.values.transferBudgetMinor)?.trim();
    const period = (draft.transferPeriodSeconds ?? policy.values.transferPeriodSeconds)?.trim();
    if (budget && !period) errors.transferPeriodSeconds = 'Укажите период переводов.';
    if (period && !budget) errors.transferBudgetMinor = 'Укажите бюджет переводов.';
  }
  const invalid = Object.keys(errors).length > 0;
  async function save(): Promise<void> {
    if (!policy || busy || pending || invalid) return;
    try {
      await send(
        path,
        {values, clear, reason, confirmed: true, expectedRevision: policy.revision},
        'PATCH',
      );
    } catch {
      if (!source.snapshot().pending) setReview(false);
      setMessage(
        source.snapshot().pending
          ? 'Проверьте результат операции.'
          : 'Не удалось обновить настройки. Проверьте ввод и откройте раздел заново.',
      );
    }
  }
  const inputs = fields.map(([key, label, kind]): ReactElement => {
    const value = draft[key] ?? display(kind, policy.values[key]);
    const edit = (v: string): void => {
      setDraft((old) => ({...old, [key]: v}));
      setMessage('');
    };
    const current = readable(kind, policy.values[key], policy.resetValues?.[key]);
    if (kind === 'rate') {
      return (
        <div key={key}>
          <label className={admin.feeRow}>
            <span>
              {label.replace(', %', '')}
              <small className={styles.currentRate}>Сейчас · {current}</small>
            </span>
            <span className={admin.feeInput}>
              <input aria-label={label} aria-invalid={Boolean(errors[key])} inputMode="decimal" value={value}
                placeholder={policy.resetValues?.[key]?.replace('.', ',')} onChange={(e) => edit(e.target.value)} />
              <span>%</span>
            </span>
          </label>
          {errors[key] && <small role="alert" className={admin.error}>{errors[key]}</small>}
        </div>
      );
    }
    return (
      <div key={key}>
        <label className={styles.label}>
          {label}
          {kind === 'flag' ? (
            <select className={styles.row} value={value} onChange={(e) => edit(e.target.value)}>
              <option value="">{readable(kind, '', policy.resetValues?.[key])}</option>
              <option value="true">Разрешено</option>
              <option value="false">Запрещено</option>
            </select>
          ) : (
            <input aria-invalid={Boolean(errors[key])} inputMode="decimal" value={value} placeholder="Не задано" onChange={(e) => edit(e.target.value)} />
          )}
        </label>
        {errors[key] ? <small role="alert" className={styles.error}>{errors[key]}</small> :
          <small className={styles.caption}>Сейчас · {current}</small>}
      </div>
    );
  });
  return (
    <div className={pageStyle}>
      {heading}
      <p className={styles.caption}>Версия {policy.revision} · Вся платформа</p>
      {group === 'start' && (
        <p className={styles.notice}>
          Новая сумма действует со следующего начисления. Ранее выданные BC сохранятся.
        </p>
      )}
      {group === 'issuance' && (
        <p className={styles.notice}>Разрешение не выпускает BC. Для эмиссии потребуется подтверждение.</p>
      )}
      {group === 'fees' && (
        <p className={styles.notice}>
          Комиссии покупки и продажи применяются к новым сделкам.
          При переводе, оплате и выдаче награды комиссия добавляется к сумме получателя.
          Ставка административных начислений сохраняется, но не применяется.
        </p>
      )}
      {group === 'limits' && (
        <p className={styles.notice}>
          Лимит сделки действует на стоимость акций до комиссии. Чтобы снять лимит, очистите поле.
          Бюджет переводов и период задаются вместе. Награды выплачиваются из доступного остатка бота.
        </p>
      )}
      {review && !invalid ? (
        <>
          <Card className={styles.card ?? ''}>
            {changes}
            <p>Причина · {reason}</p>
          </Card>
          <Button disabled={pending} busy={busy} onClick={() => void save()}>
            Подтвердить
          </Button>
          <Button variant="secondary" disabled={pending || busy} onClick={() => setReview(false)}>
            Отмена
          </Button>
        </>
      ) : (
        <>
          {group === 'fees' ? (
            <>
              <div className={`${admin.card} ${admin.feeCard}`}>
                <strong>Торговля акциями</strong>
                {inputs.slice(0, 2)}
              </div>
              <div className={`${admin.card} ${admin.feeCard} ${admin.feeOperations}`}>
                <strong>Другие операции</strong>
                {inputs.slice(2)}
              </div>
            </>
          ) : inputs}
          <label className={styles.label}>
            Причина
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <Button
            disabled={pending || busy || invalid || !changes.length || !reason.trim()}
            onClick={() => {
              setMessage('');
              setReview(true);
            }}
          >
            Проверить изменения
          </Button>
        </>
      )}
    </div>
  );
}
