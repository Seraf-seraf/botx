import type {ReactElement} from 'react';
import {Link, useLocation} from 'react-router-dom';
import type {NewsBot, NewsPublication} from '../../shared/data/news-contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './NewsFeed.module.css';
import reading from './NewsReading.module.css';

const categoryNames = {patchnote: 'Патчноут', integration: 'Интеграция', maintenance: 'Технические работы', incident: 'Инцидент', announcement: 'Анонс'};

export function PublicationCard({publication, bot, summary}: {publication: NewsPublication; bot?: NewsBot | undefined; summary?: string | undefined}): ReactElement {
  const location = useLocation();
  const params = new URLSearchParams({revision: publication.revisionId, origin: `${location.pathname}${location.search}`});
  const parts = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).formatToParts(publication.publishedAt);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? '';
  const date = `${part('day')} ${part('month')}, ${part('hour')}:${part('minute')}`;
  return <article data-publication-id={publication.publicationId}><Link className={reading.cardLink} to={`/news/posts/${encodeURIComponent(publication.publicationId)}?${params}`} state={{newsBack: true}}><Card className={styles.publication ?? ''}>
    <div className={styles.byline}><Icon name="robot" size={32} /><div><strong>{bot?.name ?? 'BOTX'}</strong><small>{publication.source === 'system' && publication.category === 'announcement' ? 'Обновление' : categoryNames[publication.category]} · {date}</small></div></div>
    <h2>{publication.title}</h2><p>{summary ?? publication.summary}</p><small>{publication.authorName}</small>
  </Card></Link></article>;
}
