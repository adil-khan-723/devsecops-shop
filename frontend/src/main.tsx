import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api';
import { App } from './App';
import { oidcAuth } from './auth';
import { createCart } from './cart';
import { loadConfig } from './config';
import './styles.css';

async function start() {
  const container = document.getElementById('root');
  if (!container) return;
  const root = createRoot(container);
  try {
    const config = await loadConfig();
    root.render(
      <StrictMode>
        <App config={config} auth={oidcAuth(config.oidc)} api={createApi(config.apiBase)} cart={createCart()} />
      </StrictMode>,
    );
  } catch (e) {
    root.render(
      <main>
        <h1>The shop can't start</h1>
        <p className="error">{e instanceof Error ? e.message : String(e)}</p>
      </main>,
    );
  }
}

void start();
