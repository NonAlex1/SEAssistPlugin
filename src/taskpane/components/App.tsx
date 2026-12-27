import * as React from 'react';
import { FluentProvider, webLightTheme, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { AuthSetup } from './AuthSetup';
import { SEAssistForm } from './SEAssistForm';
import { CertificateNotice } from './CertificateNotice';
import { checkProxyHealth, clearTokenFromProxy } from '../services/sfApi';
import { clearToken, getToken, setToken } from '../services/storage';

const useStyles = makeStyles({
  root: { height: '100vh', overflowY: 'auto' },
  error: {
    padding: tokens.spacingHorizontalM,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
  },
  errorBox: {
    background: tokens.colorStatusDangerBackground1,
    padding: tokens.spacingVerticalS,
    borderRadius: tokens.borderRadiusMedium,
  },
});

type AppState = 'loading' | 'proxy-down' | 'auth' | 'ready';

export const App: React.FC = () => {
  const styles = useStyles();
  const [state, setState] = React.useState<AppState>('loading');
  const [sfCliAvailable, setSfCliAvailable] = React.useState(false);
  const [proxyPlatform, setProxyPlatform] = React.useState('');
  const [certOutdated, setCertOutdated] = React.useState(false);

  const bootstrap = React.useCallback(async () => {
    setState('loading');
    const health = await checkProxyHealth();
    if (!health.ok) {
      setState('proxy-down');
      return;
    }
    setSfCliAvailable(!!health.sfCliAvailable);
    setProxyPlatform(health.platform ?? '');
    setCertOutdated(!!health.certificate && health.certificate !== 'ok');
    if (health.authenticated) {
      setState('ready');
      return;
    }
    // Proxy is up but not authenticated — try restoring token from storage
    const storedToken = await getToken();
    if (storedToken) {
      try {
        const { saveTokenToProxy } = await import('../services/sfApi');
        await saveTokenToProxy(storedToken);
        setState('ready');
        return;
      } catch {
        await clearToken();
      }
    }
    setState('auth');
  }, []);

  React.useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // The proxy restarts itself after an update, so reconnect without a click.
  React.useEffect(() => {
    if (state !== 'proxy-down') return;
    const timer = setInterval(async () => {
      if ((await checkProxyHealth()).ok) bootstrap();
    }, 5000);
    return () => clearInterval(timer);
  }, [state, bootstrap]);

  const handleSignOut = async () => {
    await clearTokenFromProxy();
    await clearToken();
    setState('auth');
  };

  const handleSessionExpired = async () => {
    await clearToken();
    setState('auth');
  };

  if (state === 'loading') {
    return (
      <FluentProvider theme={webLightTheme}>
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 48 }}>
          <Spinner label="Starting up…" />
        </div>
      </FluentProvider>
    );
  }

  if (state === 'proxy-down') {
    return (
      <FluentProvider theme={webLightTheme}>
        <div className={styles.error}>
          <Text size={500} weight="semibold">Proxy not running</Text>
          <div className={styles.errorBox}>
            <Text size={200}>
              SE Assist can't reach its helper on your computer. It usually comes back by itself
              within a minute.
            </Text>
          </div>
          <Text size={200}>
            If it doesn't, restart your computer. The helper starts automatically when you sign in.
          </Text>
          <button onClick={bootstrap} style={{ marginTop: 8 }}>Retry</button>
        </div>
      </FluentProvider>
    );
  }

  return (
    <FluentProvider theme={webLightTheme}>
      <div className={styles.root}>
        {certOutdated && <CertificateNotice platform={proxyPlatform} />}
        {state === 'auth' ? (
          <AuthSetup sfCliAvailable={sfCliAvailable} platform={proxyPlatform} onAuthenticated={() => setState('ready')} />
        ) : (
          <SEAssistForm onSignOut={handleSignOut} onSessionExpired={handleSessionExpired} />
        )}
      </div>
    </FluentProvider>
  );
};
