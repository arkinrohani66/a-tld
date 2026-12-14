// Placeholder module so the workspace typechecks before the UI phase.
// The Expo UI lands in the mobile phase; this file only fixes the app identity.
export const MOBILE_APP = {
  name: 'TLD',
  audience: ['shipper', 'driver'],
  dataAccess: 'nest-api-and-contracts',
} as const;
