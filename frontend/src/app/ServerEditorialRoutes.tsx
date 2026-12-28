import {useState} from 'react';
import type {ReactElement} from 'react';
import {Navigate, useLocation, useMatch, useNavigate} from 'react-router-dom';
import {
  ApprovedPublication, ConnectedPublicationQueue, ConnectedPublicationReview,
  PublishedBotPost, PublishedBotRows, SubmittedPublications,
} from '../features/admin/AdminPublicationModerationPage';
import {BotProfileReview} from '../features/admin/BotProfileReview';
import {SystemNewsEditor} from '../features/admin/SystemNewsEditor';
import {ConnectedPublicationHistory} from '../features/news/PublicationHistoryPage';
import {EditorialSystemNews, PublishedSystemNews} from '../features/news/SystemNewsPage';
import {ApiError} from '../shared/data/economy-client';
import type {EditorialDecision} from '../shared/data/admin-contracts';
import type {NewsReceipt} from '../shared/data/news-contracts';
import type {RegisteredBot} from '../shared/data/owner-contracts';
import {validMarketId as validId} from '../shared/data/pricing-client';
import type {ServerSource} from '../shared/data/server-source';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {NewsList, NewsResource, useNewsAction} from './ServerNewsRoutes';
import styles from '../features/owner/OwnerDashboard.module.css';

const profiles = '/admin/bot-profiles';
const queue = '/admin/publications';
const system = queue + '/botx';
const postResult = {approve: 'Публикация одобрена', return: 'Отправлено на доработку', reject: 'Публикация отклонена'};
const profileResult = {approve: 'Профиль одобрен', return: 'Отправлено на доработку', reject: 'Изменения профиля отклонены'};

export function isEditorialRoute(path: string): boolean {
  return path === profiles || path === queue || path.startsWith(queue + '/');
}

export function ServerEditorialRoutes({source}: {source: ServerSource}): ReactElement {
  const {pathname, search, state} = useLocation();
  const navigate = useNavigate();
  const all = pathname === queue && new URLSearchParams(search).get('view') === 'all';
  const published = useMatch('/admin/publications/published/:id')?.params.id;
  const postId = useMatch('/admin/publications/:id')?.params.id;
  const history = useMatch('/admin/publications/:id/history')?.params.id;
  const article = useMatch('/admin/publications/botx/:id')?.params.id;
  const {action, feedback, error} = useNewsAction(source.news);
  const [confirmation, setConfirmation] = useState<{title: string; receipt: NewsReceipt; reason: string}>();
  const [refresh, setRefresh] = useState(0);
  const client = source.editorial;
  const back = (): void => {
    if (article) void navigate(system);
    else if (history) void navigate(queue + '/' + history, {state});
    else if (published || state?.fromAll) void navigate(queue + '?view=all');
    else if (all || state?.fromQueue) void navigate(queue);
    else if (pathname === queue || pathname === profiles || pathname === system) void navigate('/admin');
    else void navigate(queue);
  };

  const decide = (request: () => Promise<NewsReceipt>, title: string, reason: string): void => {
    action.run(async (): Promise<NewsReceipt> => {
      try {
        return await request();
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          // Replace the submitted form and its reason together, even if the same item re-enters the queue.
          setRefresh((value: number): number => value + 1);
        }
        throw error;
      }
    }, (receipt: NewsReceipt): void => setConfirmation({title, receipt, reason}));
  };

  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
    return <AppShell title="Администрирование" onBack={back}>{feedback}</AppShell>;
  }
  if (article === 'new') return <SystemNewsEditor client={client} action={action} feedback={feedback} />;
  const changed = error instanceof ApiError && error.status === 409;

  function screen(): ReactElement {
    if (confirmation) {
      const {title, receipt, reason} = confirmation;
      const user = source.snapshot().user;
      const approved = receipt.kind === 'publication_approve' && receipt.publication;
      return <>
        <h1>{title}</h1>
        {approved && <ApprovedPublication post={approved} moderator={user?.username || 'Игрок ' + user?.id}
          at={receipt.createdAt} reason={reason} />}
        <Button onClick={(): void => {void navigate(pathname === profiles ? profiles : queue, {replace: true});}}>К очереди</Button>
        {approved && <Button variant="secondary" onClick={(): void => {void navigate('/admin');}}>К администрированию</Button>}
      </>;
    }
    if (pathname === profiles) return <NewsList load={(cursor, signal) => client.profiles(cursor, signal)}>
      {(items): ReactElement => <>
        <h1>Модерация профилей</h1>
        {!items.length && <p>Профилей на проверке нет.</p>}
        {items.map((bot: RegisteredBot): ReactElement =>
          <BotProfileReview key={bot.botId} bot={bot} busy={action.busy} onDecision={(input: EditorialDecision): void =>
            decide(() => client.decideProfile(bot, input), profileResult[input.decision], input.reason)} />)}
        <Button variant="secondary" onClick={(): void => {void navigate(profiles, {replace: true});}}>Обновить</Button>
      </>}
    </NewsList>;
    if (pathname === queue) return <ConnectedPublicationQueue all={all}>
      <NewsList load={(cursor, signal) => client.publications(cursor, signal)}>
        {(items) => <SubmittedPublications items={items} all={all} />}
      </NewsList>
      {all && <NewsList load={(cursor, signal) => source.news.articles('/news', 'feed=bots', cursor, signal)}>
        {(items) => <PublishedBotRows items={items} />}
      </NewsList>}
    </ConnectedPublicationQueue>;
    if (validId(published)) return <NewsResource load={(signal) => source.news.article(published, signal)}>
      {(post) => <PublishedBotPost post={post} />}
    </NewsResource>;
    if (pathname === system) return <NewsList load={(cursor, signal) =>
      source.news.articles('/news', 'feed=system', cursor, signal)}>
      {(items) => <EditorialSystemNews items={items} published={items.some((post) => post.publicationId === state?.published)} />}
    </NewsList>;
    if (validId(article)) return <NewsResource load={(signal) => source.news.article(article, signal)}>
      {(post) => <PublishedSystemNews post={post} />}
    </NewsResource>;
    if (validId(history)) return <NewsList load={async (cursor, signal) => {
      const post = await client.publication(history, cursor, signal);
      return post.history ?? {items: []};
    }}>{(items) => <ConnectedPublicationHistory items={items} />}</NewsList>;
    if (!validId(postId)) return <Navigate replace to={queue} />;
    return <NewsResource load={(signal) => client.publication(postId, '', signal)}>
      {(post) => <ConnectedPublicationReview post={post} busy={action.busy} onDecision={(input: EditorialDecision): void =>
        decide(() => client.decidePublication(post, input), postResult[input.decision], input.reason)} />}
    </NewsResource>;
  }

  return <AppShell title="Администрирование" onBack={back} backDisabled={action.busy}>
    <div key={refresh} className={styles.page}>
      {changed && <p role="alert">Данные изменились. Проверьте актуальную версию перед решением.</p>}
      {screen()}
      {!changed && feedback}
    </div>
  </AppShell>;
}
