import type {DividendReport} from '../../shared/data/dividends-client';
import {useCallback, useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {period} from '../dividends/DividendViews';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {useWalletData} from '../wallet/WalletPage';
import {useAdminCommand} from './useAdminCommand';
import type {ServerSource} from '../../shared/data/server-source';
import type {Policy} from '../../shared/data/economy-client';
import {count, positiveInt64} from '../../shared/data/wire-values';
import styles from './AdminInitialBalancePage.module.css';
import {AdminInitialBalancePageFields} from './AdminInitialBalancePage';
import {FeesPageFields} from './FeesPage';
import {AdminGlobalLimitsPageFields} from './AdminGlobalLimitsPage';
import {AdminExchangeSettingsPageFields} from './AdminExchangeSettingsPage';

export const groups = {
  dividends: {
    title: 'Дивиденды',
    path: 'settings/dividends',
    fields: [
      ['dividendEnabled', 'Начисление дивидендов', 'flag'],
      ['dividendBaseRate', 'Базовая ставка, %', 'rate'],
      ['dividendMaxBonusRate', 'Максимальный бонус, %', 'rate'],
      ['dividendCostShareRate', 'Доля издержек на бонус, %', 'rate'],
    ] as const,
  },
  start: {title: 'Стартовый баланс', path: 'economy/initial-balance', fields: AdminInitialBalancePageFields},
  fees: {title: 'Комиссии', path: 'fees', fields: FeesPageFields},
  limits: {
    title: 'Лимиты и бюджеты',
    path: 'settings/limits',
    fields: AdminGlobalLimitsPageFields,
  },
  issuance: {title: 'Разрешения на выпуск BC', path: 'settings/issuance', fields: AdminExchangeSettingsPageFields},
};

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
  const read = useCallback(async (signal: AbortSignal): Promise<Policy & {dividends?: Pick<DividendReport, 'current' | 'next'>}> => {
    const policy = await source.api.request<Policy>(path, 'GET', undefined, {signal});
    if (group !== 'dividends') return policy;
    const {current, next} = await source.dividends.report('', signal);
    return {...policy, dividends: {current, next}};
  }, [source, group]);
  const {data: policy, notice, refresh} = useWalletData(read);
  const {busy, pending, send} = useAdminCommand(source, (result): void => {
    setReview(false);
    if (result.status === 'confirmed') {
      setDraft({});
      setReason('');
      setMessage(group === 'dividends' ? 'Настройки сохранены. Ревизия ' + result.revision + '.' : 'Настройки сохранены.');
    } else setMessage('Данные изменились. Сверьте значения и подтвердите заново.');
    refresh();
  });
  const currentPolicy = policy?.dividends?.current;
  const effectiveDay = policy?.dividends?.next.day;
  useEffect((): (() => void) | undefined => {
    if (!effectiveDay || busy || pending) return;
    const untilMidnightMs = Date.parse(effectiveDay) - Date.now();
    // The server also checks the reviewed date under the settings lock,
    // including after a suspended WebView or a client clock change.
    if (untilMidnightMs <= 0) return;
    const timer = window.setTimeout((): void => {
      setReview(false);
      setMessage('Наступили новые сутки. Проверьте дату и подтвердите изменения заново.');
      refresh();
    }, untilMidnightMs);
    return (): void => window.clearTimeout(timer);
  }, [effectiveDay, busy, pending, refresh]);
  const heading = <>
    <h1>{group === 'issuance' ? 'Выпуск BC' : title}</h1>
    {message && <p role="status">{message}</p>}
  </>;
  if (!policy) return <div className={styles.page}>{heading}{notice}</div>;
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
    if (group === 'dividends' && kind === 'rate' && v && exceedsSaleRate(v)) {
      errors[key] = 'Укажите ставку от 0 до 100%.';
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
        {values, clear, reason, confirmed: true, expectedRevision: policy.revision,
          ...(effectiveDay ? {expectedDividendDay: effectiveDay} : {})},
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
    const baseline = (effectiveDay ? 'В плане' : 'Сейчас') + ' · ' + current;
    const changed = value !== display(kind, policy.values[key]);
    if (kind === 'rate') {
      return (
        <label key={key}>
          <span>
            {label.replace(', %', '')}
            {errors[key] ? <small role="alert" className={`${styles.currentRate} ${styles.error}`}>{errors[key]}</small> :
              (changed || !policy.values[key]) && <small className={styles.currentRate}>{baseline}</small>}
          </span>
          <span className={styles.rateField}>
            <input aria-label={label} aria-invalid={Boolean(errors[key])} inputMode="decimal" value={value}
              placeholder={policy.resetValues?.[key]?.replace('.', ',')} onChange={(e) => edit(e.target.value)} />
            <span>%</span>
          </span>
        </label>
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
          changed && <small className={styles.caption}>{baseline}</small>}
      </div>
    );
  });
  return (
    <div className={styles.page}>
      {heading}
      {currentPolicy && effectiveDay && <>
        <p className={styles.caption}>
          Сегодня · {currentPolicy.enabled ? 'Начисление включено' : 'Начисление отключено'}<br />
          База {readable('rate', currentPolicy.baseRate)} · Бонус до {readable('rate', currentPolicy.maxBonusRate)} · Доля издержек {readable('rate', currentPolicy.costShareRate)}
        </p>
        <p>План на {period(effectiveDay)} с 00:00</p>
        {!review && <p className={styles.caption}>Чтобы вернуть исходную ставку, очистите поле.</p>}
      </>}
      {group === 'start' && <p className={styles.caption}>Новая сумма действует со следующего начисления.</p>}
      {group === 'issuance' && <p className={styles.caption}>Каждый выпуск BC нужно подтвердить отдельно.</p>}
      {group === 'fees' && <p className={styles.caption}>Комиссии покупки и продажи применяются к новым сделкам.</p>}
      {group === 'limits' && <p className={styles.caption}>
        Лимит сделки действует на стоимость акций до комиссии. Чтобы снять лимит, очистите поле.
        Бюджет переводов и период задаются вместе.
      </p>}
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
          {group === 'dividends' ? <>
            {inputs[0]}
            <section className={styles.fees}>
              {inputs.slice(1)}
            </section>
          </> : group === 'fees' ? (
            <>
              <section className={styles.fees}>
                <h2>Торговля акциями</h2>
                {inputs.slice(0, 2)}
              </section>
              <section className={styles.fees}>
                <h2>Другие операции</h2>
                <p className={styles.caption}>При переводе, оплате и выдаче награды комиссия добавляется к сумме получателя.</p>
                {inputs.slice(2)}
                <p className={styles.caption}>Ставка административных начислений сохраняется, но не применяется.</p>
              </section>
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
