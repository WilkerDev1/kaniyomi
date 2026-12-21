import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { RootErrorBoundary } from './components/RootErrorBoundary';
import { startInputModality } from './lib/inputModality';
import { startSettingsRuntime } from './views/settings/runtime';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('Kaniyomi: #root no encontrado');

// Before the first render: theme, PIN lock, clear-cache-on-launch and automatic backups.
startSettingsRuntime();
startInputModality();

createRoot(root).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
