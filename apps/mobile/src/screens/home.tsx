import { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { persianMessage, type CurrentUser, type LoadResponse, type Page } from '../api';
import type { AppContext } from '../app-module';
import { formatIrr, formatLoadStatus } from '../format';
import { LoadFormScreen } from './load-form';
import { LoadDetailScreen } from './load-detail';
import { OffersScreen } from './offers';
import { ProfileScreen } from './profile';
import { TripsScreen } from './trips';

type Screen = 'home' | 'new-load' | 'loads-mine' | 'loads-matching' | 'offers' | 'trips' | 'detail' | 'profile';

interface Props {
  context: AppContext;
}

const SHIPPER_ROLES = new Set(['individual_shipper', 'company_shipper']);
const DRIVER_ROLES = new Set(['driver']);

export function HomeScreen({ context }: Props) {
  const { me } = context;
  const role = me?.role ?? 'driver';
  const isShipper = SHIPPER_ROLES.has(role);
  const isDriver = DRIVER_ROLES.has(role);

  const [active, setActive] = useState<Screen>('home');
  const [selectedLoad, setSelectedLoad] = useState<LoadResponse | null>(null);
  const [loads, setLoads] = useState<LoadResponse[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchOwnLoads = useCallback(async () => {
    const page = await context.client.get<Page<LoadResponse>>('/loads/mine?limit=50');
    setLoads(page.items);
  }, [context.client]);

  const fetchMatching = useCallback(async () => {
    // Shows the platform that matching exists; the real vehicle selection is
    // part of the driver flow after vehicle registration.
    const page = await context.client.get<Page<LoadResponse>>('/loads/matching?limit=50');
    setLoads(page.items);
  }, [context.client]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      if (isShipper) {
        await fetchOwnLoads();
      } else {
        await fetchMatching();
      }
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setRefreshing(false);
    }
  }, [isShipper, fetchOwnLoads, fetchMatching]);

  useEffect(() => {
    if (active === 'loads-mine' || active === 'loads-matching') {
      void refresh();
    }
  }, [active, refresh]);

  const openLoad = (load: LoadResponse) => {
    setSelectedLoad(load);
    setActive('detail');
  };

  function renderLoad({ item }: { item: LoadResponse }) {
    return (
      <Pressable style={styles.card} onPress={() => openLoad(item)}>
        <Text style={styles.cardTitle}>{item.cargoTitle}</Text>
        <Text style={styles.cardRoute}>
          {item.pickupProvince} ← {item.deliveryProvince}
        </Text>
        <View style={styles.cardRow}>
          <Text style={styles.cardBadge}>{formatLoadStatus(item.status)}</Text>
          <Text style={styles.cardAmount}>{formatIrr(item.fare.amount)}</Text>
        </View>
      </Pressable>
    );
  }

  if (active === 'new-load') {
    return (
      <LoadFormScreen
        context={context}
        onSaved={(load) => {
          setSelectedLoad(load);
          setActive('detail');
        }}
        onBack={() => setActive(isShipper ? 'loads-mine' : 'home')}
      />
    );
  }

  if (active === 'loads-mine' || active === 'loads-matching') {
    return (
      <View style={styles.flex}>
        <Header
          title={active === 'loads-mine' ? 'بارهای من' : 'بارهای مسیر'}
          onBack={() => setActive('home')}
          action={
            isShipper ? (
              <Pressable onPress={() => setActive('new-load')} style={styles.headerAction}>
                <Text style={styles.headerActionText}>+ بار جدید</Text>
              </Pressable>
            ) : undefined
          }
        />
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}
        <FlatList
          data={loads}
          keyExtractor={(load) => load.id}
          renderItem={renderLoad}
          contentContainerStyle={styles.list}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
          }
          ListEmptyComponent={
            refreshing ? undefined : <Text style={styles.empty}>هنوز باری نیست.</Text>
          }
        />
      </View>
    );
  }

  if (active === 'offers') {
    return <OffersScreen context={context} onBack={() => setActive('home')} />;
  }

  if (active === 'trips') {
    return <TripsScreen context={context} onBack={() => setActive('home')} />;
  }

  if (active === 'profile') {
    return <ProfileScreen context={context} onBack={() => setActive('home')} />;
  }

  if (active === 'detail' && selectedLoad !== null) {
    return (
      <LoadDetailScreen
        context={context}
        load={selectedLoad}
        onBack={() => setActive(isShipper ? 'loads-mine' : 'loads-matching')}
      />
    );
  }

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={styles.home}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
    >
      <Text style={styles.greeting}>
        سلام، {(me as CurrentUser | null)?.phone ?? ''}
      </Text>
      <Text style={styles.roleLabel}>{isShipper ? 'صاحب بار' : isDriver ? 'راننده' : 'کاربر'}</Text>
      {me?.kycStatus === 'pending' ? (
        <Text style={styles.notice}>پرونده احراز هویت شما در انتظار بررسی است.</Text>
      ) : null}
      {me?.kycStatus === null || me?.kycStatus === undefined ? (
        <Text style={styles.notice}>هنوز پرونده احراز هویت ندارید.</Text>
      ) : null}

      <View style={styles.menu}>
        {isShipper ? (
          <>
            <MenuRow title="بارهای من" body="فهرست بارهای ثبت‌شده" onPress={() => setActive('loads-mine')} />
            <MenuRow title="سفرها" body="وضعیت سفرهای در جریان" onPress={() => setActive('trips')} />
            <MenuRow title="پیشنهادها" body="پیشنهادهای راننده‌ها" onPress={() => setActive('offers')} />
          </>
        ) : (
          <>
            <MenuRow title="بارهای مسیر" body="بارهای باز مناسب خودرو‌ها" onPress={() => setActive('loads-matching')} />
            <MenuRow title="سفرها" body="سفرهای من" onPress={() => setActive('trips')} />
            <MenuRow title="پیشنهادهای من" body="پیشنهادهای ثبت‌شده" onPress={() => setActive('offers')} />
          </>
        )}
        {isDriver ? (
          <MenuRow title="مدارک من" body="احراز هویت، وسایل نقلیه و مدارک" onPress={() => setActive('profile')} />
        ) : null}
      </View>

      <Pressable style={styles.signOut} onPress={context.signOut}>
        <Text style={styles.signOutText}>خروج</Text>
      </Pressable>
    </ScrollView>
  );
}

function Header(props: {
  title: string;
  onBack: () => void;
  action?: React.ReactNode;
}) {
  return (
    <View style={styles.header}>
      <Pressable onPress={props.onBack} hitSlop={12}>
        <Text style={styles.back}>‹</Text>
      </Pressable>
      <Text style={styles.headerTitle}>{props.title}</Text>
      <View style={styles.headerAction}>{props.action}</View>
    </View>
  );
}

function MenuRow(props: { title: string; body: string; onPress: () => void }) {
  return (
    <Pressable style={styles.menuRow} onPress={props.onPress}>
      <View style={{ flex: 1 }}>
        <Text style={styles.menuTitle}>{props.title}</Text>
        <Text style={styles.menuBody}>{props.body}</Text>
      </View>
      <Text style={styles.menuChevron}>‹</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#f6f7fb' },
  home: { padding: 20 },
  greeting: { fontSize: 24, fontWeight: '700', color: '#0f1b3d' },
  roleLabel: { fontSize: 14, color: '#5a6478', marginBottom: 12 },
  notice: { backgroundColor: '#fff7e6', color: '#8a5b00', padding: 12, borderRadius: 10, marginBottom: 12 },
  menu: { gap: 12, marginTop: 8 },
  menuRow: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 18,
    flexDirection: 'row',
    alignItems: 'center',
  },
  menuTitle: { fontSize: 17, fontWeight: '600', color: '#0f1b3d' },
  menuBody: { fontSize: 13, color: '#5a6478', marginTop: 4 },
  menuChevron: { fontSize: 26, color: '#c3c9d6', transform: [{ scaleX: -1 }] },
  signOut: { marginTop: 28, alignItems: 'center', padding: 14 },
  signOutText: { color: '#b3261e', fontSize: 15 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderBottomColor: '#e5e8f0',
  },
  back: { fontSize: 32, color: '#0f1b3d', lineHeight: 32 },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '700', color: '#0f1b3d' },
  headerAction: { minWidth: 72, alignItems: 'flex-end' },
  headerActionText: { color: '#1d4ed8', fontSize: 15, fontWeight: '600' },
  error: { color: '#b3261e', padding: 16, textAlign: 'center' },
  list: { padding: 16, gap: 12 },
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  cardRoute: { fontSize: 14, color: '#5a6478', marginTop: 4 },
  cardRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 },
  cardBadge: { color: '#1d4ed8', fontSize: 13 },
  cardAmount: { color: '#0f1b3d', fontSize: 15, fontWeight: '700' },
  empty: { color: '#7a8296', textAlign: 'center', marginTop: 40 },
});
