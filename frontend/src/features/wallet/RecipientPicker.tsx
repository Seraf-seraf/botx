import {useEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import type {AppDataSource} from '../../shared/data/contracts';
import type {Recipient} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import styles from './TransferEntry.module.css';

export function RecipientPicker({source, query, onQuery, onSelect}: {source: AppDataSource; query: string; onQuery: (query: string) => void; onSelect: (recipient: Recipient) => void}): ReactElement {
  const [results, setResults] = useState<{query: string; recipients: readonly Recipient[]} | null>(null);
  const [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { let active = true; void source.findTransferRecipients(query).then((result) => { if (!active) return; setError(!result.ok); setResults({query, recipients: result.ok ? result.recipients : []}); }).catch(() => { if (active) { setError(true); setResults({query, recipients: []}); } }); return () => { active = false; }; }, [source, query]);
  return <div className={styles.page}>
    <h1>Кому перевести?</h1>
    <label className={styles.field}>Username или ID<span className={styles.inputWrap}><input ref={input} value={query} onChange={(event) => onQuery(event.target.value)} autoComplete="off" /></span></label>
    {error ? <p role="alert" className={styles.error}>Не удалось найти получателя. Попробуйте ещё раз.</p> : results?.query !== query ? <p className={styles.caption}>Поиск…</p> : results.recipients.length ? <>
      {results.recipients.map((recipient) => <button key={recipient.id} type="button" className={styles.row} onClick={() => onSelect(recipient)}><span>{recipient.label}<Icon name="chevron-right" /></span><span className={styles.caption}>{recipient.username} · {recipient.kind === 'user' ? 'Пользователь' : 'Бот'}</span></button>)}
      <p className={styles.caption}>Перед отправкой проверь имя и username получателя.</p>
    </> : <><div className={styles.center}><span className={styles.symbol}><Icon name="briefcase" size={28} /></span><h2>Получатель не найден</h2><p className={styles.caption}>Проверь username или попроси получателя открыть BOTX.</p></div><Button onClick={() => input.current?.focus()}>Изменить поиск</Button></>}
  </div>;
}
