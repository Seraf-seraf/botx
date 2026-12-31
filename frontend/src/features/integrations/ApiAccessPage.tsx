import {useEffect, useRef, useState} from 'react';
import type {ReactElement, RefObject} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {ApiScope, AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {BotConnection, BotConnections, ConnectionResult, IntegrationsClient, SubmitIntegration} from '../../shared/data/integrations-client';
import type {RegisteredBot} from '../../shared/data/owner-contracts';
import {API_KEY_MASK} from '../../shared/data/demo-fixtures';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Icon} from '../../shared/ui/Icon';
import {apiFields, ScopeFields} from './ScopeFields';
import {ConnectionField} from './ConnectionField';
import styles from './Integrations.module.css';

type Stage = 'overview' | 'edit' | 'confirm-save' | 'confirm-revoke' | 'saving' | 'saved' | 'revoked' | 'error';

export function ApiAccessPage({snapshot, source, backRef, onHeaderChange}: {
  snapshot: AppSnapshot; source: AppDataSource; backRef: RefObject<(() => void) | undefined>;
  onHeaderChange: (header: {title: string; brand: string}) => void;
}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const ownerBot = snapshot.owner.bots.find((bot) => bot.botId === location.state?.ownerConnection);
  const ownerReturn = ownerBot ? `/owner/bots/${encodeURIComponent(ownerBot.botId)}/connections` : '/';
  const [stage, setStage] = useState<Stage>('overview');
  const [draft, setDraft] = useState<readonly ApiScope[]>(snapshot.integrations.api.scopes);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState('');
  const request = useRef('');
  const action = useRef<'save' | 'revoke'>('save');
  const inFlight = useRef(false);
  const heading = useRef<HTMLElement>(null);
  const returning = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const overviewEdit = useRef<HTMLButtonElement>(null);
  const overviewRevoke = useRef<HTMLButtonElement>(null);
  const returnTarget = useRef<'edit' | 'revoke' | undefined>(undefined);
  const backDisabled = stage === 'saving' || stage === 'error' && unknown;
  useScreenBackDisabled(backDisabled);
  useEffect(() => {
    onHeaderChange(stage === 'overview' && snapshot.integrations.api.connected ? {title: 'BOTX', brand: 'Интеграции'} : {title: 'Интеграции', brand: 'BOTX'});
    if (stage === 'overview' && returnTarget.current) {
      (returnTarget.current === 'edit' ? overviewEdit : overviewRevoke).current?.focus();
      returnTarget.current = undefined;
    } else if (returning.current && stage === 'edit') editButton.current?.focus();
    else if (stage !== 'overview') heading.current?.focus();
    returning.current = false;
  }, [stage, snapshot.integrations.api.connected, onHeaderChange]);
  useEffect(() => {
    backRef.current = (): void => {
      if (backDisabled) return;
      if (stage === 'confirm-save') { returning.current = true; setStage('edit'); }
      else if (stage === 'edit' || stage === 'confirm-revoke' || stage === 'saved' || stage === 'revoked' || stage === 'error') {
        if (stage !== 'error') returnTarget.current = stage === 'confirm-revoke' ? 'revoke' : 'edit';
        setStage('overview');
      }
      else void navigate(ownerReturn, {replace: true});
    };
    return () => { backRef.current = undefined; };
  }, [stage, backDisabled, backRef, navigate, ownerReturn]);
  async function submit(kind: 'save' | 'revoke'): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true; action.current = kind; request.current = crypto.randomUUID(); setStage('saving'); setError('');
    const result = await (kind === 'save' ? source.saveApiAccess(draft, request.current) : source.revokeApiAccess(request.current)).catch(() => ({ok: false as const, reason: 'unknown' as const}));
    inFlight.current = false;
    if (result.ok) { setDraft(result.access.scopes); setUnknown(false); setStage(kind === 'save' ? 'saved' : 'revoked'); }
    else { setUnknown(result.reason === 'unknown'); setError(result.reason === 'unknown' ? 'Результат операции пока неизвестен.' : 'Изменение не сохранено. Попробуйте снова.'); setStage('error'); }
  }
  async function check(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    const result = await source.checkApiAccess(request.current).catch(() => ({ok: false as const, reason: 'unknown' as const}));
    inFlight.current = false;
    if (result.ok) { setDraft(result.access.scopes); setUnknown(false); setStage(action.current === 'save' ? 'saved' : 'revoked'); }
    else setError('Не удалось проверить результат. Попробуйте снова.');
  }
  const header = (title: string, description?: string): ReactElement => <header ref={heading} tabIndex={-1}><h1>{title}</h1>{description && <p>{description}</p>}</header>;
  if (stage === 'saving') return <section key={stage} className={styles.page} aria-live="polite">{header('Сохраняем доступ', 'Дождитесь завершения операции.')}<Button busy>Сохраняем...</Button></section>;
  if (stage === 'error') return <section key={stage} className={styles.page} aria-live="polite">{header('Не удалось подтвердить доступ')}<p role="alert">{error}</p>{unknown ? <Button onClick={() => void check()}>Проверить результат</Button> : <Button onClick={() => setStage(action.current === 'save' ? 'confirm-save' : 'confirm-revoke')}>Назад</Button>}</section>;
  if (stage === 'saved' || stage === 'revoked') return <section key={stage} className={styles.page} aria-live="polite"><div className={styles.result}><span className={`${styles.resultIcon} ${stage === 'revoked' ? styles.revokedIcon : ''}`}><Icon name={stage === 'saved' ? 'check' : 'x'} /></span>{header(stage === 'saved' ? 'Доступ сохранён' : 'Ключ отозван', stage === 'saved' ? 'Новые запросы проверяются по актуальным полномочиям.' : 'Бот больше не может выполнять запросы с этим ключом.')}</div>{stage === 'revoked' && <div className={styles.card}><div className={styles.row}><span>Статус</span><strong className={styles.denied}>Отключён</strong></div></div>}<Button onClick={() => { returnTarget.current = 'edit'; setStage('overview'); }}>{stage === 'saved' ? 'К интеграции' : 'Назад к подключению'}</Button></section>;
  if (stage === 'confirm-revoke') return <section key={stage} className={`${styles.page} ${styles.confirm}`}>{header('Отозвать API-ключ?', ownerBot?.name ?? 'Study Bot')}<div className={styles.card}><strong className={styles.warning}>Бот потеряет доступ</strong><p>Новые запросы с этим ключом будут отклонены. Уже исполненные платежи сохранятся.</p></div><div className={styles.card}>{API_KEY_MASK}</div><Button onClick={() => void submit('revoke')}>Отозвать ключ</Button><Button variant="secondary" onClick={() => { returnTarget.current = 'revoke'; setStage('overview'); }}>Отмена</Button></section>;
  if (stage === 'confirm-save') return <section key={stage} className={`${styles.page} ${styles.confirm}`}>{header('Сохранить доступ?', 'Проверьте выбранные разрешения.')}<div className={styles.card}>{draft.map((scope) => <span key={scope}>{apiFields[scope]}</span>)}{draft.length === 0 && <span>Нет разрешений</span>}</div><Button onClick={() => void submit('save')}>Подтвердить</Button><Button variant="secondary" onClick={() => { returning.current = true; setStage('edit'); }}>Отмена</Button></section>;
  if (stage === 'edit') return <section key={stage} className={styles.page}>{header('Доступ бота', `${ownerBot?.name ?? 'Study Bot'} / HTTP API`)}<div className={styles.card}><ScopeFields scopes={draft} onChange={setDraft} scopeSet="demo" /></div><div className={styles.card}><strong>Права пользователя</strong><p>Запрос на оплату не означает разрешение на списание. Нужна авторизация платежа.</p></div><Button ref={editButton} onClick={() => setStage('confirm-save')}>Сохранить доступ</Button><Button variant="secondary" onClick={() => { returnTarget.current = 'edit'; setStage('overview'); }}>Отмена</Button></section>;
  if (!snapshot.integrations.api.connected) return <section key={stage} className={styles.page}>{header('Подключение бота', `${ownerBot?.name ?? 'Study Bot'} / HTTP API`)}<div className={styles.card}><strong className={styles.denied}>Ключ отозван</strong><p>Действующего API-ключа нет. Запросы с прежним ключом отклоняются.</p></div><Button ref={overviewEdit} onClick={() => { setDraft(snapshot.integrations.api.scopes); setStage('edit'); }}>Подключить заново</Button></section>;
  return <section key={stage} className={styles.page}>{header('Подключение бота')}<div className={styles.card}><div className={styles.status}><strong>{ownerBot?.name ?? 'Study Bot'}</strong><span>Подключён</span></div><p>Листинг на бирже не требуется.</p></div><div className={styles.card}><strong>API-ключ</strong><div className={styles.status}><span>{API_KEY_MASK}</span><small>Скрыт</small></div><small>Токен Telegram передавать не нужно.</small></div><div className={styles.card}><h2>Возможности</h2>{[{label: 'Выдача наград', help: 'Из собственного кошелька бота', scope: 'rewards'}, {label: 'Запрос оплаты', help: 'Пользователь подтверждает платёж', scope: 'payments'}, {label: 'Баланс и история', help: '', scope: 'history'}, {label: 'Переводы', help: 'Доступ к кошельку игрока требует отдельного разрешения', scope: 'transfers'}].map(({label, help, scope}) => <div className={styles.capability} key={scope}><div><strong>{label}</strong>{help && <small>{help}</small>}</div>{snapshot.integrations.api.scopes.includes(scope as ApiScope) && <Icon name="check" />}</div>)}</div><div className={styles.card}><strong>Webhook платежей</strong><p>Уведомление о завершённой операции</p></div><Button ref={overviewEdit} onClick={() => { setDraft(snapshot.integrations.api.scopes); setStage('edit'); }}>Настроить доступ</Button><Button ref={overviewRevoke} variant="secondary" onClick={() => setStage('confirm-revoke')}>Отозвать ключ</Button></section>;
}

interface Commands {
  client: IntegrationsClient;
  submit: SubmitIntegration;
}

const webhookSecretCharacters = 43;

function webhookUrlError(value: string): string | undefined {
  if (!value) return;
  const invalid = 'Укажите полный HTTPS-адрес, например https://example.org/hook.';
  if (!/^https:\/\/[^/?#]+/i.test(value) || /[\s\\]|%(?![\da-f]{2})/i.test(value)) return invalid;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid;
  }
  if (url.hash) return 'Уберите # и всё после него.';
  if (value.includes('?')) return 'Удалите знак ? и параметры после него.';
  if (url.username || url.password) return 'Уберите логин и пароль из адреса.';
  if (url.port) return 'Используйте порт 443 или уберите порт из адреса.';
  const host = url.hostname.replace(/\.$/, '');
  if ((!host.includes('.') && !host.startsWith('[')) || /\.(localhost|local|internal)$/.test(host)) {
    return 'Укажите публичный адрес сервера.';
  }
}

function WebhookForm({current, client, submit, cancel}: Commands & {current: BotConnection; cancel: () => void}): ReactElement {
  const [url, setUrl] = useState(current.webhookUrl ?? '');
  const [secret, setSecret] = useState('');
  const urlError = webhookUrlError(url);
  const canSave = Boolean(url) && !urlError && secret.length === webhookSecretCharacters && /^[A-Za-z0-9_-]+$/.test(secret);
  return <form className={styles.group} onSubmit={(event): void => {
    event.preventDefault();
    if (!canSave) return;
    submit(() => client.update(current, {webhook: {enabled: true, url, secret}}));
  }}>
    <h1>Уведомления о платежах</h1>
    <p>Укажите публичный HTTPS-адрес без параметров запроса. Для проверки подписи нужны 32 случайных байта в формате base64url без символов «=».</p>
    <label className={styles.fieldLabel}>URL уведомлений<span className={styles.fieldInput}>
      <input type="url" required aria-invalid={Boolean(urlError)} value={url} autoComplete="off"
        onChange={(event): void => setUrl(event.target.value)} />
    </span></label>
    {urlError && <p role="alert" className={styles.warning}>{urlError}</p>}
    <label className={styles.fieldLabel}>Секрет подписи<span className={styles.fieldInput}>
      <input type="password" required minLength={webhookSecretCharacters} maxLength={webhookSecretCharacters} autoComplete="new-password" value={secret}
        onChange={(event): void => setSecret(event.target.value)} />
    </span></label>
    <Button type="submit" disabled={!canSave}>
      Сохранить уведомления
    </Button>
    <Button variant="secondary" onClick={cancel}>Отмена</Button>
  </form>;
}

const deliveryStatus = {
  pending: 'Ожидает отправки', delivering: 'Отправляем', delivered: 'Доставлено',
  failed: 'Не удалось доставить', canceled: 'Отменено',
};

const dividendAccess = 'Через Bot2Bot MCP можно менять дивиденды только этого бота. Выплаты списываются из его кошелька.';

export function ConnectedApiAccess({bot, connections, client, submit}: Commands & {
  bot: RegisteredBot; connections: BotConnections;
}): ReactElement {
  const navigate = useNavigate();
  const current = connections.items.find((c: BotConnection): boolean => !c.revokedAt);
  const [stage, setStage] = useState<'view' | 'edit' | 'save' | 'rotate' | 'revoke' | 'hook'>('view');
  const [draft, setDraft] = useState<readonly ApiScope[]>(current?.scopes ?? []);
  const back = (): void => setStage('view');
  const edit = (): void => {setDraft(current?.scopes ?? []); setStage('edit');};
  const identity = <p>{bot.name} · @{bot.username} · Бот №{bot.botId}</p>;
  if (stage === 'edit') return <section className={styles.page}>
    <h1>Доступ бота</h1>
    {identity}
    <div className={styles.card}>
      <ScopeFields scopes={draft} onChange={setDraft} scopeSet="bot" />
    </div>
    <div className={styles.card}>
      <strong>Права пользователя</strong>
      <p>Платёж требует авторизации. Перевод из кошелька игрока доступен только с отдельным разрешением.</p>
    </div>
    <Button onClick={(): void => setStage('save')}>Сохранить доступ</Button>
    <Button variant="secondary" onClick={back}>Отмена</Button>
  </section>;
  if (stage === 'save' || stage === 'rotate') {
    const rotate = stage === 'rotate';
    const scopes = rotate && current ? current.scopes : draft;
    return <section className={`${styles.page} ${styles.confirm}`}>
      <h1>{rotate ? 'Заменить API-ключ?' : 'Сохранить доступ?'}</h1>
      {identity}
      <div className={styles.card}>
        {scopes.map((s: ApiScope): ReactElement => <span key={s}>{apiFields[s]}</span>)}
        {!scopes.length && <span>Нет разрешений</span>}
        {scopes.includes('dividends') && <p>{dividendAccess}</p>}
        {rotate && <strong className={styles.warning}>Текущий ключ сразу перестанет действовать.</strong>}
        {current?.webhookUrl && !scopes.includes('payments') && <p>Уведомления о платежах отключатся.</p>}
      </div>
      <Button onClick={(): void => submit(() => !current || rotate ? client.issue(bot.botId, scopes, current) :
        client.update(current, {scopes}))}>Подтвердить</Button>
      <Button variant="secondary" onClick={(): void => setStage(rotate ? 'view' : 'edit')}>Отмена</Button>
    </section>;
  }
  if (!current) return <section className={styles.page}>
    <h1>Подключение бота</h1>
    {identity}
    <div className={styles.card}>
      <strong>{connections.items.length ? 'Ключ отозван' : 'Действующего API-ключа нет'}</strong>
      <p>HTTP API и Bot2Bot MCP доступны без листинга на бирже.</p>
    </div>
    <Button onClick={edit}>{connections.items.length ? 'Подключить заново' : 'Создать ключ'}</Button>
  </section>;
  if (stage === 'revoke') return <section className={`${styles.page} ${styles.confirm}`}>
    <h1>Отозвать API-ключ?</h1>
    {identity}
    <div className={styles.card}>
      <strong>{current.mask}</strong>
      <p>Доступ по ключу, доступ Bot2Bot MCP и уведомления прекратятся. Проведённые платежи останутся в истории.</p>
    </div>
    <Button onClick={(): void => submit(() => client.update(current, 'revoke'))}>Отозвать ключ</Button>
    <Button variant="secondary" onClick={back}>Отмена</Button>
  </section>;
  if (stage === 'hook') return <section className={styles.page}>
    {identity}
    <WebhookForm current={current} client={client} submit={submit} cancel={back} />
  </section>;
  const delivery = current.lastDelivery;
  return <section className={styles.page}>
    <h1>Подключение бота</h1>
    <div className={styles.card}>
      <div className={styles.status}><strong>{bot.name}</strong><span>Подключён</span></div>
      <p>@{bot.username} · Бот №{bot.botId} · Подключение №{current.id}</p>
      <p>Листинг на бирже не требуется.</p>
    </div>
    <div className={styles.card}>
      <strong>API-ключ</strong>
      <div className={styles.status}><span>{current.mask}</span><small>Скрыт</small></div>
      <p>Токен Telegram передавать не нужно.</p>
    </div>
    <div className={styles.card}>
      <h2>Возможности</h2>
      {current.scopes.map((s: ApiScope): ReactElement => <div className={styles.capability} key={s}>
        <strong>{apiFields[s]}</strong><Icon name="check" />
      </div>)}
      {!current.scopes.length && <p>Нет разрешений</p>}
      <ConnectionField label="Bot2Bot MCP" value={window.location.origin + '/mcp/bot'} action="Скопировать адрес" />
      <p>В настройках агента выберите Bearer и укажите действующий API-ключ бота.</p>
      {current.scopes.includes('dividends') && <p>{dividendAccess}</p>}
    </div>
    <Button onClick={edit}>Настроить доступ</Button>
    <Button variant="secondary" onClick={(): void => setStage('rotate')}>Заменить ключ</Button>
    <div className={styles.card}>
      <h2>Webhook платежей</h2>
      <p>{current.webhookUrl || 'Уведомления отключены'}</p>
      {delivery && <p>Платёж №{delivery.paymentId} · {deliveryStatus[delivery.status]} · Попыток {delivery.attempts}
        <br />{new Date(delivery.updatedAt).toLocaleString('ru-RU')}</p>}
      {!connections.webhooksAvailable ? <p>Сервис уведомлений недоступен.</p> : !current.scopes.includes('payments')
        ? <p>Разрешите запросы оплаты, чтобы получать уведомления.</p>
        : <Button variant="secondary" onClick={(): void => setStage('hook')}>Настроить уведомления</Button>}
      {current.webhookUrl && <Button variant="secondary"
        onClick={(): void => submit(() => client.update(current, {webhook: {enabled: false}}))}>Отключить уведомления</Button>}
      <Button variant="secondary" onClick={(): void => void navigate('/owner/bots/' + bot.botId + '/connections',
        {replace: true})}>Обновить статус</Button>
    </div>
    <Button variant="secondary" onClick={(): void => setStage('revoke')}>Отозвать ключ</Button>
  </section>;
}

export function ApiAccessResult({result}: {result: ConnectionResult}): ReactElement {
  const navigate = useNavigate();
  const {connection: c, kind, key} = result;
  const revoked = kind === 'key_revoke';
  const issue = kind === 'key_issue' || kind === 'key_rotate';
  const [copy, setCopy] = useState('');
  if (c.audience !== 'http') return <p role="alert">Подключение недоступно.</p>;
  return <section className={styles.page} aria-live="polite">
    <div className={styles.result}>
      <span className={`${styles.resultIcon} ${revoked ? styles.revokedIcon : ''}`}>
        <Icon name={revoked ? 'x' : 'check'} />
      </span>
      <h1>{revoked ? 'Ключ отозван' : 'Доступ сохранён'}</h1>
      <p>Бот №{c.botId} · Подключение №{c.id}</p>
      <p>{revoked ? 'Бот больше не может выполнять запросы с этим ключом.' :
        'Новые запросы проверяются по актуальным полномочиям.'}</p>
    </div>
    {issue && key ? <div className={styles.card}>
      <strong className={styles.warning}>Сохраните ключ сейчас. Повторно его увидеть нельзя.</strong>
      <code className={styles.secret}>{key}</code>
      {navigator.clipboard && <Button variant="secondary" onClick={(): void => {
        void navigator.clipboard.writeText(key).then((): void => setCopy('Скопировано'),
          (): void => setCopy('Выделите ключ и скопируйте вручную.'));
      }}>Скопировать ключ</Button>}
      {copy && <p>{copy}</p>}
    </div> : <div className={styles.card}>
      <strong>{c.mask}</strong>
      {issue && <p>Ключ уже выдан. Если вы его не сохранили, замените ключ.</p>}
    </div>}
    <Button onClick={(): void => void navigate('/owner/bots/' + c.botId + '/connections', {replace: true})}>
      {revoked ? 'Назад к подключению' : 'К интеграции'}
    </Button>
  </section>;
}
