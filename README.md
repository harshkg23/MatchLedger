# Three-Way Match Engine

A backend service that uploads PO, GRN, and Invoice PDFs, extracts structured data via the Gemini API, stores it in MongoDB, and performs item-level three-way matching.

**Stack:** Node.js · Express · MongoDB · Gemini 2.0 Flash

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Create .env from the example
cp .env.example .env
# Fill in GEMINI_API_KEY and MONGODB_URI

# 3. Start the server
npm start          # production
npm run dev        # dev with nodemon

# 4. Open API docs
http://localhost:3000/api-docs
```

---

## Environment Variables

| Variable | Description |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio key — [get one here](https://aistudio.google.com/app/apikey) |
| `MONGODB_URI` | MongoDB connection string (local or Atlas) |
| `PORT` | Server port (default: `3000`) |

---

## API Reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/documents/upload` | Upload a PDF (PO / GRN / Invoice) |
| `GET` | `/api/documents/:id` | Get a parsed document by MongoDB ID |
| `GET` | `/api/match/:poNumber` | Get the three-way match result for a PO number |

Interactive docs: **`/api-docs`** (Swagger UI)

### Upload a document

```
POST /api/documents/upload
Content-Type: multipart/form-data

file         — PDF file
documentType — "po" | "grn" | "invoice"
```

**Response (201):**
```json
{
  "success": true,
  "document": { "id": "...", "documentType": "po", "poNumber": "CI4PO05788" },
  "parsedData": { ... },
  "matchStatus": { "status": "insufficient_documents", "reasons": [...] }
}
```

### Get match result

```
GET /api/match/CI4PO05788
```

**Response:**
```json
{
  "success": true,
  "poNumber": "CI4PO05788",
  "matchResult": {
    "status": "mismatch",
    "reasons": [
      { "code": "invoice_date_after_po_date", "detail": "..." }
    ],
    "itemResults": [ ... ],
    "documentSummary": { ... }
  }
}
```

---

## Approach

Each PDF upload goes through a three-stage pipeline:

1. **Parse** — The PDF is sent to Gemini 2.0 Flash via the File API with a strict JSON-schema prompt. Gemini returns a structured JSON object.
2. **Store** — The parsed JSON is saved to MongoDB as a `Document` record tagged with its `poNumber`.
3. **Match** — The matching engine is called synchronously after every upload. It reads all documents for the given `poNumber` and computes the current match state, which is upserted into a `MatchResult` record.

Because step 3 runs on every upload, the match state is always fresh regardless of the order documents arrive.

---

## Data Model

### `documents` collection

```
{
  documentType : "po" | "grn" | "invoice"
  poNumber     : String    (indexed)
  originalFileName : String
  filePath     : String
  parsedData   : Mixed     (raw Gemini output)
  parsingStatus: "success" | "failed"
  createdAt / updatedAt
}
```

### `matchresults` collection

```
{
  poNumber     : String    (unique index)
  status       : "matched" | "partially_matched" | "mismatch" | "insufficient_documents"
  reasons      : [{ code, detail }]
  itemResults  : [{ itemCode, description, poQty, totalGrnQty, totalInvoiceQty, status, issues }]
  documentSummary : Mixed
  lastUpdated  : Date
}
```

---

## Parsing Flow

```
Client
  │
  ├─ POST /api/documents/upload  (multipart: file + documentType)
  │
  ▼
Multer ──saves PDF──▶ uploads/
  │
  ▼
Gemini File API  ──upload PDF──▶  Gemini 2.0 Flash
  │                                    │
  │◄──── structured JSON ◄─────────────┘
  │
  ▼
MongoDB  ──upsert Document──▶  documents collection
  │
  ▼
matchingService.runMatch(poNumber)
  │
  ▼
MongoDB  ──upsert MatchResult──▶  matchresults collection
  │
  ▼
Response to client
```

The Gemini prompt for each document type is carefully crafted:
- **PO** — extracts `poNumber`, `poDate`, `vendorName`, and all line items with numeric codes.
- **GRN** — maps `Recv Qty` → `receivedQuantity`, `Exp Qty` → `expectedQuantity`, and reads `PO No` for `poNumber`.
- **Invoice** — reads `Customer Order No.` as `poNumber` (not the invoice's own number).

Markdown code fences that Gemini occasionally adds are stripped before `JSON.parse`.

---

## Matching Logic

### Item matching key

**Primary key: `itemCode` (normalized — uppercased, non-alphanumeric chars removed).**

The PO and GRN use the buyer's numeric SKU codes (e.g. `11423`). The Invoice from the vendor uses the vendor's internal item codes (e.g. `FG-P-F-0503`). When codes don't match exactly, the engine falls back to **Jaccard word-overlap similarity** on the item description (threshold ≥ 0.35). This lets "Chicken Curry Cuts 450g" on the Invoice resolve to "Meatigo Chicken Curry Cut Skinless Frozen 450.0 g" on the PO.

### Rules applied (all at item level)

| Rule | Error code |
|---|---|
| GRN received qty > PO qty | `grn_qty_exceeds_po_qty` |
| Invoice qty > total GRN received qty | `invoice_qty_exceeds_grn_qty` |
| Invoice qty > PO qty | `invoice_qty_exceeds_po_qty` |
| Invoice date > PO date | `invoice_date_after_po_date` |
| Item in GRN/Invoice not found in PO | `item_missing_in_po` |
| More than one PO uploaded for same poNumber | `duplicate_po` |

### Status determination

| Condition | Status |
|---|---|
| PO, GRN, or Invoice missing | `insufficient_documents` |
| Any rule violated | `mismatch` |
| All rules pass but some items partially received/billed | `partially_matched` |
| All items fully received and invoiced with no violations | `matched` |

Multiple GRNs and multiple Invoices are supported. Quantities are **aggregated** across all GRNs and all Invoices per item before applying the rules.

---

## Out-of-Order Uploads

Every call to `POST /documents/upload` ends with `matchingService.runMatch(poNumber)`. This function:

1. Fetches all documents for the `poNumber` from MongoDB.
2. Computes the match from scratch using whatever documents are present.
3. Upserts the result.

So if an Invoice arrives before the PO:
- The match result is `insufficient_documents` (reasons: `missing_po`, `missing_grn`).
- The Invoice is stored successfully.
- When the PO and GRN are uploaded later, `runMatch` runs again and produces the full result.

No queues or background jobs are needed — the synchronous re-computation is fast enough for the document volumes in scope.

---

## Assumptions

1. **One PO per `poNumber`** — enforced at upload time with a 409 response if a second PO arrives.
2. **Multiple GRNs and Invoices are allowed** — quantities are aggregated.
3. **Invoice date after PO date is a mismatch** — implemented as specified even though in real procurement the invoice is typically issued after delivery.
4. **PDF only** — Multer rejects non-PDF uploads.
5. **Gemini connectivity** — parsing is synchronous; if Gemini is unavailable the upload returns 422.
6. **Cross-document item codes** — vendor item codes (Invoice) and buyer SKU codes (PO/GRN) may differ. Description-based fallback resolves most cases.

---

## Trade-offs

| Decision | Trade-off |
|---|---|
| Synchronous match on every upload | Simple and always consistent; slightly slower upload response under heavy load |
| Gemini 2.0 Flash | Cost-effective and fast; Gemini 2.5 Pro would give more accurate extraction on complex layouts |
| Description-based fallback matching | Handles vendor/buyer code mismatch gracefully; susceptible to false matches if descriptions are too generic |
| PDF stored locally in `uploads/` | Simple; for production use S3/GCS with pre-signed URLs |
| No authentication | Out of scope for the assignment; would add JWT middleware in production |

---

## What I Would Improve With More Time

- **Retry + async parsing** — move Gemini parsing to a background job queue (BullMQ) so uploads return immediately and parsing failures can be retried.
- **Cloud file storage** — replace local `uploads/` with S3/GCS.
- **Confidence scores** — return a per-item confidence flag when description matching is used instead of exact code matching.
- **Multi-currency & unit normalization** — normalise UOM (PKT vs PIECES vs KG) before comparing quantities.
- **Webhook / SSE** — push match result updates to the client instead of polling `GET /match/:poNumber`.
- **Auth & multi-tenant** — JWT auth, per-organisation document isolation.
- **Test suite** — unit tests for the matching engine and integration tests using MongoDB in-memory.

---

## Project Structure

```
three-way-match/
├── src/
│   ├── app.js                  # Express entry point
│   ├── config/db.js            # Mongoose connection
│   ├── controllers/
│   │   └── documentController.js
│   ├── models/
│   │   ├── Document.js
│   │   └── MatchResult.js
│   ├── routes/index.js
│   ├── services/
│   │   ├── geminiService.js    # Gemini File API + prompts
│   │   └── matchingService.js  # Three-way match logic
│   └── swagger/openapi.yaml
├── examples/
│   ├── sample-parsed-po.json
│   ├── sample-parsed-grn.json
│   ├── sample-parsed-invoice.json
│   └── sample-match-result.json
├── uploads/                    # Uploaded PDFs (gitignored)
├── postman_collection.json
├── .env.example
└── README.md
```
