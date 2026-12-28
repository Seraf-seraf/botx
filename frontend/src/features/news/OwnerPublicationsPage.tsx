import type {PublicationRecord} from '../../shared/data/news-contracts';
import type {RegisteredBot} from '../../shared/data/owner-contracts';
import type {ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import styles from './PublicationCreate.module.css';

export function publicationDate(at: number): string {
  return new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(at).replace(' в ', ', ');
}

const labels = {draft: 'Черновик', review: 'На проверке', revision: 'Нужны изменения', rejected: 'Отклонено', published: 'Опубликовано'};
export function OwnerPublicationsPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {botId = ''} = useParams(); const navigate = useNavigate();
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  if (!bot) return <section className={styles.page}><h1>Бот не найден</h1><Button onClick={() => void navigate('/owner/bots')}>К моим ботам</Button></section>;
  const published = snapshot.news.publications.filter((item) => item.botId === bot.symbol && item.status === 'published' && !snapshot.news.ownerPublications.some((owner) => owner.publicationId === item.publicationId));
  const own = snapshot.news.ownerPublications.filter((item) => item.botId === botId);
  return <section className={styles.page}><h1>Мои публикации</h1><p className={styles.muted}>{bot.name}</p>
    {published.map((item) => <button key={item.publicationId} type="button" className={styles.row} onClick={() => void navigate(`/news/posts/${encodeURIComponent(item.publicationId)}`)}><span>{item.title}<Icon name="chevron-right" /></span><small>Опубликовано · {publicationDate(item.publishedAt)}</small></button>)}
    {own.map((item) => <button key={item.publicationId} type="button" className={styles.row} onClick={() => void navigate(`${base}/${encodeURIComponent(item.publicationId)}/${item.draftRevision?.status === 'review' || item.status === 'review' ? 'status' : item.status === 'revision' || item.status === 'rejected' || item.status === 'published' ? 'decision' : 'edit'}`)}><span>{item.draft.title || 'Без названия'}<Icon name="chevron-right" /></span><small>{item.draftRevision?.status === 'review' ? 'Опубликовано · Изменения на проверке' : `${labels[item.status]} · ${publicationDate(item.updatedAt)}`}</small></button>)}
    <div className={styles.actions}><Button onClick={() => void navigate(`${base}/new`)}>Написать публикацию</Button></div></section>;
}

export const publicationLabels = {draft: 'Черновик', in_review: 'На проверке', published: 'Опубликовано',
  changes_requested: 'Нужны изменения', rejected: 'Отклонено'};

export function ConnectedOwnerPublications({bot, posts}: {bot: RegisteredBot; posts: PublicationRecord[]}): ReactElement {
  const navigate = useNavigate();
  const base = '/owner/bots/' + bot.botId + '/publications/';
  return <section className={styles.page}>
    <h1>Мои публикации</h1>
    <strong>{bot.name}</strong>
    <p className={styles.muted}>@{bot.username}</p>
    {!posts.length && <p>Публикаций пока нет.</p>}
    {posts.map((post: PublicationRecord): ReactElement =>
      <button key={post.publicationId} className={styles.row} type="button"
        onClick={(): void => {void navigate(base + post.publicationId);}}>
        <strong>{post.draft.title || 'Без заголовка'}</strong>
        <span>{post.status === 'in_review' && post.activeRevision
          ? 'Опубликовано · Изменения на проверке' : publicationLabels[post.status]} <Icon name="chevron-right" /></span>
        <small>{post.authorName} · {publicationDate(Date.parse(post.updatedAt))}</small>
      </button>)}
    <Button onClick={(): void => {void navigate(base + 'new');}}>Написать публикацию</Button>
  </section>;
}
