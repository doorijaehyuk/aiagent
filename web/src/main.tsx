import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { useStore } from './lib/store';
import { startSocket } from './lib/ws';
import { restoreSetupJobs } from './lib/setup';
import './styles.css';

void useStore.getState().bootstrap().then(restoreSetupJobs);
startSocket();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
