# Gavel Cloudflare Worker

Public BSC mainnet deployment for ANTB + NVDAB. The Worker serves the built React app and provides
the API/RFQ relay that the app expects.

- Static app: `../mockup/app` (built by `cd app && npm run build`)
- API: `/api/config`, `/api/runtime.js`, `/api/prices`, `/api/oracle`, `/api/rfq/*`
- Relay state: Durable Object `Relay` (one global instance, persistent storage)
- Atlas key: Worker secret `ATLAS_API_KEY`
- Optional relay reset: Worker secret `RESET_TOKEN`; send `x-reset-token` to `POST /api/rfq/reset`

## Deploy

```bash
cd worker
npm install

cd ../app
npm run build

cd ../worker
npx wrangler secret put ATLAS_API_KEY
# optional but useful for clearing the relay during testing:
npx wrangler secret put RESET_TOKEN

npx wrangler deploy
```

The deploy prints the `*.workers.dev` URL. The app is served at `/`; `/app/*` redirects to `/`.

## Local development

```bash
cd worker
cp .dev.vars.example .dev.vars
# fill ATLAS_API_KEY
npx wrangler dev
```

Wrangler serves the assets from `../mockup/app`, so build the app first.

## Notes

- The app is configured for chain 56, Gavel `0x44feac45693df2dacd7027964bb251bbf409dcc7`,
  ANTB feed `1169`, NVDAB feed `1005`.
- The faucet is disabled (`demo: false`).
- The Worker verifies EIP-712 request/quote signatures before storing them in the Durable Object.
- Static responses are served with a CSP allowing only the app origin and the configured BSC RPC.
