import {Pagination} from '../../shared/ui/Pagination';
import {useEffect, useRef, useState} from 'react';
import type {ChangeEvent, FormEvent, ReactElement, RefObject} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import {activeFor, agentLabel, AgentLoginError, finishAgentLogin, isBotDividendIntent} from '../../shared/data/integrations-client';
import type {AgentConnection, AgentIntent, Authorization, IntegrationsClient, SubmitIntegration} from '../../shared/data/integrations-client';
import {intentExpiresAtMs, intentName, tradeDeadlineMs, useExpired, useTradeClock} from './AgentConfirmationPage';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Icon} from '../../shared/ui/Icon';
import {AgentRights} from './ScopeFields';
import {ConnectionField} from './ConnectionField';
import styles from './Integrations.module.css';

type Stage = 'edit' | 'confirm-save' | 'confirm-revoke' | 'saving' | 'saved' | 'revoked' | 'disconnected' | 'error';
export function McpAccessPage({snapshot, source, backRef, onHeaderChange}: {
  snapshot: AppSnapshot; source: AppDataSource; backRef: RefObject<(() => void) | undefined>;
  onHeaderChange: (header: {title: string; brand: string}) => void;
}): ReactElement {
  const navigate = useNavigate();
  const access = snapshot.integrations.mcp;
  const [stage, setStage] = useState<Stage>(() => access.connected ? 'edit' : 'disconnected');
  const [error, setError] = useState('');
  const [unknown, setUnknown] = useState(false);
  const heading = useRef<HTMLElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const reconnectButton = useRef<HTMLButtonElement>(null);
  const focusTarget = useRef<'save' | 'revoke' | 'reconnect' | undefined>(undefined);
  const request = useRef('');
  const action = useRef<'save' | 'revoke'>('save');
  const inFlight = useRef(false);
  const backDisabled = stage === 'saving' || stage === 'error' && unknown;
  useScreenBackDisabled(backDisabled);
  useEffect(() => {
    onHeaderChange(stage === 'edit' ? {title: 'BOTX', brand: 'Интеграции'} : {title: 'Доступ агента', brand: 'BOTX'});
    if (focusTarget.current) {
      const ref = focusTarget.current === 'save' ? saveButton : focusTarget.current === 'revoke' ? revokeButton : reconnectButton;
      ref.current?.focus(); focusTarget.current = undefined;
    } else if (stage !== 'edit' && stage !== 'disconnected') heading.current?.focus();
  }, [stage, onHeaderChange]);
  function goEdit(target: 'save' | 'revoke' = 'save'): void { focusTarget.current = target; setStage('edit'); }
  function goDisconnected(): void { focusTarget.current = 'reconnect'; setStage('disconnected'); }
  useEffect(() => {
    backRef.current = (): void => {
      if (backDisabled) return;
      if (stage === 'confirm-save') goEdit();
      else if (stage === 'confirm-revoke') goEdit('revoke');
      else if (stage === 'saved') goEdit();
      else if (stage === 'revoked') goDisconnected();
      else if (stage === 'edit' && !access.connected) goDisconnected();
      else if (stage === 'error') goEdit();
      else void navigate('/profile', {replace: true});
    };
    return () => { backRef.current = undefined; };
  }, [stage, backDisabled, access.connected, backRef, navigate]);
  async function submit(kind: 'save' | 'revoke'): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true; action.current = kind; request.current = crypto.randomUUID(); setError(''); setStage('saving');
    const result = await (kind === 'save' ? source.saveMcpAccess(request.current) : source.revokeMcpAccess(request.current)).catch(() => ({ok: false as const, reason: 'unknown' as const}));
    inFlight.current = false;
    if (result.ok) { setUnknown(false); setStage(kind === 'save' ? 'saved' : 'revoked'); }
    else { setUnknown(result.reason === 'unknown'); setError(result.reason === 'unknown' ? 'Результат операции пока неизвестен.' : 'Изменение не сохранено. Попробуйте снова.'); setStage('error'); }
  }
  async function check(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    const result = await source.checkMcpAccess(request.current).catch(() => ({ok: false as const, reason: 'unknown' as const}));
    inFlight.current = false;
    if (result.ok) { setUnknown(false); setStage(action.current === 'save' ? 'saved' : 'revoked'); }
    else setError('Не удалось проверить результат. Попробуйте снова.');
  }
  const header = (title: string, description?: string): ReactElement => <header ref={heading} tabIndex={-1}><h1>{title}</h1>{description && <p>{description}</p>}</header>;
  if (stage === 'saving') return <section key={stage} className={styles.page} aria-live="polite">{header('Сохраняем доступ', 'Дождитесь завершения операции.')}<Button busy>Сохраняем...</Button></section>;
  if (stage === 'error') return <section key={stage} className={styles.page} aria-live="polite">{header('Не удалось подтвердить доступ')}<p role="alert">{error}</p>{unknown ? <Button onClick={() => void check()}>Проверить результат</Button> : <Button onClick={() => setStage(action.current === 'save' ? 'confirm-save' : 'confirm-revoke')}>Назад</Button>}</section>;
  if (stage === 'saved' || stage === 'revoked') return <section key={stage} className={styles.page} aria-live="polite">
    <AgentResult revoked={stage === 'revoked'} />
    <Button ref={stage === 'saved' ? saveButton : revokeButton} onClick={(): void => stage === 'saved' ? goEdit() : goDisconnected()}>К настройкам</Button>
  </section>;
  if (stage === 'disconnected') return <section key={stage} className={styles.page}>
    {header('Мой агент BOTX', 'Client MCP')}
    <div className={styles.card}><strong className={styles.denied}>Разрешения отозваны</strong>
      <p>Агент больше не может читать данные или выполнять действия от вашего имени.</p>
    </div>
    <Button ref={reconnectButton} onClick={(): void => setStage('edit')}>Выдать доступ заново</Button>
  </section>;
  if (stage === 'confirm-revoke') return <section key={stage} className={`${styles.page} ${styles.confirm}`}>
    {header('Отозвать доступ?', 'Мой агент BOTX')}
    <RevokeWarning />
    <Button onClick={(): void => void submit('revoke')}>Отозвать доступ</Button>
    <Button variant="secondary" onClick={(): void => goEdit('revoke')}>Отмена</Button>
  </section>;
  if (stage === 'confirm-save') return <section key={stage} className={`${styles.page} ${styles.confirm}`}>
    {header('Выдать доступ?', 'Мой агент BOTX · Client MCP')}
    <AgentRights />
    <Button onClick={(): void => void submit('save')}>Выдать доступ</Button>
    <Button variant="secondary" onClick={(): void => goEdit()}>Отмена</Button>
  </section>;
  return <section key={stage} className={styles.page}>
    {header('Доступ агента')}
    <div className={styles.card}>
      <strong className={styles.agentName}>Мой агент BOTX</strong><span className={styles.agentBadge}>Client MCP</span>
      <p>{access.connected ? 'Агент авторизован от вашего имени.' : 'Проверьте полномочия агента.'}</p>
    </div>
    <AgentRights />
    <Button ref={saveButton} onClick={(): void => setStage('confirm-save')}>Сохранить разрешения</Button>
    {access.connected
      ? <Button ref={revokeButton} variant="secondary" onClick={(): void => setStage('confirm-revoke')}>Отозвать доступ</Button>
      : <Button variant="secondary" onClick={goDisconnected}>Отмена</Button>}
    <Button variant="secondary" onClick={(): void => void navigate('/profile')}>К профилю</Button>
  </section>;
}

export function AgentResult({revoked, admin = false}: {revoked: boolean; admin?: boolean}): ReactElement {
  return <div className={styles.result}>
    <span className={`${styles.resultIcon} ${revoked ? styles.revokedIcon : ''}`}>
      <Icon name={revoked ? 'x' : 'check'} />
    </span>
    <h1>{revoked ? 'Доступ отозван' : 'Разрешения обновлены'}</h1>
    <p>{revoked ? 'Новые запросы агента запрещены.' : admin ?
      'Изменения требуют вашего подтверждения.' : 'Агент действует от вашего имени. Каждую покупку и продажу подтверждаете вы.'}</p>
    <div className={styles.card}>
      <div className={styles.row}>
        <span>{admin ? 'Administrative MCP' : 'Client MCP'}</span>
        <strong className={revoked ? styles.denied : styles.allowed}>{revoked ? 'Отозван' : 'Активен'}</strong>
      </div>
      {!revoked && <div className={styles.row}><span>Права</span><strong>{admin ? 'Администратора' : 'Игрока'}</strong></div>}
    </div>
  </div>;
}

export function RevokeWarning(): ReactElement {
  return <div className={styles.card}><strong className={styles.warning}>Остановятся новые действия</strong>
    <p>Новые запросы и ожидающие поручения этого подключения будут отклонены. Чеки уже выполненных операций сохранятся.</p>
  </div>;
}

interface AccessProps {
  userId: string;
  client: IntegrationsClient;
  submit: SubmitIntegration;
}

// OAuth.Begin uses crypto/rand.Text. This reference alone cannot grant access.
export function validAgentCode(code: string): boolean {
  return /^[A-Z2-7]{26,}$/.test(code);
}

const pollIntervalMs = 2000;
const consentTimeoutMs = 5 * 60 * 1000;
type AgentLoginFailure = 'expired' | 'request';

export function ExternalAgentRequest({code, browser}: {code: string; browser: boolean}): ReactElement {
  const [failure, setFailure] = useState<AgentLoginFailure>();
  useEffect(() => {
    if (!browser) return;
    const controller = new AbortController();
    const {signal} = controller;
    const deadline = Date.now() + consentTimeoutMs;
    let timer: number | undefined;
    let deadlineTimer: number | undefined;
    let inFlight = false;
    let pollAgain = false;
    function finish(reason: AgentLoginFailure): void {
      if (signal.aborted) return;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (deadlineTimer !== undefined) window.clearTimeout(deadlineTimer);
      setFailure(reason);
    }
    function schedule(delay: number = pollIntervalMs): void {
      if (signal.aborted) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout((): void => {
        timer = undefined;
        void poll();
      }, Math.min(delay, Math.max(0, deadline - Date.now())));
    }
    async function poll(): Promise<void> {
      if (signal.aborted || inFlight) return;
      if (Date.now() >= deadline) { finish('expired'); return; }
      if (document.hidden) return;
      inFlight = true;
      let retry = false;
      try {
        const url = await finishAgentLogin(code, signal);
        if (signal.aborted) return;
        if (url) {
          controller.abort();
          window.location.replace(url);
        }
        else retry = true;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof AgentLoginError && !error.retryable) finish(error.status === 410 ? 'expired' : 'request');
        else retry = true;
      } finally {
        inFlight = false;
        if (retry && !signal.aborted) {
          if (Date.now() >= deadline) finish('expired');
          else schedule(pollAgain ? 0 : pollIntervalMs);
        }
        pollAgain = false;
      }
    }
    function resume(): void {
      if (signal.aborted || document.hidden) return;
      if (inFlight) {
        pollAgain = true;
        return;
      }
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      void poll();
    }
    deadlineTimer = window.setTimeout((): void => {
      finish('expired');
    }, consentTimeoutMs);
    schedule();
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return (): void => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (deadlineTimer !== undefined) window.clearTimeout(deadlineTimer);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [code, browser]);
  if (failure) return <section className={styles.page}>
    <h1>Вход не завершён</h1>
    <p role="alert">{failure === 'expired' ? 'Время подтверждения истекло.' : 'Не удалось завершить подключение.'} Начните подключение заново в приложении агента.</p>
  </section>;
  return <section className={styles.page}>
    <h1>Откройте BOTX в Telegram</h1>
    <p>Откройте «Профиль» → «Доступ агента» → «Подключить агента». Введите код в течение 5 минут.</p>
    <ConnectionField label="Код подключения" value={code} action="Скопировать код" />
    <p>Перед выдачей доступа проверьте приложение, права и адрес возврата. Никому не отправляйте код.</p>
    {browser && <div className={styles.card}>
      <strong>Ждём подтверждения в Telegram</strong>
      <p>Оставьте вкладку открытой. После подтверждения она вернёт вас в приложение агента.</p>
    </div>}
  </section>;
}

function Identity({agent, userId}: {agent: AgentConnection | Authorization; userId: string}): ReactElement {
  return <div className={styles.card}>
    <strong className={styles.agentName}>{agentLabel(agent.clientId)}</strong>
    <span className={styles.agentBadge}>{agent.audience === 'admin' ? 'Administrative MCP' : 'Client MCP'}</span>
    <p>От имени аккаунта BOTX №{userId}</p>
    {'id' in agent && <small>Подключение №{agent.id}</small>}
  </div>;
}

export function AgentConsent({authorization: a, handle, userId, client, submit}: AccessProps & {
  authorization: Authorization; handle: string;
}): ReactElement {
  const navigate = useNavigate();
  const expired = useExpired(a.expiresAt);
  return <section className={`${styles.page} ${styles.confirm}`}>
    <h1>Выдать доступ?</h1>
    <Identity agent={a} userId={userId} />
    <AgentRights admin={a.audience === 'admin'} />
    <div className={styles.card}>
      <strong>Адрес возврата агента</strong>
      <p>{a.redirectUri}</p>
      {a.clientId.startsWith('dcr1.') && <p>Название указал сам агент. Подтверждайте только свой запрос и знакомый адрес возврата.</p>}
      <p>{expired ? 'Срок запроса истёк. Начните подключение у агента заново.' :
        'Действует до ' + new Date(a.expiresAt).toLocaleString('ru-RU')}</p>
    </div>
    <Button disabled={expired} onClick={(): void => submit(() => client.consent(handle, a))}>Выдать доступ</Button>
    <Button variant="secondary" onClick={(): void => void navigate('/integrations/mcp', {replace: true})}>Отмена</Button>
  </section>;
}

type Page<T> = {items: T[]; nextCursor?: string};

export function ConnectedAgentAccess({userId, admin, client, submit, agents, intents, unavailable}: AccessProps & {
  admin: boolean; agents: Page<AgentConnection>; intents?: Page<AgentIntent>; unavailable?: boolean;
}): ReactElement {
  const navigate = useNavigate();
  const [revoke, setRevoke] = useState<AgentConnection>();
  const [guide, setGuide] = useState(false);
  const [code, setCode] = useState('');
  const active = agents.items.filter((a: AgentConnection): boolean => !a.revokedAt);
  const items = intents?.items ?? [];
  const {now} = useTradeClock(items.map(tradeDeadlineMs));
  const pending: AgentIntent[] = [];
  const history: AgentIntent[] = [];
  for (const item of items) {
    if (item.status !== 'pending') history.push(item);
    else if (tradeDeadlineMs(item) <= now) history.push({...item, status: 'expired'});
    else if (activeFor(active, item)) pending.push(item);
  }
  if (revoke) return <section className={`${styles.page} ${styles.confirm}`}>
    <h1>Отозвать доступ?</h1>
    <Identity agent={revoke} userId={userId} />
    <RevokeWarning />
    <Button onClick={(): void => submit(() => client.revoke(revoke))}>Отозвать доступ</Button>
    <Button variant="secondary" onClick={(): void => setRevoke(undefined)}>Отмена</Button>
  </section>;

  const link = (i: AgentIntent): ReactElement => <Link className={styles.intent} key={i.id} to={'/integrations/mcp/intents/' + i.id}>
    <strong>{intentName(i)}</strong>
    <small>{agentLabel(i.clientId)}{!isBotDividendIntent(i) && ' · №' + i.id} · {i.status === 'pending' ? 'до ' + new Date(intentExpiresAtMs(i)).toLocaleTimeString('ru-RU') :
      {confirmed: 'Выполнено', declined: 'Отклонено', rejected: 'Отказ', expired: 'Срок истёк'}[i.status]}</small>
  </Link>;
  return <section className={styles.page}>
    <h1>Доступ агента</h1>
    {unavailable && <div className={styles.card}>
      <p role="alert">Не удалось загрузить поручения.</p>
      <Button variant="secondary" onClick={(): void => void navigate('/integrations/mcp', {replace: true})}>Повторить</Button>
    </div>}
    {intents && <>
      <Pagination label="Страницы поручений" next={intents.nextCursor} />
      {pending.length ? <>
        <h2>Ожидают подтверждения</h2>
        {pending.map(link)}
      </> : <p>Нет ожидающих поручений на этой странице.</p>}
      <Button variant="secondary" onClick={(): void => void navigate('/integrations/mcp', {replace: true})}>Обновить поручения</Button>
    </>}
    <Pagination param="connections" label="Страницы подключений" next={agents.nextCursor} />
    {active.map((a: AgentConnection): ReactElement => <div className={styles.group} key={a.id}>
      <Identity agent={a} userId={userId} />
      {a.audience === 'admin' && !admin ? <p>Права администратора недоступны.</p> : <AgentRights admin={a.audience === 'admin'} />}
      <Button variant="secondary" onClick={(): void => setRevoke(a)}>Отозвать доступ</Button>
    </div>)}
    {!active.length && <div className={styles.card}>
      <strong>{agents.items.length ? 'Разрешения отозваны' : 'Нет подключённых агентов'}</strong>
      <p>Агент не может читать данные или действовать от вашего имени.</p>
    </div>}
    {guide ? <form className={styles.card} onSubmit={(event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      if (validAgentCode(code)) void navigate('/integrations/mcp?authorization=' + code);
    }}>
      <strong>Начните подключение в приложении агента</strong>
      <p>Добавьте адрес сервера MCP в агенте и выберите вход через OAuth. Скопируйте код из открывшейся страницы BOTX.</p>
      <ConnectionField label="Client MCP" value={window.location.origin + '/mcp/client'} action="Скопировать адрес" />
      {admin && <ConnectionField label="Administrative MCP" value={window.location.origin + '/mcp/admin'}
        action="Скопировать адрес администратора" />}
      <p>Вводите только код из своего браузера. Не используйте коды, которые вам прислали.</p>
      <label className={styles.fieldLabel}>Код подключения
        <span className={styles.fieldInput}>
          <input autoComplete="off" spellCheck={false} value={code}
            onChange={(event: ChangeEvent<HTMLInputElement>): void => setCode(event.target.value.trim().toUpperCase())} />
        </span>
      </label>
      <Button type="submit" disabled={!validAgentCode(code)}>Проверить запрос</Button>
    </form> : <Button onClick={(): void => setGuide(true)}>
      {!active.length && agents.items.length ? 'Выдать доступ заново' : 'Подключить агента'}
    </Button>}
    {!!history.length && <><h2>Решения</h2>{history.map(link)}</>}
    {!intents && !unavailable && <Link className={styles.intent} to="/integrations/mcp">Все поручения</Link>}
    <Button variant="secondary" onClick={(): void => void navigate('/profile')}>К профилю</Button>
  </section>;
}
