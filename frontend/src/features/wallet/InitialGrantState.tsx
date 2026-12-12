import {useState} from 'react';
import type {ReactElement} from 'react';
import type {AppDataSource} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import styles from '../../pages/Pages.module.css';

export function InitialGrantState({source}: {source: Pick<AppDataSource, 'checkInitialGrant'>}): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function check(): Promise<void> {
    if (busy) return;
    setBusy(true);
    const result = await source.checkInitialGrant();
    setBusy(false);
    setError(!result.ok);
  }
  return <div className={styles.page}>
    <p className={styles.caption}>Стартовое начисление пока недоступно.</p>
    {error && <p role="alert">Не удалось проверить начисление. Попробуйте ещё раз.</p>}
    <Button busy={busy} onClick={() => void check()}>Проверить начисление</Button>
  </div>;
}
