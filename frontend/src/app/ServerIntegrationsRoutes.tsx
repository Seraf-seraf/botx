import {useEffect, useEffectEvent, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Navigate, useBlocker, useLocation, useMatch, useNavigate, useSearchParams} from 'react-router-dom';
import {AdminConnection} from '../features/admin/AdminPermissionsPage';
import {AgentConfirmationPage} from '../features/integrations/AgentConfirmationPage';
import {ApiAccessResult, ConnectedApiAccess} from '../features/integrations/ApiAccessPage';
import {AgentConsent, AgentResult, ConnectedAgentAccess} from '../features/integrations/McpAccessPage';
import {agentLabel, integrationMessage, UnresolvedIntegration} from '../shared/data/integrations-client';
import type {IntegrationKind, IntegrationResult, SubmitIntegration} from '../shared/data/integrations-client';
import type {Session} from '../shared/data/economy-client';
import {validMarketId as validId} from '../shared/data/pricing-client';
import type {ServerSource} from '../shared/data/server-source';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import styles from '../features/integrations/Integrations.module.css';

const mcp = '/integrations/mcp';
const recovery = '/integrations/recovery';
const recoveryLabels: Record<IntegrationKind, string> = {
  key_issue: 'Выдача ключа', key_rotate: 'Замена ключа', key_revoke: 'Отзыв ключа', key_scopes: 'Права ключа',
  webhook_set: 'Настройка уведомлений', webhook_disable: 'Отключение уведомлений',
  agent_consent: 'Подключение агента', agent_revoke: 'Отзыв доступа агента',
  intent_confirm: 'Подтверждение поручения', intent_decline: 'Отклонение поручения',
};

function recoveryPath(requestId: string): string {
  return recovery + '?requestId=' + encodeURIComponent(requestId);
}

export function isIntegrationRoute(path: string): boolean {
  return path === mcp || path.startsWith(mcp + '/intents/') || path === recovery ||
    /^\/owner\/bots\/[^/]+\/connections$/.test(path) || /^\/admin\/connections(?:\/[^/]+)?$/.test(path);
}

function Resource<T>({load, children}: {load: (signal: AbortSignal) => Promise<T>; children: (value: T) => ReactElement}): ReactElement {
  const [state, setState] = useState<{value: T} | {error: string}>();
  const [attempt, retry] = useState(0);
  const read = useEffectEvent(load);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    void read(signal).then((value: T): void => {
      if (!signal.aborted) setState({value});
    }, (error: unknown): void => {
      if (!signal.aborted) setState({error: integrationMessage(error)});
    });
    return (): void => controller.abort();
  }, [attempt]);
  if (!state) return <p role="status">Загружаем данные…</p>;
  if ('error' in state) return <section className={styles.page}>
    <p role="alert">{state.error}</p>
    <Button onClick={(): void => {setState(undefined); retry(attempt + 1);}}>Повторить</Button>
  </section>;
  return children(state.value);
}

function Result({value}: {value: IntegrationResult}): ReactElement {
  const navigate = useNavigate();
  if (!('connection' in value)) return <AgentConfirmationPage item={value} />;
  const c = value.connection;
  if (value.status === 'rejected') return <section className={styles.page}>
    <h1>Изменения не сохранены</h1>
    <p role="alert">{value.code === 'payments_required' ? 'Нужны права на запросы оплаты.' :
      'Подключение изменилось или отозвано. Проверьте актуальные настройки.'}</p>
    <Button onClick={(): void => void navigate(c.audience === 'http' ? '/owner/bots/' + c.botId + '/connections' : mcp,
      {replace: true})}>Обновить</Button>
  </section>;
  if (c.audience === 'http') return <ApiAccessResult result={value} />;
  return <section className={styles.page} aria-live="polite">
    <AgentResult revoked={value.kind === 'agent_revoke'} admin={c.audience === 'admin'} />
    <p>{agentLabel(c.clientId)} · Подключение №{c.id}</p>
    {value.kind === 'agent_consent' && !value.redirectUri &&
      <p>{c.clientId.startsWith('dcr1.') ? 'Вернитесь в браузер, где начали подключение. Вход завершится автоматически.' :
        'Если вход не завершён, начните подключение у агента заново.'}</p>}
    <Button onClick={(): void => void navigate(mcp, {replace: true})}>К настройкам</Button>
  </section>;
}

export function ServerIntegrationsRoutes({source, user}: {source: ServerSource; user: Session['user']}): ReactElement {
  const client = source.integrations;
  const navigate = useNavigate();
  const {pathname, search} = useLocation();
  const [params] = useSearchParams();
  const botId = useMatch('/owner/bots/:botId/connections')?.params.botId;
  const intentId = useMatch(mcp + '/intents/:id')?.params.id;
  const inspectId = useMatch('/admin/connections/:id')?.params.id;
  const inspect = pathname.startsWith('/admin/');
  const admin = user.roles.includes('admin');
  const handle = params.get('authorization');
  const cursor = params.get('cursor') ?? '';
  const older = params.get('connections');
  // Finishing a lookup removes its marker. Keep the selected receipt on screen across wallet refreshes.
  const [references] = useState(() => pathname === recovery ? client.references : []);
  const [result, setResult] = useState<IntegrationResult>();
  const [error, setError] = useState<string | UnresolvedIntegration>();
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  // The saving screen has no actions. Guard browser history while it is
  // visible, and always allow the result screen to open its recovery route.
  useBlocker(({historyAction}): boolean => busy && historyAction === 'POP');
  useEffect(() => {
    mounted.current = true;
    return (): void => {mounted.current = false;};
  }, []);
  const submit: SubmitIntegration = (command): void => {
    if (busy) return;
    setBusy(true);
    void command().then((outcome: IntegrationResult): void => {
      if (!mounted.current) return;
      if ('connection' in outcome && outcome.kind === 'agent_consent' && outcome.redirectUri) {
        window.location.replace(outcome.redirectUri);
        return;
      }
      setResult(outcome);
    }).catch((failure: unknown): void => {
      if (mounted.current) setError(failure instanceof UnresolvedIntegration ? failure : integrationMessage(failure));
    }).finally((): void => {if (mounted.current) setBusy(false);});
  };
  if (inspect && !admin || [botId, intentId, inspectId].some((id): boolean => id !== undefined && !validId(id))) {
    return <Navigate replace to="/balance" />;
  }
  const access = {userId: user.id, client, submit};
  const back = botId ? '/owner/bots/' + botId : inspect ? inspectId ? '/admin/connections' : '/admin' :
    pathname === recovery ? '/balance' : intentId || search || result ? mcp : '/profile';
  function screen(): ReactElement {
    if (busy) return <p role="status">Сохраняем решение…</p>;
    if (result) return <Result value={result} />;
    if (error) return <section className={styles.page}>
      {error instanceof UnresolvedIntegration ? <>
        <p role="alert">Результат операции пока неизвестен.</p>
        <Button onClick={(): void => void navigate(recoveryPath(error.requestId), {replace: true})}>Проверить результат</Button>
      </> : <>
        <p role="alert">{error}</p>
        <Button onClick={(): void => void navigate(pathname + search, {replace: true})}>Обновить данные</Button>
      </>}
    </section>;
    if (pathname === recovery) {
      if (!references.length) return <Navigate replace to="/balance" />;
      const requestId = params.get('requestId') ?? (references.length === 1 ? references[0]?.requestId : undefined);
      if (requestId) return <Resource load={(signal) => client.recover(requestId, signal)}>
        {(value): ReactElement => <Result value={value} />}
      </Resource>;
      return <section className={styles.page}>
        <h1>Какой результат проверить?</h1>
        {references.map((ref, index): ReactElement =>
          <Button key={ref.requestId} onClick={(): void => void navigate(recoveryPath(ref.requestId))}>
            {index + 1}. {recoveryLabels[ref.kind]}{ref.botId ? ' · Бот №' + ref.botId : ref.id && ' · №' + ref.id}
          </Button>)}
      </section>;
    }
    if (inspectId) return <Resource load={(signal) => client.inspect(inspectId, signal)}>
      {(connection): ReactElement => <AdminConnection connection={connection} />}
    </Resource>;
    if (inspect) return <AdminConnection />;
    if (botId) return <Resource load={(signal) => Promise.all([source.news.bot(botId, signal), client.bot(botId, signal)])}>
      {([bot, connections]): ReactElement => <ConnectedApiAccess bot={bot} connections={connections} client={client} submit={submit} />}
    </Resource>;
    if (intentId) return <Resource load={(signal) => client.intent(intentId, signal)}>
      {({item, active}): ReactElement => <AgentConfirmationPage item={item} decision={{active, client, submit}} />}
    </Resource>;
    if (handle) return <Resource load={(signal) => client.authorization(handle, signal)}>
      {(authorization): ReactElement => <AgentConsent {...access} authorization={authorization} handle={handle} />}
    </Resource>;
    if (older) return <Resource load={(signal) => client.agents(older, signal)}>
      {(agents): ReactElement => <ConnectedAgentAccess {...access} admin={admin} agents={agents} />}
    </Resource>;
    return <Resource load={async (signal) => {
      // Owners must be able to revoke the connection even if proposal history is unavailable.
      const intents = await client.intents(cursor, signal).catch((): undefined => undefined);
      signal.throwIfAborted();
      const agents = await client.connectionsFor(intents?.items ?? [], signal);
      return {agents, intents};
    }}>
      {({agents, intents}): ReactElement => intents
        ? <ConnectedAgentAccess {...access} admin={admin} agents={agents} intents={intents} />
        : <ConnectedAgentAccess {...access} admin={admin} agents={agents} unavailable />}
    </Resource>;
  }
  return <AppShell title="Интеграции" backDisabled={busy} onBack={(): void => void navigate(back, {replace: true})}>
    {client.unresolved && pathname !== recovery && !error && !result && !busy && <Button
      onClick={(): void => void navigate(recovery)}>Проверить результат подключения или поручения</Button>}
    {screen()}
  </AppShell>;
}
