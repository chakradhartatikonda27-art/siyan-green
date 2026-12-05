# siyan-green — GREENOS Nursery ERP

Fullstack nursery ERP application built with zero external runtime dependencies using Node.js (`node:http`, `node:sqlite`) and a vanilla botanical SPA preserving the exact GREENOS UI/UX.

## Quick Start

```bash
npm start     # Starts server on http://127.0.0.1:3000
npm test      # Runs automated API & SQLite integration tests
npm run seed  # Resets and re-seeds data/greenos.db
```

## Demo Staff Accounts (OTP or PIN `1234`)
- `9848000001` — Ravi Teja (`owner`)
- `9848000002` — Padmaja D. (`manager`, Visakhapatnam)
- `9848000003` — Divya S. (`reception`, Visakhapatnam)
- `9848000004` — Lakshmi K. (`worker`, Kadiyam)

## Docker Deployment

```bash
docker build -t greenos-erp .
docker run -d -p 3000:3000 -v greenos_data:/app/data -v greenos_uploads:/app/uploads --env-file .env greenos-erp
```
