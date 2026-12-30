import {useEffect, useRef, useState} from 'react';
import type {ReactElement, RefObject} from 'react';
import {useNavigate} from 'react-router-dom';
import {bc} from '../../shared/data/economy-client';
import {listingMessage} from '../../shared/data/listing-client';
import {reasonLengthError} from '../../shared/data/content-validation';
import {botUsernameError, eventLabels, positiveId, statusLabels, verificationLabels} from '../../shared/data/listing-contracts';
import type {AdminDecision, AdminListingActions, ListingRecord, ListingTerms} from '../../shared/data/listing-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import styles from './Admin.module.css';

function row(label: string, value: string): ReactElement {
  return <div className={styles.row}><span>{label}</span><span>{value}</span></div>;
}

export function MarketRows({terms}: {terms: ListingTerms}): ReactElement {
  return (
    <>
      {row('Тикер', terms.ticker)}
      {row('Базовая цена', bc(terms.basePriceMinor))}
      {row('Выпуск', BigInt(terms.issuedQuantity).toLocaleString('ru-RU') + ' шт.')}
      {terms.reserveQuantity && row('В резерве', BigInt(terms.reserveQuantity).toLocaleString('ru-RU') + ' шт.')}
      {row('Базовая капитализация', bc(terms.baseCapitalizationMinor))}
    </>
  );
}

export function ListingFacts({record}: {record: ListingRecord}): ReactElement {
  const {draft} = record;
  return (
    <Card className={styles.card ?? ''}>
      <strong>Заявка №{record.id}</strong>
      {row('Владелец', '№' + record.ownerId)}
      {row('Категория', draft.category)}
      {draft.links && row('Ссылка', draft.links)}
      {record.botId && row('ID в BOTX', record.botId)}
      {record.telegramBotId && row('Telegram ID бота', record.telegramBotId)}
      {draft.contact && row('Контакт', draft.contact)}
      <p>{draft.description}</p>
      {draft.verificationComment && <p>{draft.verificationComment}</p>}
    </Card>
  );
}

export function ListingHistory({record}: {record: ListingRecord}): ReactElement {
  return (
    <details className={styles.history}>
      <summary>История действий</summary>
      {record.events?.map((event) => (
        <Card key={event.id} className={styles.card ?? ''}>
          <strong>{eventLabels[event.kind] ?? event.kind}</strong>
          <time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString('ru-RU', {timeZone: 'UTC'})} UTC</time>
          {row('Исполнитель', '№' + event.actorId + ' · ' + event.roles?.join(', '))}
          {row('Версия', event.revision)}
          {row('Заявка', [event.previousStatus && statusLabels[event.previousStatus], statusLabels[event.status]].filter(Boolean).join(' → '))}
          {row('Управление', [event.previousVerification && verificationLabels[event.previousVerification], verificationLabels[event.verification]].filter(Boolean).join(' → '))}
          {event.reason && <p>{event.reason}</p>}
          {event.parameters?.telegramBotId && row('Telegram ID бота', event.parameters.telegramBotId)}
          {event.parameters?.botId && row('ID в BOTX', event.parameters.botId)}
          {event.parameters?.username && row('Username', '@' + event.parameters.username)}
          {event.parameters?.market && (
            <>
              {row('ID рынка', event.parameters.market.id)}
              <MarketRows terms={event.parameters.market} />
            </>
          )}
          {event.requestId && <p>Запрос {event.requestId}</p>}
        </Card>
      ))}
    </details>
  );
}

interface Props extends AdminListingActions {
  backRef: RefObject<(() => void) | undefined>;
}

export function ListingVerificationReview({record, send, reload, backRef}: Props): ReactElement {
  const navigate = useNavigate();
  const [id, setId] = useState('');
  const [username, setUsername] = useState('');
  const [reason, setReason] = useState('');
  const [decision, setDecision] = useState<AdminDecision>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const canonical = username.trim().replace(/^@/, '');
  const usernameError = botUsernameError(username) ??
    (canonical.toLowerCase() !== record.draft.username ? 'Username не совпадает с заявкой.' : undefined);
  const validId = positiveId(id.trim());
  const valid = validId && !usernameError;
  const note = reason.trim();
  const reasonError = reasonLengthError(note);
  const hasReason = Boolean(note) && !reasonError;
  useScreenBackDisabled(busy);
  useEffect(() => {
    backRef.current = () => {
      if (pending.current) return;
      if (decision) { setDecision(undefined); setError(''); }
      else void navigate('/admin/listings');
    };
    return () => { backRef.current = undefined; };
  }, [backRef, decision, navigate]);

  const confirm = async (): Promise<void> => {
    if (pending.current || !decision) return;
    pending.current = true;
    setBusy(true);
    try {
      await send(decision, crypto.randomUUID());
    } catch (failure) {
      setError(listingMessage(failure));
      pending.current = false;
      setBusy(false);
    }
  };
  if (decision) return (
    <section className={styles.page}>
      <header>
        <h1>{decision.decision === 'verified' ? 'Подтвердить управление' : 'Отказать в подтверждении'}</h1>
        <p>{record.draft.name} · @{record.draft.username}</p>
      </header>
      <Card className={styles.card ?? ''}>
        {decision.decision === 'verified' && row('Telegram ID бота', decision.telegramBotId)}
        <strong>{decision.decision === 'verified' ? 'Служебная заметка' : 'Причину увидит владелец'}</strong>
        <p>{note}</p>
      </Card>
      {error && <p role="alert">{error}</p>}
      {error ? <Button onClick={reload}>Обновить заявку</Button> :
        <Button busy={busy} onClick={() => void confirm()}>Сохранить результат</Button>}
      <Button variant="secondary" disabled={busy} onClick={() => backRef.current?.()}>Назад к проверке</Button>
    </section>
  );
  return (
    <section className={styles.page}>
      <header><h1>Проверка управления</h1><p>{record.draft.name} · @{record.draft.username}</p></header>
      <ListingFacts record={record} />
      <p>Свяжитесь с владельцем в личных сообщениях Telegram и проверьте управление ботом. Не сохраняйте переписку или токены.</p>
      <label>Telegram ID бота<input inputMode="numeric" aria-invalid={Boolean(id && !validId)} value={id} onChange={(event) => setId(event.target.value)} /></label>
      {id && !validId && <span role="alert" className={styles.error}>Укажите числовой ID бота.</span>}
      <label>Фактический username<input aria-invalid={Boolean(username && usernameError)} value={username} onChange={(event) => setUsername(event.target.value)} /></label>
      {username && usernameError && <span role="alert" className={styles.error}>{usernameError}</span>}
      <label>Причина или служебная заметка<textarea aria-invalid={Boolean(reasonError)} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      {reasonError && <span role="alert" className={styles.error}>{reasonError}</span>}
      {!valid && (id || username) && <p>Для подтверждения нужны ID и username бота. Для отказа достаточно причины.</p>}
      <Button disabled={!valid || !hasReason} onClick={() => setDecision({
        decision: 'verified', telegramBotId: id.trim(), username: canonical.toLowerCase(), reason: note,
      })}>Подтвердить управление</Button>
      <Button variant="secondary" disabled={!hasReason} onClick={() => setDecision({decision: 'failed', reason: note})}>
        Отказать в подтверждении
      </Button>
      <ListingHistory record={record} />
    </section>
  );
}
