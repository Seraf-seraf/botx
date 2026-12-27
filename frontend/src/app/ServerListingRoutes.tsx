import {useCallback, useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, Navigate, useLocation, useMatch, useNavigate} from 'react-router-dom';
import {AdminListingReturnPage} from '../features/admin/AdminListingReturnPage';
import {ListingReviewPage} from '../features/admin/ListingReviewPage';
import {ListingsPage} from '../features/admin/ListingsPage';
import {BotVerificationPage} from '../features/owner/BotVerificationPage';
import {ListingFormPage} from '../features/owner/ListingFormPage';
import {ListingStatusPage} from '../features/owner/ListingStatusPage';
import {ListingSubmissionPage} from '../features/owner/ListingSubmissionPage';
import {OwnerDashboardPage} from '../features/owner/OwnerDashboardPage';
import {ApiError} from '../shared/data/economy-client';
import {listingMessage, serverOwnerSource} from '../shared/data/listing-client';
import type {ListingClient, ListingCommands} from '../shared/data/listing-client';
import {eventLabels, ownerApplication, ownerDashboard, positiveId, statusLabels, verificationLabels} from '../shared/data/listing-contracts';
import type {AdminDecision, ListingRecord, OwnerApplication, OwnerListingSource} from '../shared/data/listing-contracts';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {Card} from '../shared/ui/Card';
import styles from '../features/owner/OwnerDashboard.module.css';

interface ScreenProps {
  client: ListingClient;
  backRef: MutableRefObject<(() => void) | undefined>;
  onHeaderChange: (title: string) => void;
  reload: () => void;
}

function OwnerList({client, reload, inspect}: {
  client: ListingCommands;
  reload: () => void;
  inspect?: (id: string) => void;
}): ReactElement {
  const [items, setItems] = useState<ListingRecord[]>([]);
  const [now] = useState(Date.now);
  const [cursor, setCursor] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const controller = new AbortController();
    void client.list(cursor, controller.signal).then((page) => {
      if (controller.signal.aborted) return;
      setItems((previous) => cursor ? [...previous, ...page.items] : page.items);
      setNext(page.nextCursor ?? '');
      setBusy(false);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setError(failure);
      setBusy(false);
    });
    return () => controller.abort();
  }, [client, cursor]);
  const denied = error instanceof ApiError && error.status === 403;
  const owner = ownerDashboard(items);
  if (error) owner.status = denied ? 'denied' : 'error';
  else if (busy && !cursor) owner.status = 'loading';
  return (
    <div className={styles.page}>
      {inspect ? (
        <>
          <h2>Текущие заявки</h2>
          {busy && <p role="status">Загрузка…</p>}
          {Boolean(error) && <p role="alert">{listingMessage(error)}</p>}
          {!error && !busy && !items.length && <p>Пока нет заявок.</p>}
          {items.map((item) => (
            <Button key={item.id} variant="secondary" onClick={() => inspect(item.id)}>
              №{item.id} · {item.draft.name || 'Новый бот'}
            </Button>
          ))}
        </>
      ) : <OwnerDashboardPage owner={owner} now={now} readOnly={Boolean(client.pending)} source={{server: true, reloadOwner: reload}} />}
      {next && !error && (
        <Button busy={busy} variant="secondary" onClick={() => {
          setBusy(true);
          setCursor(next);
        }}>Показать ещё</Button>
      )}
    </div>
  );
}

function CompareDetail({client, id}: {client: ListingCommands; id: string}): ReactElement {
  const [record, setRecord] = useState<ListingRecord>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void client.detail(id, controller.signal).then((item) => {
      if (!controller.signal.aborted) setRecord(item);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(listingMessage(failure));
    });
    return () => controller.abort();
  }, [client, id]);
  if (error) return <p role="alert">{error}</p>;
  if (!record) return <p role="status">Загрузка…</p>;
  const {draft} = record;
  return (
    <Card className={styles.botCard ?? ''}>
      <strong>Заявка №{id} · {draft.name || 'Новый бот'}</strong>
      <p>{statusLabels[record.status]} · {verificationLabels[record.verification.status]}</p>
      <p>{[draft.username, draft.category, draft.description, draft.links, draft.contact, draft.verificationComment].filter(Boolean).join(' · ')}</p>
      <strong>История заявки</strong>
      {record.events?.map((event) => (
        <p key={event.id}>{eventLabels[event.kind]} · {new Date(event.createdAt).toLocaleString('ru-RU')}{event.reason && ' · ' + event.reason}</p>
      ))}
    </Card>
  );
}

/** A missing receipt is inconclusive, even when the last visible revision is a draft. */
function Recovery({client, reload, auto, id, children}: {
  client: ListingCommands;
  reload: () => void;
  auto: boolean;
  id: string | undefined;
  children?: ReactElement | false;
}): ReactElement {
  const navigate = useNavigate();
  const [pending] = useState(() => client.pending);
  const [activeRequest] = useState(() => client.activeRequest);
  const listPath = client.scope === 'admin' ? '/admin/listings' : '/owner/bots';
  const {pathname} = useLocation();
  const otherApplication = Boolean(id && id !== pending?.target);
  const [attempt, setAttempt] = useState(auto && !otherApplication && !activeRequest ? 1 : 0);
  const [busy, setBusy] = useState(Boolean(attempt || activeRequest));
  const [outcome, setOutcome] = useState('');
  const [compare, setCompare] = useState(false);
  const [target, setTarget] = useState(pending?.target);
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    if (!pending || client.pending !== pending) {
      reload();
      return;
    }
    // A previous screen may still be awaiting this same command. Join it
    // even on another detail, but never start a retry just by inspecting it.
    const request = attempt ? client.recover() : activeRequest;
    if (!request) return;
    let active = true;
    void request.then((receipt) => {
      if (!active) return;
      setBusy(false);
      if (receipt.status === 'rejected') {
        setOutcome(listingMessage(new ApiError(422, receipt.code)));
        return;
      }
      if (otherApplication) {
        reload();
        return;
      }
      const page = pending.kind === 'submit' ? 'status' : pending.kind === 'verification' ? 'verification' : 'edit';
      const target = client.scope === 'admin'
        ? '/admin/listings/' + receipt.application.id
        : '/owner/applications/' + receipt.application.id + '/' + page;
      void navigate(target, {replace: true});
      reload();
    }).catch((error) => {
      if (!active) return;
      if (client.pending !== pending) {
        if (!client.pending && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401) {
          setOutcome(listingMessage(error));
        } else reload();
      }
      setDenied(error instanceof ApiError && error.status === 403);
      setBusy(false);
    });
    return () => { active = false; };
  }, [client, navigate, pending, activeRequest, attempt, otherApplication, reload]);
  return (
    <section className={styles.page}>
      {id && otherApplication && <CompareDetail client={client} id={id} />}
      {pathname !== listPath && <Button variant="secondary" onClick={() => void navigate(listPath)}>К списку заявок</Button>}
      <h1>{outcome ? 'Запрос отклонён' : 'Проверяем результат'}</h1>
      {pending?.target && <p>Заявка №{pending.target}</p>}
      {outcome ? (
        <>
          <p role="alert">{outcome}</p>
          <Button onClick={reload}>Обновить данные</Button>
        </>
      ) : (
        <>
          <p role="status">{denied ? 'Нет прав на просмотр результата.' : 'Результат пока неизвестен. Сверь данные и историю заявки.'}</p>
          <Button busy={busy} onClick={() => { setBusy(true); setAttempt((value) => value + 1); }}>Проверить результат</Button>
          <Button variant="secondary" onClick={() => setCompare(!compare)}>{compare ? 'Скрыть данные' : 'Сверить данные'}</Button>
          {compare && (target ? (
            <>
              <CompareDetail client={client} id={target} />
              {!pending?.target && <Button variant="secondary" onClick={() => setTarget(undefined)}>{pathname === listPath ? 'К списку заявок' : 'К текущим заявкам'}</Button>}
            </>
          ) : <OwnerList client={client} reload={reload} inspect={setTarget} />)}
        </>
      )}
      <Button variant="secondary" onClick={() => void navigate(client.scope === 'admin' ? '/admin' : '/balance')}>
        {client.scope === 'admin' ? 'К администрированию' : 'К балансу'}
      </Button>
      {(!compare || pending?.target) && children}
    </section>
  );
}

function OwnerScreen({client, backRef, onHeaderChange, reload}: ScreenProps): ReactElement {
  const navigate = useNavigate();
  const {pathname} = useLocation();
  const match = useMatch('/owner/applications/:id/:page');
  const id = match?.params.id;
  const page = match?.params.page;
  const create = pathname === '/owner/applications/new';
  const [source, setSource] = useState<OwnerListingSource>();
  const [item, setItem] = useState<OwnerApplication>();
  const [error, setError] = useState<unknown>();
  const [recovery, setRecovery] = useState<'auto' | 'manual' | undefined>(() => client.pending ? 'auto' : undefined);
  useEffect(() => {
    if (recovery || (!id && !create)) return;
    const controller = new AbortController();
    const {signal} = controller;
    const read = id ? client.detail(id, signal) : Promise.resolve(undefined);
    void read.then((record) => {
      if (signal.aborted) return;
      if (record) setItem(ownerApplication(record));
      setSource(serverOwnerSource(client, signal, setItem, () => setRecovery('manual'), reload));
    }).catch((failure) => {
      if (!signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [client, id, create, recovery, reload]);
  if (recovery) return (
    <Recovery client={client} reload={reload} auto={recovery === 'auto'} id={id}>
      {pathname === '/owner/bots' && <OwnerList client={client} reload={reload} />}
    </Recovery>
  );
  if (pathname === '/owner/bots') return <OwnerList client={client} reload={reload} />;
  if (!create && (!page || !['edit', 'verification', 'review', 'status'].includes(page))) {
    return <Navigate to="/owner/bots" replace />;
  }
  if (error) return (
    <section className={styles.page}>
      <h1>{error instanceof ApiError && error.status === 403 ? 'Нет доступа' : 'Заявка'}</h1>
      <p role="alert">{listingMessage(error)}</p>
      <Button onClick={reload}>Повторить</Button>
    </section>
  );
  if (!source) return <p role="status">Загрузка заявки…</p>;
  const props = {source, application: item, backRef, onHeaderChange};
  if (create) return <ListingFormPage {...props} />;
  const base = '/owner/applications/' + id + '/';
  if (item?.status !== 'draft' && item?.status !== 'revision' && page !== 'status') {
    return <Navigate replace to={base + 'status'} />;
  }
  if (page === 'edit') return <ListingFormPage {...props} applicationId={id} />;
  if (page === 'status' && item?.status !== 'draft') return <ListingStatusPage {...props} />;
  if (!item?.draft || Object.keys(source.validate(item.draft)).length) return <Navigate replace to={base + 'edit'} />;
  if (page === 'verification') {
    const walletPath = item.managementVerification === 'verified' && item.botId && positiveId(item.botId)
      ? '/owner/bots/' + item.botId + '/wallet' : undefined;
    return <><BotVerificationPage {...props} walletPath={walletPath} />
      {walletPath && <Button variant="secondary" onClick={(): void => {void navigate('/owner/bots/' + item.botId);}}>В кабинет бота</Button>}
    </>;
  }
  if (item.managementVerification !== 'verified') return <Navigate replace to={base + 'verification'} />;
  return <ListingSubmissionPage {...props} />;
}

function AdminScreen({client, backRef, onHeaderChange, reload}: ScreenProps): ReactElement {
  const {pathname} = useLocation();
  const review = useMatch('/admin/listings/:applicationId');
  const returning = useMatch('/admin/listings/:applicationId/return');
  const id = (review ?? returning)?.params.applicationId;
  const admin = client.admin;
  const [detail, setDetail] = useState<{record: ListingRecord; signal: AbortSignal}>();
  const [historyFailed, setHistoryFailed] = useState(false);
  const [error, setError] = useState<unknown>();
  const [recovery, setRecovery] = useState<'auto' | 'manual' | undefined>(() => admin.pending ? 'auto' : undefined);
  const changeHeader = useCallback(({title}: {title: string}) => onHeaderChange(title), [onHeaderChange]);
  useEffect(() => {
    if (!id || recovery) return;
    const controller = new AbortController();
    const {signal} = controller;
    void admin.detail(id, signal).then((record) => {
      if (!signal.aborted) setDetail({record, signal});
    }).catch((failure) => {
      if (!signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [admin, id, recovery]);
  if (recovery) return (
    <Recovery client={admin} reload={reload} auto={recovery === 'auto'} id={id}>
      {pathname === '/admin/listings' && <ListingsPage client={admin} />}
    </Recovery>
  );
  if (pathname === '/admin/listings') return <ListingsPage client={admin} />;
  if (!id) return <Navigate replace to="/admin/listings" />;
  if (error) return (
    <section className={styles.page}>
      <h1>{error instanceof ApiError && error.status === 403 ? 'Нет доступа' : 'Заявка'}</h1>
      <p role="alert">{listingMessage(error)}</p>
      <Button onClick={reload}>Обновить заявку</Button>
    </section>
  );
  if (!detail) return <p role="status">Загрузка заявки…</p>;
  const {record, signal} = detail;
  const send = async (decision: AdminDecision, requestId: string): Promise<void> => {
    signal.throwIfAborted();
    try {
      const result = await admin.decide(record.id, record.revision, decision, requestId);
      signal.throwIfAborted();
      if (result.status === 'rejected') throw new ApiError(422, result.code);
      // The confirmed application is authoritative. A detail read adds the event history.
      setDetail({record: result.application, signal});
      void admin.detail(record.id, signal).then((fresh) => {
        if (!signal.aborted && BigInt(fresh.revision) >= BigInt(result.application.revision)) {
          setDetail({record: fresh, signal});
        }
      }).catch((failure) => {
        if (signal.aborted) return;
        if (failure instanceof ApiError && failure.status < 500) setError(failure);
        else setHistoryFailed(true);
      });
    } catch (failure) {
      if (!signal.aborted && admin.pending) setRecovery('manual');
      throw failure;
    }
  };
  const props = {record, send, reload, backRef};
  return (
    <>
      {returning
        ? <AdminListingReturnPage key={record.revision} {...props} />
        : <ListingReviewPage key={record.revision} {...props} onHeaderChange={changeHeader} />}
      {record.market && <Link to={'/admin/markets/' + record.market.id} state={{fromTrading: true}}>
        Управление торгами · {record.market.ticker}
      </Link>}
      {historyFailed && (
        <div className={styles.page}>
          <p role="status">Решение сохранено. История пока недоступна.</p>
          <Button variant="secondary" onClick={reload}>Обновить историю</Button>
        </div>
      )}
    </>
  );
}

/** The listing screens share the Mini App shell and own the Telegram Back binding. */
export function ServerListingRoutes({client, admin}: {client: ListingClient; admin: boolean}): ReactElement {
  const {pathname} = useLocation();
  const navigate = useNavigate();
  const backRef = useRef<(() => void) | undefined>(undefined);
  const [title, setTitle] = useState('BOTX');
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((value) => value + 1), []);
  const back = (): void => {
    if (backRef.current) backRef.current();
    else if (admin) void navigate(pathname === '/admin/listings' ? '/admin' : '/admin/listings');
    else void navigate(pathname === '/owner/bots' ? '/balance' : '/owner/bots');
  };
  const Screen = admin ? AdminScreen : OwnerScreen;
  return (
    <AppShell title={pathname === '/owner/bots' || pathname === '/admin/listings' ? 'BOTX' : title} onBack={back}>
      <Screen key={pathname + ':' + refresh} client={client} backRef={backRef} onHeaderChange={setTitle} reload={reload} />
    </AppShell>
  );
}
