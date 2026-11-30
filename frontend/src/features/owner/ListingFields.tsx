import type {ReactElement} from 'react';
import type {ListingDraftErrors, ListingDraftInput} from '../../shared/data/owner-contracts';
import styles from './ListingForm.module.css';

export function ListingFields({input, errors, onChange, onBlur, disabled}: {disabled: boolean; input: ListingDraftInput; errors: ListingDraftErrors; onChange: (field: keyof ListingDraftInput, value: string) => void; onBlur: (field: keyof ListingDraftInput) => void}): ReactElement {
  const field = (key: keyof ListingDraftInput, label: string): ReactElement => <label className={`${styles.field} ${key === 'description' ? styles.description : ''}`}>
    <span>{label}</span>
    {key === 'description' ? <textarea disabled={disabled} value={input[key]} onChange={(event) => onChange(key, event.target.value)} onBlur={() => onBlur(key)} aria-invalid={Boolean(errors[key])} /> :
      key === 'category' ? <select disabled={disabled} value={input[key]} onChange={(event) => onChange(key, event.target.value)} onBlur={() => onBlur(key)} aria-invalid={Boolean(errors[key])}><option value="">Выбрать</option><option>Образование</option><option>Развлечения</option><option>Сервисы</option><option>Другое</option></select> :
        <input disabled={disabled} value={input[key] ?? ''} onChange={(event) => onChange(key, event.target.value)} onBlur={() => onBlur(key)} aria-invalid={Boolean(errors[key])} />}
    {errors[key] && <span className={styles.error}>{errors[key]}</span>}
    {key === 'username' && !input.username && !errors.username && <span className={styles.hint}>Публичный username бота в Telegram</span>}
  </label>;
  return <>{field('username', 'Telegram username')}{field('name', 'Название')}{field('description', 'Описание')}{field('category', 'Категория')}{field('links', input.links ? 'Ссылка' : 'Ссылка · необязательно')}{(input.contact || input.name && input.description && input.category) && field('contact', 'Контакт для связи')}</>;
}
