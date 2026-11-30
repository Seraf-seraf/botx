import type {ButtonHTMLAttributes, ReactElement, ReactNode, Ref} from 'react';
import {Icon} from './Icon';
import styles from './ui.module.css';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  variant?: 'primary' | 'secondary';
  busy?: boolean;
  busyIcon?: ReactNode;
}

export function Button({
  variant = 'primary', busy = false, busyIcon, disabled, type = 'button', className = '', children, ...props
}: ButtonProps): ReactElement {
  return (
    <button
      {...props}
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`${styles.button} ${styles[variant]} ${className}`}
    >
      {busy && <span aria-hidden="true" className={styles.spinner}>{busyIcon ?? <Icon name="history" size={20} />}</span>}
      {children}
    </button>
  );
}
