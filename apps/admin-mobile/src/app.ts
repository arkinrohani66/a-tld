// Placeholder module so the workspace typechecks before the UI phase.
// The Expo UI lands in the mobile phase; this file only fixes the app identity.
export const ADMIN_MOBILE_APP = {
  name: 'TLD Admin',
  audience: ['staff'],
  dataAccess: 'nest-api-and-contracts',
} as const;
