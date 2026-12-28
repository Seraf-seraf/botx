import {useCallback, useState} from 'react';
import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {WalletRecipient} from '../../shared/data/contracts';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {minorUnits, walletFee} from '../../shared/data/transfers-client';
import type {BotPermission, BotPermissions, PermissionReceipt, TransferAction} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {AmountField, WalletChooser, WalletPair, WalletScreen, useWalletData, useWalletHome, walletError} from './WalletPage';
import styles from './TransferEntry.module.css';
import adminStyles from '../admin/AdminPermissionsPage.module.css';

export const permissionLabels: Record<PermissionReceipt['kind'], string> = {
  permission_grant: 'Разрешение выдано',
  permission_update: 'Лимиты изменены',
  permission_revoke: 'Разрешение отозвано',
  permission_admin_revoke: 'Разрешение отозвано',
};

const failures: Record<string, string> = {
  stale: 'Разрешение изменилось. Проверьте текущие условия.',
  permission_exists: 'Разрешение уже действует.',
  permission_revoked: 'Доступ уже отозван.',
  invalid_limits: 'Лимиты должны быть больше нуля.',
  budget_below_spent: 'Новый бюджет меньше уже потраченной суммы.',
};

function PermissionDetails({permission: p, policy}: {permission: BotPermission; policy?: BotPermissions | undefined}): ReactElement {
  return <Card className={styles.card ?? ''}>
    <strong>@{p.username} · Бот №{p.botId}</strong>
    <WalletPair label="Владелец средств" value={'Игрок №' + p.userId} />
    {p.status && <>
      <WalletPair label="Статус" value={p.status === 'active' ? 'Действует' : 'Отозвано'} />
      <WalletPair label="Версия разрешения" value={p.revision} />
      {policy && <WalletPair label="Комиссия за перевод"
        value={policy.transferEnabled ? policy.transferRate.replace('.', ',') + '%' : 'Переводы отключены'} />}
      <WalletPair label="За один перевод" value={bc(p.perTransferMinor)} />
      <WalletPair label="Общий бюджет" value={bc(p.budgetMinor)} />
      <WalletPair label="Потрачено с комиссией" value={bc(p.spentMinor)} />
      <WalletPair label="Остаток бюджета" value={bc(p.remainingMinor)} />
      <WalletPair label="Обновлено" value={new Date(p.updatedAt).toLocaleString('ru-RU')} />
    </>}
  </Card>;
}

function TransferExample({amount, policy, remaining}: {
  amount: string;
  policy: BotPermissions;
  remaining: bigint | undefined;
}): ReactElement {
  const fee = walletFee(amount, policy.transferRate);
  const total = BigInt(amount) + BigInt(fee);
  return <Card className={styles.card ?? ''}>
    <strong>Пример перевода</strong>
    <WalletPair label="Получателю" value={bc(amount)} />
    <WalletPair label={'Комиссия · ' + policy.transferRate.replace('.', ',') + '%'} value={bc(fee)} />
    <WalletPair label="Из бюджета уйдёт" value={bc(String(total))} />
    {remaining !== undefined && total > remaining &&
      <p className={styles.caption}>На такой перевод бюджета не хватит. Уменьшите сумму или увеличьте бюджет.</p>}
  </Card>;
}

export function PermissionResult({receipt, done}: {receipt: PermissionReceipt; done: () => void}): ReactElement {
  return <>
    {receipt.status === 'confirmed' ? <h1>{permissionLabels[receipt.kind]}</h1> : <>
      <h1>Изменения не внесены</h1>
      <p role="alert">{failures[receipt.code ?? ''] ?? 'Обновите список разрешений.'}</p>
    </>}
    <PermissionDetails permission={receipt.permission} />
    <Button onClick={done}>К разрешениям</Button>
  </>;
}

type Step = 'list' | 'choose' | 'details' | 'edit' | 'confirm' | 'revoke';

function amountText(minor: string): string {
  const value = BigInt(minor);
  return String(value / 100n) + ',' + String(value % 100n).padStart(2, '0');
}

export function TransferPermissionsPage({source, audit}: {
  source: ServerSource;
  audit?: (permission: BotPermission) => ReactElement;
}): ReactElement {
  const navigate = useNavigate();
  const admin = Boolean(audit);
  const walletHome = useWalletHome();
  const busy = Boolean(source.snapshot().transferBusy);
  const pending = source.transfers.unresolved && !busy;
  const [cursor, setCursor] = useState('');
  const [step, setStep] = useState<Step>('list');
  const [current, setCurrent] = useState<BotPermission>();
  const [bot, setBot] = useState<WalletRecipient>();
  const [budget, setBudget] = useState('');
  const [limit, setLimit] = useState('');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<PermissionReceipt>();
  const [error, setError] = useState('');
  const read = useCallback((signal: AbortSignal): Promise<BotPermissions> =>
    source.transfers.permissions(admin, cursor, signal), [source, admin, cursor]);
  const {data, notice, refresh} = useWalletData(read);
  const granting = current?.status !== 'active';
  const perTransferMinor = minorUnits(limit);
  const budgetMinor = minorUnits(budget);
  const belowSpent = !granting && !!budgetMinor && BigInt(budgetMinor) < BigInt(current.spentMinor);
  const remaining = budgetMinor ? BigInt(budgetMinor) - (granting ? 0n : BigInt(current.spentMinor)) : undefined;
  const restrictions = <>
    {data && !data.transferEnabled && <p role="status">Переводы на платформе временно отключены.</p>}
    {remaining === 0n && <div role="status" className={styles.notice}>
      <strong>Бюджет исчерпан</strong>
      <span>Чтобы бот мог переводить BC, увеличьте общий бюджет.</span>
    </div>}
  </>;
  const list = (): void => {
    setStep('list');
    setResult(undefined);
    setError('');
    setCurrent(undefined);
    setBot(undefined);
    setReason('');
    refresh();
  };
  const back = (): void => {
    if (busy) return;
    setError('');
    if (result) list();
    else if (step === 'list') void navigate(admin ? '/admin' : walletHome);
    else if (step === 'confirm') setStep('edit');
    else if (step === 'edit' || step === 'revoke') setStep(current ? 'details' : 'choose');
    else list();
  };
  const edit = (p?: BotPermission): void => {
    setLimit(p ? amountText(p.perTransferMinor) : '');
    setBudget(p ? amountText(p.budgetMinor) : '');
    setStep('edit');
  };
  const open = (p: BotPermission): void => {
    setBot({kind: 'bot', id: p.botId, username: p.username});
    setCurrent(p);
    setStep('details');
  };
  const submit = async (action: TransferAction): Promise<void> => {
    if (busy) return;
    setError('');
    try {
      const completed = await source.transfer(action);
      if ('permission' in completed) setResult(completed);
    } catch (failure: unknown) {
      setError(walletError(failure));
    }
  };

  let content: ReactElement;
  if (result) content = <PermissionResult receipt={result} done={list} />;
  else if (step === 'revoke' && current) content = <>
    <h1>Отозвать разрешение</h1>
    <PermissionDetails permission={current} />
    <div className={styles.notice}>После отзыва бот больше не сможет переводить BC с этого кошелька.</div>
    {admin && <label className={adminStyles.label}>Причина
      <textarea value={reason} onChange={(event): void => setReason(event.target.value)} />
    </label>}
    <Button disabled={admin && !reason.trim()} busy={busy} onClick={(): void => {
      const expectedRevision = current.revision;
      void submit(admin ? {kind: 'permission_admin_revoke', id: current.id, expectedRevision, reason: reason.trim()} :
        {kind: 'permission_revoke', botId: current.botId, expectedRevision});
    }}>Подтвердить отзыв</Button>
  </>;
  else if (step === 'details' && current) content = <>
    <h1>Разрешение на переводы</h1>
    <PermissionDetails permission={current} policy={data} />
    {!admin && !pending && <Button onClick={(): void => edit(current)}>
      {granting ? 'Выдать заново' : 'Изменить лимиты'}
    </Button>}
    {!granting && <Button variant="secondary" onClick={(): void => setStep('revoke')}>Отозвать</Button>}
    {audit?.(current)}
  </>;
  else if (!admin && step === 'choose') content = <>
    <h1>Выберите бота</h1>
    <WalletChooser source={source} kind="bot" select={(choice: WalletRecipient): void => {
      const existing = data?.items.find((p: BotPermission): boolean => p.botId === choice.id);
      if (existing) open(existing);
      else {
        setBot(choice);
        edit();
      }
    }} />
  </>;
  else if (!admin && step === 'edit' && bot) content = <>
    <h1>{granting ? 'Разрешить переводы' : 'Изменить лимиты'}</h1>
    <strong>@{bot.username} · Бот №{bot.id}</strong>
    <p className={styles.caption}>Разрешение действует для переводов с личного кошелька без отдельного подтверждения каждого перевода.</p>
    <AmountField label="За один перевод" value={limit} change={setLimit} />
    <AmountField label="Общий бюджет" value={budget} change={setBudget} />
    <p className={styles.caption}>Лимит разового перевода относится к сумме получателю. Комиссия входит в общий бюджет. Он не пополняется автоматически.</p>
    {restrictions}
    {data?.transferEnabled && perTransferMinor && (remaining === undefined || remaining > 0n) &&
      <TransferExample amount={perTransferMinor} policy={data} remaining={remaining} />}
    {!granting && <WalletPair label="Уже потрачено" value={bc(current.spentMinor)} />}
    {belowSpent && <p role="alert">{failures.budget_below_spent}</p>}
    {(budget && !budgetMinor || limit && !perTransferMinor) && <p role="alert">Укажите положительные суммы до сотых BC.</p>}
    <Button disabled={!budgetMinor || !perTransferMinor || belowSpent} onClick={(): void => setStep('confirm')}>Продолжить</Button>
  </>;
  else if (!admin && step === 'confirm' && bot && budgetMinor && perTransferMinor) content = <>
    <h1>{granting ? 'Подтвердите выдачу разрешения' : 'Проверьте новые лимиты'}</h1>
    <Card className={styles.card ?? ''}>
      <strong>@{bot.username} · Бот №{bot.id}</strong>
      <WalletPair label="За один перевод" value={bc(perTransferMinor)} />
      <WalletPair label="Общий бюджет с комиссией" value={bc(budgetMinor)} />
      {!granting && remaining !== undefined && <WalletPair label="Останется в бюджете" value={bc(String(remaining))} />}
    </Card>
    {restrictions}
    <p className={styles.notice}>Переводы бота в пределах лимитов не требуют вашего подтверждения.
      Комиссия рассчитывается по ставке на момент перевода.</p>
    <p className={styles.caption}>Оплату услуг вы подтверждаете отдельно.</p>
    <Button busy={busy} onClick={(): void => {
      void submit({kind: granting ? 'permission_grant' : 'permission_update', botId: bot.id,
        expectedRevision: current?.revision ?? '0', budgetMinor, perTransferMinor});
    }}>{granting ? 'Подтвердить выдачу' : 'Подтвердить изменение'}</Button>
  </>;
  else content = <>
    <h1>Разрешения ботам</h1>
    {notice}
    {data && <>
      <p className={styles.caption}>Действуют · {data.active} · Всего · {data.total}</p>
      {!data.items.length && <p>Разрешений пока нет</p>}
      {data.items.map((p: BotPermission): ReactElement =>
        <button type="button" className={styles.row} key={p.id} onClick={(): void => open(p)}>
          <span>@{p.username} · Бот №{p.botId}<Icon name="chevron-right" /></span>
          {admin && <span>Игрок №{p.userId}</span>}
          <span className={styles.caption}>{p.status === 'active' ? 'Остаток · ' + bc(p.remainingMinor) : 'Отозвано'}</span>
        </button>)}
      {data.nextCursor && <Button variant="secondary" onClick={(): void => setCursor(data.nextCursor ?? '')}>Следующая страница</Button>}
      {cursor && <Button variant="secondary" onClick={(): void => setCursor('')}>В начало списка</Button>}
      {!admin && !pending && <Button onClick={(): void => setStep('choose')}>Выдать разрешение</Button>}
      {pending && <>
        <p>Пока результат предыдущей команды неизвестен, разрешения можно просматривать и отзывать.</p>
        <Button onClick={(): void => source.showTransferRecovery(true)}>Проверить статус</Button>
      </>}
      <Button variant="secondary" onClick={refresh}>Обновить</Button>
    </>}
  </>;
  return <WalletScreen busy={busy} back={back}>
    {content}
    {error && <p role="alert">{error}</p>}
    {(step === 'revoke' || step === 'confirm') && !result && <Button variant="secondary" disabled={busy} onClick={back}>Отменить</Button>}
  </WalletScreen>;
}
