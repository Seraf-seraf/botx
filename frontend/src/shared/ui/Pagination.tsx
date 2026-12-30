import {useState} from 'react';
import type {ReactElement} from 'react';
import {useLocation, useSearchParams} from 'react-router-dom';
import {Icon} from './Icon';
import styles from './Pagination.module.css';

interface PageHistory {
  cursor: string;
  previous: string[];
  scope: string | undefined;
}

type Props = {
  next: string | undefined;
  label?: string;
  loading?: boolean;
  scope?: string;
} & (
  | {local: true; cursor: string; onChange: (cursor: string) => void}
  | {local?: false; param?: string; cursor?: string}
);

export function Pagination(props: Props): ReactElement | null {
  const {next, label = 'Страницы списка', loading, scope} = props;
  const [params, setParams] = useSearchParams();
  const {state} = useLocation();
  const [localHistory, setLocalHistory] = useState<PageHistory>();
  const param = props.local ? '' : props.param ?? 'cursor';
  const cursor = props.cursor ?? params.get(param) ?? '';
  const history: PageHistory | undefined = props.local ? localHistory : state?.pagination?.[param];
  // The API only supplies a forward cursor. Keep the visited path with the list.
  const previous = cursor && history?.cursor === cursor && history.scope === scope ? history.previous : [];
  const back = previous.at(-1);
  const returning = loading && history?.cursor === '' && history.scope === scope;
  if (!cursor && !next && !returning) return null;

  const go = (target: string, stack: string[]): void => {
    const page = {cursor: target, previous: stack, scope};
    if (props.local) {
      setLocalHistory(page);
      props.onChange(target);
      return;
    }
    const query = new URLSearchParams(params);
    if (target) query.set(param, target);
    else query.delete(param);
    const pagination = {...state?.pagination, [param]: page};
    void setParams(query, {replace: true, state: {...state, pagination}});
  };
  const first = Boolean(cursor && back === undefined);
  return <nav className={styles.pagination} aria-label={label} aria-busy={loading}>
    <button type="button" disabled={loading || !cursor} aria-label={first ? 'В начало списка' : 'Предыдущая страница'}
      onClick={(): void => go(back ?? '', previous.slice(0, -1))}>
      <Icon name="chevron-right" size={16} />{first ? 'В начало' : 'Предыдущая'}
    </button>
    <button type="button" disabled={loading || !next} aria-label="Следующая страница"
      onClick={(): void => {if (next) go(next, [...previous, cursor]);}}>
      Следующая<Icon name="chevron-right" size={16} />
    </button>
  </nav>;
}
