import {useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {useBlocker, useNavigate} from 'react-router-dom';
import type {EditorialClient} from '../../shared/data/editorial-client';
import {reasonLengthError} from '../../shared/data/content-validation';
import type {NewsAction} from '../../shared/data/news-client';
import type {PublicationDraft} from '../../shared/data/news-contracts';
import {AppShell} from '../../shared/ui/AppShell';
import {Button} from '../../shared/ui/Button';
import {canSubmit, PublicationFields} from '../news/PublicationEditorPage';
import {ArticleText} from '../news/PublicationPage';
import styles from './AdminPublicationModerationPage.module.css';

const list = '/admin/publications/botx';

export function SystemNewsEditor({client, action, feedback}: {
  client: EditorialClient; action: NewsAction; feedback: ReactElement | null;
}): ReactElement {
  const navigate = useNavigate();
  const [draft, setDraft] = useState<PublicationDraft>({title: '', body: '', category: 'update'});
  const [preview, setPreview] = useState(false);
  const [reason, setReason] = useState('');
  const reasonError = reasonLengthError(reason);
  const published = useRef(false);
  const changed = Boolean(draft.title || draft.body || draft.version || draft.details || draft.link || reason);
  const blocker = useBlocker((): boolean => !published.current && (action.busy || changed));
  const back = (): void => {
    if (blocker.state === 'blocked') blocker.reset();
    else if (preview) setPreview(false);
    else void navigate(list);
  };
  const publish = (): void => {
    action.run(() => client.publish(draft, reason.trim()), (result): void => {
      published.current = true;
      void navigate(list, {replace: true, state: {published: result.publication?.publicationId}});
    });
  };
  return <AppShell title="Новости BOTX" onBack={back} backDisabled={action.busy}>
    <section key={String(preview)} className={styles.page} style={{overflowWrap: 'anywhere'}}>
      {blocker.state === 'blocked' && !action.busy ? <>
        <h1>Выйти без сохранения?</h1>
        <Button onClick={blocker.reset}>Продолжить редактирование</Button>
        <Button variant="secondary" onClick={blocker.proceed}>Выйти без сохранения</Button>
      </> : preview ? <>
        <h1>Предпросмотр</h1>
        <p className={styles.caption}>Команда BOTX</p>
        <div className={styles.info}>
          <strong>{draft.title}</strong>
          <ArticleText content={draft} />
        </div>
        <p className={styles.caption}>После публикации новость появится в общей ленте от имени BOTX.</p>
        <label className={styles.label}>Причина публикации
          <textarea required value={reason} aria-invalid={Boolean(reasonError)} disabled={action.busy} onChange={(event): void => setReason(event.target.value)} />
        </label>
        {reasonError ? <p role="alert" className={styles.error}>{reasonError}</p> :
          <p className={styles.caption}>Причина останется в журнале действий.</p>}
        <Button busy={action.busy} disabled={!reason.trim() || Boolean(reasonError) || !canSubmit(draft)} onClick={publish}>Опубликовать</Button>
        <Button variant="secondary" disabled={action.busy} onClick={back}>Редактировать</Button>
      </> : <>
        <h1>Новость BOTX</h1>
        <p className={styles.caption}>Отправитель — Команда BOTX</p>
        <PublicationFields draft={draft} update={setDraft} disabled={action.busy} />
        <Button disabled={!canSubmit(draft)} onClick={(): void => setPreview(true)}>Предпросмотр</Button>
        <Button variant="secondary" onClick={back}>Отмена</Button>
      </>}
      {feedback}
    </section>
  </AppShell>;
}
