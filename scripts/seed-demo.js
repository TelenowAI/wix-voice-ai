// ─────────────────────────────────────────────────────────────────────────────
// scripts/seed-demo.js — seed a fake installed instance for LOCAL UI PREVIEW ONLY.
//
// This lets you open the settings page at:
//   http://localhost:3000/app?instanceId=demo-instance
// without going through a real Wix OAuth install. The refresh token is a dummy
// and will fail any real Wix API call — it's only here so the settings API
// recognizes the instance as "installed".
//
// DO NOT use in production. Run via `npm run dev:preview`.
// ─────────────────────────────────────────────────────────────────────────────

import { saveInstance, getInstance } from '../src/store.js';

const INSTANCE = 'demo-instance';

if (!getInstance(INSTANCE)) {
  saveInstance(INSTANCE, { refreshToken: 'wix_dummy_preview_refresh_token', siteId: 'demo-site' });
  console.log(`[seed] created demo instance ${INSTANCE} (dummy token — preview only)`);
} else {
  console.log(`[seed] demo instance ${INSTANCE} already present`);
}
