import {useState} from 'react';
import type {FocusEvent, ReactElement} from 'react';
import {Button} from '../../shared/ui/Button';
import styles from './Integrations.module.css';

export function ConnectionField({label, value, action}: {label: string; value: string; action: string}): ReactElement {
  const [message, setMessage] = useState('');
  return <>
    <label className={styles.fieldLabel}>{label}
      <textarea className={styles.copyField} readOnly rows={2} spellCheck={false} value={value}
        onFocus={(event: FocusEvent<HTMLTextAreaElement>): void => event.currentTarget.select()} />
    </label>
    {navigator.clipboard && <Button variant="secondary" type="button" onClick={(): void => {
      void navigator.clipboard.writeText(value).then((): void => setMessage('Скопировано'),
        (): void => setMessage('Выделите текст и скопируйте вручную.'));
    }}>{action}</Button>}
    {message && <p role="status">{message}</p>}
  </>;
}
