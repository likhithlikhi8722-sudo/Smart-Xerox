# SMART XEROX — Online Print Booking System

A zero-dependency, full-stack web application built with **Node.js**, built-in **SQLite** (`node:sqlite`), **Server-Sent Events (SSE)**, and a responsive **HTML/CSS/JS** frontend for college and campus print/Xerox shops.

---

## Problem Statement

Students frequently visit campus Xerox shops to print assignments, project reports, lab manuals, and lecture notes — resulting in long queues, manual specification communication, and delayed collections. Shop owners struggle to manage concurrent orders, compute accurate costs, and notify students when jobs are ready.

**SMART XEROX** provides:
1. A **Student Print Booking Portal** for PDF upload, specification selection, automatic cost calculation, and unique token generation.
2. A **Live Order Tracking View** where students check real-time status updates using their token number or Roll Number.
3. A **Shop Owner Dashboard** to manage incoming orders, update status (`Pending → Printing → Ready for Collection → Collected`), add pickup notes, preview/download uploaded PDFs, and configure printing rates.

---

## Features

### Student Portal
- Drag-and-drop **PDF upload** (up to 25 MB, validated by `.pdf` extension and `%PDF-` magic header)
- **Automatic PDF page count detection** + manual override and optional **page range** support (e.g., `1-5, 8, 10-12`)
- Print options: **Copies**, **Black & White / Colour**, **Single-Sided / Double-Sided (Duplex)**, **Paper Size (A4 / Letter / A3)**, **Binding (None / Stapled / Spiral)**, and **Priority Express**
- **Live itemized cost calculator** (mirrored and re-verified server-side)
- **Unique token receipt slip** (e.g., `SX-1005`) with visual barcode, copy-to-clipboard, and print-friendly layout
- In-app **PDF Preview modal** before and after upload

### Order Tracking
- Lookup by **Token ID** (`SX-1001`) or **Roll Number** (`22CS014`)
- Recent tokens saved locally in the browser for one-click access
- **Real-time status updates** via Server-Sent Events (no manual refresh required)
- Live step tracker: **Received → Printing → Ready → Collected**
- Students can **cancel pending orders** by confirming their Roll Number

### Shop Owner Dashboard
- PIN-protected console (default demo PIN: **`1234`**; changeable inside Settings or via `ADMIN_PIN` env var)
- Live KPI cards: **Orders Today, Pending Queue, Printing Now, Ready for Pickup, Estimated Revenue**
- Filter tabs with counts + search by token, student name, roll number, or PDF filename
- One-click workflow buttons: **Start Printing → Mark Ready → Mark Collected**
- Pickup note editor (e.g., `"Ready at Counter 2"`), visible immediately to the student
- **In-app PDF Preview & Download** for every order
- **Live Pricing & Shop Settings** (rates for B&W/Colour single/duplex, binding fees, A3/Letter multipliers, priority fee, shop open/busy/closed status)

---

## Architecture

```text
Student Browser / Shop Owner Browser
   │  REST API (JSON & multipart/form-data PDF upload)
   │  SSE Stream (GET /api/events)
   ▼
Node.js HTTP Server (server.js)
   ├── Static Frontend (public/index.html, styles.css, app.js)
   ├── Pricing Engine (pricing.js)  ──► Server-side cost & range verification
   ├── SQLite Database (db.js)      ──► data/smart_xerox.db (orders, settings)
   └── File Storage                 ──► uploads/<uuid>.pdf
```

---

## Quick Start

Requires **Node.js 22.5+** (tested on Node.js v26.15.0). **No `npm install` needed.**

```powershell
cd C:\Users\likhi\.gemini\antigravity\scratch\smart-xerox
node server.js
```

Open **http://127.0.0.1:3000** in your browser.

- **Default Shop Owner PIN:** `1234` (override with `$env:ADMIN_PIN="yourpin"; node server.js`)
- **Custom Port:** `$env:PORT=4000; node server.js`
- Sample orders (with auto-generated sample PDFs) are seeded automatically on first launch when the database is empty.

---

## Default Pricing Formula

| Option | Single-Sided | Double-Sided (Duplex) |
| --- | --- | --- |
| Black & White (A4) | ₹2 / page | ₹3 / sheet |
| Colour (A4) | ₹10 / page | ₹18 / sheet |
| A3 Multiplier | 2× | 2× |
| Stapled Binding | +₹5 / copy | +₹5 / copy |
| Spiral Binding | +₹35 / copy | +₹35 / copy |
| Priority Express | +₹15 flat fee | +₹15 flat fee |

For odd page counts in duplex mode:
`printSubtotalPerCopy = floor(pages / 2) × duplexSheetRate + (pages % 2) × singlePageRate`

---

## REST API Endpoints

| Method | Path | Description | Auth |
| --- | --- | --- | --- |
| `GET` | `/api/config` | Public pricing, shop info, and live queue counts | Public |
| `POST` | `/api/calculate` | Server-side itemized cost estimate | Public |
| `POST` | `/api/orders` | Create print order (`multipart/form-data` with `pdf`) | Public |
| `GET` | `/api/orders/:token` | Lookup single order by token (e.g., `SX-1001`) | Public |
| `GET` | `/api/orders?roll_no=...` | List orders matching a Roll Number | Public |
| `POST` | `/api/orders/:token/cancel` | Cancel a `pending` order (requires matching `roll_no`) | Public |
| `GET` | `/api/orders/:token/pdf` | Preview (`inline`) or download (`?download=1`) PDF | Public |
| `GET` | `/api/events` | Server-Sent Events stream for real-time updates | Public |
| `POST` | `/api/admin/login` | Authenticate with owner PIN, returns Bearer token | Public |
| `POST` | `/api/admin/logout` | Revoke session token | Bearer |
| `GET` | `/api/admin/me` | Verify active admin session | Bearer |
| `GET` | `/api/admin/orders` | List/filter/search all orders + KPI stats | Bearer |
| `PATCH` | `/api/admin/orders/:token` | Update order `status` and/or `shop_note` | Bearer |
| `DELETE` | `/api/admin/orders/:token` | Delete order and stored PDF | Bearer |
| `PUT` | `/api/admin/settings` | Update printing rates and shop details | Bearer |
| `POST` | `/api/admin/pin` | Change shop owner PIN | Bearer |

---

## Database Schema (`data/smart_xerox.db`)

- **`orders`**: `id`, `token` (unique `SX-1001`...), `student_name`, `roll_no`, `contact`, `original_filename`, `stored_filename`, `file_size`, `pdf_total_pages`, `page_range`, `pages`, `copies`, `color_mode`, `sides`, `paper_size`, `binding`, `priority`, `notes`, `shop_note`, `print_subtotal`, `binding_fee`, `priority_fee`, `total_cost`, `status`, `created_at`, `updated_at`
- **`settings`**: `key`, `value` (shop metadata, rates, status, hashed `admin_pin_hash`)

---

## Project Structure

```text
smart-xerox/
├── server.js          # HTTP server, REST API, multipart parser, PDF detector, SSE
├── db.js              # SQLite schema, CRUD queries, scrypt PIN auth, sample seeding
├── pricing.js         # Page-range parser & shared cost calculation engine
├── package.json       # Scripts & Node engine metadata
├── README.md          # Documentation
├── public/
│   ├── index.html     # SPA shell (Book Print, Track Order, Shop Dashboard)
│   ├── styles.css     # Responsive design system & print-slip styles
│   └── app.js         # Client logic, live calculator, PDF preview, SSE, admin controls
├── data/              # Auto-created SQLite DB
└── uploads/           # Uploaded PDF documents (UUID filenames)
```
