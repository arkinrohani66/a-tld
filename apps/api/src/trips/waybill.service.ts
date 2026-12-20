import type { SupabaseClient } from '@supabase/supabase-js';

import { tripNotFound } from './trips.service.js';
import {
  renderWaybill,
  type WaybillDocument,
  type WaybillParty,
} from './waybill.pdf.js';

/**
 * Assembles the internal waybill from rows the caller can already see.
 *
 * Every read runs on the caller's own client, so row-level security is the
 * access decision: a shipper reads their own trip and load, a driver reads the
 * trip they drive, and staff reads what their role allows. Nothing here widens
 * visibility; a missing join row simply prints as «ثبت نشده».
 */

interface TripRow {
  id: string;
  offer_id: string;
  load_id: string;
  driver_id: string;
  trip_status: string;
  tare_weight_kg: string | null;
  laden_weight_kg: string | null;
}

interface LoadRow {
  shipper_id: string;
  cargo_title: string;
  cargo_description: string | null;
  weight_kg: number | null;
  pickup_province: string;
  pickup_city: string;
  pickup_address: string | null;
  delivery_province: string;
  delivery_city: string;
  delivery_address: string | null;
  amount_irr: string | number;
  currency: string;
}

interface OfferRow {
  vehicle_id: string;
  trailer_id: string | null;
}

interface PartyRow {
  id: string;
  phone: string;
}

interface KycRow {
  user_id: string;
  full_name: string | null;
  company_name: string | null;
}

interface VehicleRow {
  id: string;
  plate_text: string;
  vehicle_type: string | null;
}

async function one<T>(work: PromiseLike<{ data: unknown; error: unknown }>): Promise<T | null> {
  const { data, error } = await work;
  if (error !== null && error !== undefined) {
    // A join row the caller may not see is not an error for a printable
    // document; only a real database failure is.
    throw error;
  }

  return (data ?? null) as T | null;
}

function place(province: string, city: string, address: string | null): string {
  const base = `${province}، ${city}`;

  return address === null || address.trim() === '' ? base : `${base}، ${address.trim()}`;
}

async function party(
  client: SupabaseClient,
  role: string,
  userId: string,
): Promise<WaybillParty> {
  const user = await one<PartyRow>(
    client.from('users').select('id, phone').eq('id', userId).maybeSingle(),
  );
  const kyc = await one<KycRow>(
    client.from('kyc_records').select('user_id, full_name, company_name').eq('user_id', userId).maybeSingle(),
  );

  return {
    role,
    name: kyc?.full_name ?? null,
    phone: user?.phone ?? null,
    company: kyc?.company_name ?? null,
  };
}

export async function buildWaybill(
  client: SupabaseClient,
  tripId: string,
  now: Date,
): Promise<WaybillDocument> {
  const trip = await one<TripRow>(
    client
      .from('trips')
      .select('id, offer_id, load_id, driver_id, trip_status, tare_weight_kg, laden_weight_kg')
      .eq('id', tripId)
      .maybeSingle(),
  );

  if (trip === null) {
    throw tripNotFound();
  }

  const load = await one<LoadRow>(
    client
      .from('loads')
      .select(
        'shipper_id, cargo_title, cargo_description, weight_kg, pickup_province, pickup_city, pickup_address, delivery_province, delivery_city, delivery_address, amount_irr, currency',
      )
      .eq('id', trip.load_id)
      .maybeSingle(),
  );

  if (load === null) {
    // The trip is visible but its load is not: refuse rather than print a
    // waybill with an invented shipper or route.
    throw tripNotFound();
  }

  const offer = await one<OfferRow>(
    client.from('offers').select('vehicle_id, trailer_id').eq('id', trip.offer_id).maybeSingle(),
  );

  const vehicle =
    offer === null
      ? null
      : await one<VehicleRow>(
          client.from('vehicles').select('id, plate_text, vehicle_type').eq('id', offer.vehicle_id).maybeSingle(),
        );

  const shipper = await party(client, 'صاحب بار', load.shipper_id);
  const driver = await party(client, 'راننده', trip.driver_id);

  return renderWaybill({
    tripId: trip.id,
    issuedAt: now,
    tripStatus: trip.trip_status,
    shipper,
    driver,
    load: {
      cargoTitle: load.cargo_title,
      cargoDescription: load.cargo_description,
      weightKg: load.weight_kg,
      pickup: place(load.pickup_province, load.pickup_city, load.pickup_address),
      delivery: place(load.delivery_province, load.delivery_city, load.delivery_address),
    },
    vehicle: {
      plateText: vehicle?.plate_text ?? null,
      vehicleType: vehicle?.vehicle_type ?? null,
      trailerPlateText: null,
    },
    fare: { amountIrr: String(load.amount_irr), currency: load.currency },
    tareWeightKg: trip.tare_weight_kg,
    ladenWeightKg: trip.laden_weight_kg,
    consignmentNoteNumber: null,
    issuingCompany: null,
  });
}
