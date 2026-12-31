import type {ReactElement} from 'react';
import type {ApiScope} from '../../shared/data/contracts';
import {Icon} from '../../shared/ui/Icon';
import styles from './Integrations.module.css';

const demoFields = {
  quotes: 'Котировки', history: 'Своя история', rewards: 'Награды', payments: 'Запросы оплаты', transfers: 'Переводы',
};
export const apiFields: Record<ApiScope, string> = {
  ...demoFields, refunds: 'Возвраты', publications: 'Публикации', dividends: 'Управление дивидендами',
};

export function ScopeFields({scopes, onChange, scopeSet}: {
  scopes: readonly ApiScope[]; onChange: (scopes: readonly ApiScope[]) => void;
  scopeSet: 'demo' | 'bot';
}): ReactElement {
  const fields: Record<string, string> = scopeSet === 'bot' ? apiFields : demoFields;
  return <fieldset className={styles.scopes}>
    <legend className={styles.visuallyHidden}>Разрешённые действия</legend>
    {(Object.keys(fields) as ApiScope[]).map((scope: ApiScope): ReactElement =>
      <label className={styles.scope} key={scope}>
        <span>{apiFields[scope]}</span>
        <input type="checkbox" checked={scopes.includes(scope)}
          onChange={(event): void => onChange(event.target.checked
            ? [...scopes, scope] : scopes.filter((item: ApiScope): boolean => item !== scope))} />
        <span>{scopes.includes(scope) ? 'Разрешено' : 'Запрещено'}</span>
      </label>)}
    <div className={styles.scope}><span>Чужие средства без согласия</span><span className={styles.denied}>Запрещено</span></div>
  </fieldset>;
}

export function AgentRights({admin = false}: {admin?: boolean}): ReactElement {
  const rights = admin ? [
    ['Чтение данных', 'Доступные администратору сводки, аудит, заявки и рынки'],
    ['Управление биржей', 'Листинг, торги, настройки и комиссии с вашим подтверждением'],
    ['Дивиденды ботов', 'Изменение настроек любого бота с вашим подтверждением'],
    ['Эмиссия и корректировки BC', 'Только после вашего подтверждения каждой операции'],
  ] : [
    ['Чтение данных', 'Всё, что доступно вашему аккаунту игрока'],
    ['Покупка и продажа', 'По запросу, с подтверждением каждой сделки'],
    ['Переводы и голосование', 'Агент может переводить BC и голосовать от вашего имени'],
    ['Оплата', 'Агент может авторизовать платёж по запросу'],
  ];
  return <div className={styles.card}>
    <h2>Разрешённые действия</h2>
    {rights.map(([label, help]): ReactElement => <div key={label} className={styles.capability}>
      <div><strong>{label}</strong><small>{help}</small></div><Icon name="check" />
    </div>)}
  </div>;
}
