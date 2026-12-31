import type {ReactElement} from 'react';
import {Link, useLocation} from 'react-router-dom';
import type {NewsArticle, NewsBot, NewsPublication} from '../../shared/data/news-contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {categories} from './PublicationEditorPage';
import styles from './NewsFeed.module.css';
import reading from './NewsReading.module.css';

interface CardProps {
  publication: NewsPublication | NewsArticle;
  bot?: NewsBot | undefined;
  summary?: string | undefined;
}

export function PublicationCard({publication, bot, summary}: CardProps): ReactElement {
  const location = useLocation();
  const params = new URLSearchParams({origin: location.pathname + location.search});
  const article = 'content' in publication ? publication : undefined;
  if ('revisionId' in publication) params.set('revision', publication.revisionId);
  const {category, title} = 'content' in publication ? publication.content : publication;
  const text = 'content' in publication ? publication.content.body : summary ?? publication.summary;
  const system = publication.source === 'system';
  const name = system ? 'BOTX' : article?.botName || bot?.name || 'Бот недоступен';
  const username = system ? undefined : article?.username ? '@' + article.username : bot?.username;
  const duplicateAuthor = !system && name !== 'Бот недоступен' && publication.authorName === name;
  const parts = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
    timeZone: 'Asia/Omsk'}).formatToParts(new Date(publication.publishedAt));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? '';
  const date = part('day') + ' ' + part('month') + ', ' + part('hour') + ':' + part('minute');
  return <article data-publication-id={publication.publicationId}>
    <Link className={reading.cardLink} to={'/news/posts/' + encodeURIComponent(publication.publicationId) + '?' + params}
      state={{newsBack: true}}>
      <Card className={styles.publication ?? ''}>
        <div className={styles.byline}><Icon name="robot" size={32} /><div>
          <strong>{name}</strong>
          {username && <small>{username}</small>}
          <small>{!article && system && category === 'announcement' ? 'Обновление' : categories[category]} · {date}</small>
        </div></div>
        <h2>{title}</h2><p>{article && text.length > 240 ? text.slice(0, 240) + '…' : text}</p>
        {!duplicateAuthor && <small>{system && article ? 'Команда BOTX' : publication.authorName}</small>}
      </Card>
    </Link>
  </article>;
}
