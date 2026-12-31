import {botDividendSettingsPath} from '../../shared/data/dividends-client';
import type {BotDividendSettings} from '../../shared/data/dividends-client';
import {useCallback, useEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {DividendStart} from '../dividends/DividendViews';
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

interface SettingsProps {
  source: ServerSource;
  group: keyof typeof groups;
  botId?: string;
}

type FormSettings = Policy & Partial<Pick<BotDividendSettings, 'username' | 'current' | 'effectiveDay' | 'defaultRevision'>>;

export function EconomySettingsForm(props: SettingsProps): ReactElement {
  const {group, botId} = props;
  if (botId !== undefined && (group !== 'dividends' || !positiveInt64(botId))) {
    return <p role="alert">Бот недоступен.</p>;
  }
  return <SettingsForm key={group + ':' + (botId ?? '')} {...props} />;
}

function SettingsForm({source, group, botId}: SettingsProps): ReactElement {
  const {title, fields} = groups[group];
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState(false);
  const path = botId === undefined ? '/admin/economy/settings' : botDividendSettingsPath(botId);
  const read = useCallback(async (signal: AbortSignal): Promise<FormSettings> => {
    if (botId !== undefined) return source.dividends.botSettings(botId, signal);
    const policy = await source.api.request<Policy>(path, 'GET', undefined, {signal});
    if (group !== 'dividends') return policy;
    const {current, next} = await source.dividends.report('', signal);
    return {...policy, current, effectiveDay: next.day};
  }, [source, group, botId, path]);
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
  const currentPolicy = policy?.current;
  const effectiveDay = policy?.effectiveDay;
  const pendingAtOpen = useRef(group === 'dividends' && pending);
  const checkedDay = useRef<string | undefined>(undefined);
  useEffect((): (() => void) | undefined => {
    if (busy || pending) return;
    // A previous instance of the form can finish its request after we read
    // the settings. Reload without treating its result as our own edit.
    if (pendingAtOpen.current) {
      pendingAtOpen.current = false;
      refresh();
      return;
    }
    if (!effectiveDay) return;
    const untilMidnightMs = Date.parse(effectiveDay) - Date.now();
    if (untilMidnightMs <= 0) {
      // A response can cross midnight. Only retry once per server date
      // in case the device clock is ahead.
      if (checkedDay.current !== effectiveDay) {
        checkedDay.current = effectiveDay;
        setReview(false);
        refresh();
      }
      return;
    }
    const timer = window.setTimeout((): void => {
      checkedDay.current = effectiveDay;
      setReview(false);
      setMessage('Наступили новые сутки. Проверьте дату и подтвердите изменения заново.');
      refresh();
    }, untilMidnightMs);
    return (): void => window.clearTimeout(timer);
  }, [effectiveDay, busy, pending, refresh]);
  const dividendTitle = botId === undefined ? 'Дивиденды по умолчанию' :
    policy ? 'Дивиденды @' + policy.username : 'Дивиденды бота';
  const heading = <>
    <h1 className={group === 'dividends' ? styles.dividendTitle : undefined}>
      {group === 'dividends' ? dividendTitle : group === 'issuance' ? 'Выпуск BC' : title}
    </h1>
    {message && <p role="status">{message}</p>}
  </>;
  if (!policy) return <div className={styles.page}>{heading}{notice}</div>;
  const values: Record<string, string> = {};
  const clear: string[] = [];
  const changes: ReactElement[] = [];
  const errors: Record<string, string> = {};
  const flagLabels = group === 'dividends' ? {on: 'Включено', off: 'Выключено'} :
    {on: 'Разрешено', off: 'Запрещено'};
  function readable(kind: FieldKind, value?: string, fallback?: string): string {
    const raw = value || fallback;
    if (!raw) return 'Не задано';
    const text = kind === 'flag' ? (raw === 'true' ? flagLabels.on : flagLabels.off) :
      kind === 'rate' ? raw.replace('.', ',') + '%' : display(kind, raw);
    return value ? text : text + ' по умолчанию';
  }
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
          ...(effectiveDay ? {expectedDividendDay: effectiveDay} : {}),
          ...(botId !== undefined ? {expectedDefaultRevision: policy.defaultRevision} : {})},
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
    const baseline = group === 'dividends' ? '' : 'Сейчас · ' + readable(kind, policy.values[key], policy.resetValues?.[key]);
    const changed = value !== display(kind, policy.values[key]);
    if (kind === 'rate') {
      return (
        <label key={key}>
          <span>
            {label.replace(', %', '')}
            {errors[key] ? <small role="alert" className={`${styles.currentRate} ${styles.error}`}>{errors[key]}</small> :
              baseline && (changed || !policy.values[key]) && <small className={styles.currentRate}>{baseline}</small>}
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
              <option value="true">{flagLabels.on}</option>
              <option value="false">{flagLabels.off}</option>
            </select>
          ) : (
            <input aria-invalid={Boolean(errors[key])} inputMode="decimal" value={value} placeholder="Не задано" onChange={(e) => edit(e.target.value)} />
          )}
        </label>
        {errors[key] ? <small role="alert" className={styles.error}>{errors[key]}</small> :
          baseline && changed && <small className={styles.caption}>{baseline}</small>}
      </div>
    );
  });
  return (
    <div className={styles.page}>
      {heading}
      {currentPolicy && effectiveDay && <div className={styles.dividendSummary}>
        <p className={styles.caption}>
          Дивиденды списываются из кошелька бота. Если средств не хватит, задержатся только его выплаты.
        </p>
        <p className={styles.caption}>
          {currentPolicy.enabled ? <>
            Сейчас начисление включено. База {readable('rate', currentPolicy.baseRate)},
            бонус до {readable('rate', currentPolicy.maxBonusRate)}, доля издержек {readable('rate', currentPolicy.costShareRate)}.
          </> : 'Сейчас начисление отключено.'}
        </p>
        <strong>Настройки с <DividendStart day={effectiveDay} /></strong>
      </div>}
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
              <p className={styles.caption}>{botId ?
                'Очистите поле, чтобы вернуть общую ставку.' :
                'Очистите поле, чтобы вернуть исходную ставку.'}</p>
            </section>
            {botId && fields.some(([key]) => draft[key] ?? policy.values[key]) &&
              <Button variant="secondary" disabled={busy || pending} onClick={(): void => {
                setDraft(Object.fromEntries(fields.map(([key]) => [key, ''])));
                setMessage('');
              }}>Вернуть общие настройки</Button>}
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
