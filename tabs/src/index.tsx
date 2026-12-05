import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import {
  EventType,
  EventMessage,
  AuthenticationResult,
  PublicClientApplication,
} from '@azure/msal-browser';
import { MsalProvider } from '@azure/msal-react';
import { BrowserRouter as Router } from 'react-router-dom';
import { ThemeProvider } from '@fluentui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { theme } from './styles/Theme';
import App from './App';
import { ConfigurationError } from './services/authConfig';
import { getMsalInstance } from './services/msalClient';
import { getBasePath } from './services/appLocation';
import {
  isSilentSignInResponse,
  relaySilentSignInResponse,
} from './services/silentSignIn';
import {
  isSignOutPopupResponse,
  relaySignOutPopupResponse,
} from './services/signOutPopup';
import { startAccountGuard } from './services/accountGuard';
import { CacheProvider } from './utils/CacheContext';
import { queryClient } from './query/queryClient';

const container = document.getElementById('root');

if (!container) {
  throw new Error('The application root element is missing.');
}

const root = ReactDOM.createRoot(container);

const renderApp = (msalInstance: PublicClientApplication) => {
  root.render(
    <QueryClientProvider client={queryClient}>
      <MsalProvider instance={msalInstance}>
        <CacheProvider>
          <Router basename={getBasePath()}>
            <ThemeProvider theme={theme}>
              <App pca={msalInstance} />
            </ThemeProvider>
          </Router>
        </CacheProvider>
      </MsalProvider>
    </QueryClientProvider>,
  );
};

// Only a ConfigurationError's message is shown. It names the missing
// environment variable and never its value, so a misconfigured deployment is
// not a blank error; anything else (MSAL internals, network failures) could
// leak detail that does not belong onscreen.
const renderStartupError = (error: unknown) => {
  const detail = error instanceof ConfigurationError ? error.message : null;

  root.render(
    <main role="alert">
      <h1>Zaplie could not start</h1>
      {detail && <p>{detail}</p>}
      <p>Reload the page to try signing in again.</p>
      <button type="button" onClick={() => window.location.reload()}>
        Reload
      </button>
    </main>,
  );
};

export const initializeApp = async () => {
  let msalInstance: PublicClientApplication;

  // Only a broken MSAL instance is fatal: without one there is no app to show.
  try {
    msalInstance = getMsalInstance();
    await msalInstance.initialize();
  } catch (error) {
    console.error('Zaplie startup failed', error);
    renderStartupError(error);
    return;
  }

  // A rejected redirect is not fatal. Declining consent lands on
  // /auth-end?error=access_denied, and AuthEnd still has to mount so it can
  // call notifyFailure -- replacing the SPA with a startup error would leave
  // the Teams authentication popup hanging until it is closed by hand.
  try {
    const response = await msalInstance.handleRedirectPromise();
    if (response) {
      msalInstance.setActiveAccount(response.account);
    } else if (!msalInstance.getActiveAccount()) {
      // Only pick a default when nothing is active yet: several accounts can
      // be cached in localStorage, and overwriting the chosen one would let
      // the LNbits gateway acquire a token for the wrong identity.
      const accounts = msalInstance.getAllAccounts();
      if (accounts.length > 0) {
        msalInstance.setActiveAccount(accounts[0]);
      }
    }
  } catch (error) {
    console.error('Zaplie could not complete the sign-in redirect', error);
  }

  msalInstance.addEventCallback((event: EventMessage) => {
    if (event.eventType === EventType.LOGIN_SUCCESS && event.payload) {
      const payload = event.payload as AuthenticationResult;
      msalInstance.setActiveAccount(payload.account);
    }
  });

  // After the redirect handling, so the account a redirect just signed in is
  // the one pinned. The Teams sign-in pop-up pages set the active account as
  // their job and make no API writes: no guard there.
  if (!/\/auth-(start|end)\/?$/.test(window.location.pathname)) {
    startAccountGuard(msalInstance);
  }

  renderApp(msalInstance);
};

// Exported so the startup sequence can be awaited in tests. The hidden iframe
// of a silent Teams sign-in and the Teams sign-out popup only hand their
// response back to the tab (the popup then closes); neither starts a second
// copy of the app.
const startup = (): Promise<void> => {
  if (isSilentSignInResponse()) {
    return relaySilentSignInResponse();
  }
  if (isSignOutPopupResponse()) {
    return relaySignOutPopupResponse();
  }
  return initializeApp();
};

export const startupComplete = startup();
