import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useBlocker, useNavigate} from 'react-router-dom';
import type {AppDataSource} from '../../shared/data/contracts';
import {validateListingDraft} from '../../shared/data/demo-owner';
import type {BotMetadataInput, OwnerBot} from '../../shared/data/owner-contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {EmptyState} from '../../shared/ui/EmptyState';
import styles from './OwnerBotProfile.module.css';

export function BotMetadataPage({bot, source, backRef}: {bot?: OwnerBot | undefined; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>}): ReactElement {
  const navigate = useNavigate();
  const initial = bot?.publishedMetadata;
  const [input, setInput] = useState<BotMetadataInput | undefined>(initial);
  const [view, setView] = useState<'form' | 'unsaved' | 'pending' | 'error'>(bot?.metadataReview ? 'pending' : 'form');
  const [busy, setBusy] = useState(false);
  useScreenBackDisabled(busy);
  const [direction, setDirection] = useState<'back' | 'forward' | 'none'>('none');
  const show = (next: typeof view, motion: 'back' | 'forward'): void => { setDirection(motion); setView(next); };
  const pending = useRef(false);
  const allowExit = useRef(false);
  const requestId = useRef<string | undefined>(undefined);
  const changed = JSON.stringify(input) !== JSON.stringify(initial);
  const blocker = useBlocker(() => !allowExit.current && (pending.current || view === 'form' && changed));
  useEffect(() => { if (blocker.state === 'blocked') { if (!pending.current) show('unsaved', 'back'); blocker.reset(); } }, [blocker]);
  const goBot = (): void => { if (pending.current) return; allowExit.current = true; void navigate(bot ? `/owner/bots/${encodeURIComponent(bot.botId)}` : '/owner/bots', {state: {transition: view === 'pending' ? 'forward' : 'back'}}); };
  const back = (): void => { if (pending.current) return; if (view === 'form' && changed) show('unsaved', 'back'); else if (view === 'unsaved' || view === 'error') show('form', 'back'); else goBot(); };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const submit = async (): Promise<void> => {
    if (!bot || !input || pending.current) return;
    pending.current = true; setBusy(true); requestId.current ??= crypto.randomUUID();
    try {
      const result = await source.submitBotMetadata(bot.botId, input, bot.metadataRevision ?? 0, requestId.current);
      if (result.ok) show('pending', 'forward'); else show('error', 'forward');
    } catch { show('error', 'forward'); }
    pending.current = false; setBusy(false);
  };
  if (!bot || !input) return <section className={styles.page}><h1>Сведения недоступны</h1><Button onClick={() => void navigate('/owner/bots')}>К моим ботам</Button></section>;
  if (view === 'unsaved') return <section key={view} data-motion={direction} className={styles.animatedPage}><h1>Закрыть редактор?</h1><EmptyState icon="help-circle" title="Есть изменения" description={`Новые сведения ${bot.name} ещё не отправлены на проверку.`}><Button onClick={() => show('form', 'forward')}>Продолжить редактирование</Button><Button variant="secondary" onClick={goBot}>Выйти без сохранения</Button></EmptyState></section>;
  if (view === 'pending') return <section key={view} data-motion={direction} className={`${styles.animatedPage} ${styles.pending}`}><h1>Изменения отправлены</h1><EmptyState icon="check" title="На проверке" description={`Обновлённые сведения ${bot.name} переданы модератору.`}><div className={styles.info}><strong>Текущая карточка доступна</strong><p>До проверки пользователи видят прежнее описание.</p></div><Button onClick={goBot}>К боту</Button></EmptyState></section>;
  if (view === 'error') return <section className={styles.page}><h1>Не удалось отправить</h1><EmptyState icon="x" tone="negative" title="Проверь данные" description="Введённые сведения сохранились в форме."><Button onClick={() => setView('form')}>Вернуться к сведениям</Button></EmptyState></section>;
  const field = (key: keyof BotMetadataInput, label: string): ReactElement => <label className={styles.field}><span>{label}</span>{key === 'description' ? <textarea value={input[key]} onChange={(event) => setInput({...input, [key]: event.target.value})} disabled={busy} /> : key === 'category' ? <select value={input[key]} onChange={(event) => setInput({...input, [key]: event.target.value})} disabled={busy}><option value="">Выбрать</option><option>Игры</option><option>Образование</option><option>Развлечения</option><option>Сервисы</option><option>Другое</option></select> : <input value={input[key]} onChange={(event) => setInput({...input, [key]: event.target.value})} disabled={busy} />}</label>;
  return <section key={view} data-motion={direction} className={styles.animatedPage}><h1>Сведения о боте</h1><div className={styles.fields}>{field('username', 'Telegram username')}{field('name', 'Название')}{field('description', 'Описание')}{field('category', 'Категория')}{field('links', 'Ссылка')}</div><div className={styles.actions}><Button busy={busy} disabled={Object.keys(validateListingDraft(input)).length > 0} onClick={() => void submit()}>Отправить изменения</Button><Button variant="secondary" disabled={busy} onClick={goBot}>Отменить</Button></div></section>;
}
