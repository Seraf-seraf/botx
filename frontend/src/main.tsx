import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {ConfiguredApp} from './app/App';
import './app/styles.css';

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing BOTX application root');
}

createRoot(root).render(
  <StrictMode>
    <ConfiguredApp />
  </StrictMode>,
);
