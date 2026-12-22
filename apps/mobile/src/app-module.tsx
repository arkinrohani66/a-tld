import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { createApiClient, type ApiClient, type CurrentUser, type Session } from './api';
import { API_BASE_URL } from './config';
import { LoginScreen } from './screens/login';
import { HomeScreen } from './screens/home';

/**
 * Session storage is in memory for this phase: a reload signs the user out
 * again. Persistent storage (SecureStore) is a later phase; nothing here ever
 * persists a token to disk.
 */
export interface AppContext {
  client: ApiClient;
  session: Session | null;
  me: CurrentUser | null;
  signIn: (session: Session) => void;
  signOut: () => void;
  refreshMe: () => Promise<void>;
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [booting, setBooting] = useState(false);

  const client = useMemo(
    () =>
      createApiClient({
        baseUrl: API_BASE_URL,
        getSession: () => session,
        onUnauthorized: () => {
          setSession(null);
          setMe(null);
        },
      }),
    [session],
  );

  const refreshMe = useCallback(async () => {
    if (session === null) {
      return;
    }
    setBooting(true);
    try {
      setMe(await client.get<CurrentUser>('/me'));
    } finally {
      setBooting(false);
    }
  }, [client, session]);

  useEffect(() => {
    if (session !== null && me === null) {
      void refreshMe();
    }
  }, [session, me, refreshMe]);

  const context: AppContext = {
    client,
    session,
    me,
    signIn: (next) => {
      setSession(next);
      setMe(null);
    },
    signOut: () => {
      setSession(null);
      setMe(null);
    },
    refreshMe,
  };

  if (booting && me === null) {
    return (
      <View style={styles.boot}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return session === null ? <LoginScreen context={context} /> : <HomeScreen context={context} />;
}

const styles = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
