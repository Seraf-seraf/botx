import {useEffect, useState, useSyncExternalStore} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import type {ServerSource} from '../../shared/data/server-source';
import type {Policy} from '../../shared/data/economy-client';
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
export function parseSetting(kind: FieldKind, raw: string): string | null {
  const value = raw.trim().replace(',', '.');
  if (!value) return '';
  if (kind === 'flag') return ['true', 'false'].includes(value) ? value : null;
  if (kind === 'seconds') return /^[1-9]\d*$/.test(value) ? value : null;
  if (kind === 'rate') return /^\d+(\.\d+)?$/.test(value) ? value : null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return String(BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0')));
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
  const [policy, setPolicy] = useState<Policy>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState(false);
  const {busy, pending} = useSyncExternalStore(source.subscribe, source.snapshot);
  const path = '/admin/economy/settings';
  useEffect(() => {
    let alive = true;
    void source.api
      .request<Policy>(path)
      .then((value) => {
        if (alive) setPolicy(value);
      })
      .catch(() => {
        if (alive) setMessage('Не удалось получить настройки.');
      });
    return () => {
      alive = false;
    };
  }, [source]);
  if (!policy) return <p>{message || 'Получаем настройки…'}</p>;
  const values: Record<string, string> = {};
  const clear: string[] = [];
  const changes: ReactElement[] = [];
  let invalid = false;
  for (const [key, label, kind] of fields) {
    const raw = draft[key];
    if (raw === undefined) continue;
    const v = parseSetting(kind, raw);
    if (v === null || (!v && ['startMinor', 'buyRate', 'sellRate'].includes(key))) {
      invalid = true;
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
  async function save(): Promise<void> {
    if (!policy || busy || pending) return;
    try {
      const result = await source.command(
        path,
        {values, clear, reason, confirmed: true, expectedRevision: policy.revision},
        'PATCH',
      );
      setReview(false);
      setPolicy(undefined);
      const current = await source.api.request<Policy>(path);
      setPolicy(current);
      if (result.status === 'confirmed') {
        setDraft({});
        setReason('');
        setMessage('Настройки сохранены.');
      } else setMessage('Данные изменились. Сверьте значения и подтвердите заново.');
    } catch {
      setReview(false);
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
        <label key={key} className={admin.feeRow}>
          <span>
            {label.replace(', %', '')}
            <small className={styles.currentRate}>Сейчас · {current}</small>
          </span>
          <span className={admin.feeInput}>
            <input aria-label={label} inputMode="decimal" value={value}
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
            <input inputMode="decimal" value={value} placeholder="Не задано" onChange={(e) => edit(e.target.value)} />
          )}
        </label>
        <small className={styles.caption}>Сейчас · {current}</small>
      </div>
    );
  });
  return (
    <div className={group === 'fees' ? admin.page : styles.page}>
      <h1>{title}</h1>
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
      {message && <p role="status">{message}</p>}
      {review ? (
        <>
          <Card className={styles.card ?? ''}>
            {changes}
            <p>Причина · {reason}</p>
          </Card>
          <Button disabled={pending} busy={busy} onClick={() => void save()}>
            Подтвердить
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setReview(false)}>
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
          {invalid && <p role="alert">Проверьте формат значений</p>}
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
