import {useId, useState} from 'react';
import type {ReactElement} from 'react';
import type {Symbol} from '../../shared/data/contracts';
import type {NewsBot} from '../../shared/data/news-contracts';
import {Sheet, SheetClose} from '../../shared/ui/Sheet';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import styles from './NewsFeed.module.css';

export function BotFilterSheet({bots, selected, onApply, onReset, onClose}: {bots: readonly NewsBot[]; selected: readonly Symbol[]; onApply: (ids: readonly Symbol[]) => void; onReset: () => void; onClose: () => void}): ReactElement {
  const headingId = useId();
  const [query, setQuery] = useState('');
  const ids = selected;
  return <Sheet className={styles.fullSheet ?? ''} headingId={headingId} onClose={onClose} topTitle="BOTX">
    <div className={styles.filterSheet} onAnimationEnd={(event) => {
      if (event.target === event.currentTarget && event.currentTarget.closest('dialog')?.dataset.closing === 'true') onClose();
    }}>
      <h1 id={headingId}>Выбрать ботов</h1>
      <label>Поиск<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Поиск" /></label>
      {bots.filter((bot) => `${bot.name} ${bot.username}`.toLowerCase().includes(query.toLowerCase())).map((bot) =>
        <button key={bot.id} className={styles.botRow} type="button" onClick={() => onApply([bot.id])}>
          <span>{bot.name}<Icon name="chevron-right" /></span><small>{ids.includes(bot.id) ? 'Выбран · ' : ''}{bot.username}</small>
        </button>)}
      <p className={styles.muted}>{ids.length === 1 ? 'Выбран 1 бот' : `Выбрано ботов: ${ids.length}`}</p>
      <div className={styles.primaryActions}>
        <Button onClick={() => onApply(ids)}>Показать публикации</Button>
        <Button variant="secondary" onClick={onReset}>Сбросить выбор</Button>
      </div>
      <SheetClose className={styles.hiddenClose}>Закрыть</SheetClose>
    </div>
  </Sheet>;
}
