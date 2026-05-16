const { GoogleGenerativeAI } = require('@google/generative-ai');
const { GoogleAIFileManager, FileState } = require('@google/generative-ai/server');
const path = require('path');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const fileManager = new GoogleAIFileManager(process.env.GEMINI_API_KEY);

// Prompts are carefully structured to get consistent, parseable JSON back.
// Each prompt explains the exact schema and important field mappings specific
// to the document type (e.g. "Recv Qty" in GRN, "Customer Order No." in Invoice).
const PROMPTS = {
  po: `You are a document data extractor. Extract all data from this Purchase Order (PO) document.
Return ONLY raw valid JSON — no markdown fences, no explanation, nothing else.

Required structure:
{
  "poNumber": "string — the PO number",
  "poDate": "YYYY-MM-DD",
  "vendorName": "string",
  "vendorAddress": "string",
  "buyerName": "string",
  "buyerAddress": "string",
  "paymentTerms": "string or null",
  "expectedDeliveryDate": "YYYY-MM-DD or null",
  "items": [
    {
      "itemCode": "string — the primary numeric or alphanumeric item/SKU code",
      "description": "string — full product description",
      "hsnCode": "string or null",
      "quantity": 0,
      "mrp": 0,
      "unitPrice": 0,
      "taxableValue": 0,
      "cgstRate": 0,
      "cgstAmount": 0,
      "sgstRate": 0,
      "sgstAmount": 0,
      "igstRate": 0,
      "igstAmount": 0,
      "totalAmount": 0
    }
  ],
  "subtotal": 0,
  "totalTax": 0,
  "grandTotal": 0
}

Rules:
- Include ALL line items from the document.
- All numeric fields must be numbers (not strings).
- All dates must be YYYY-MM-DD format.
- itemCode: use the Item Code / SKU Code column.`,

  grn: `You are a document data extractor. Extract all data from this Goods Receipt Note (GRN) document.
Return ONLY raw valid JSON — no markdown fences, no explanation, nothing else.

Required structure:
{
  "grnNumber": "string — the GRN number (look for 'GRN No')",
  "poNumber": "string — the linked Purchase Order number (look for 'PO No')",
  "grnDate": "YYYY-MM-DD — look for 'GRN Date'",
  "vendorName": "string",
  "vendorAddress": "string",
  "inboundNumber": "string or null — look for 'Inbound No'",
  "invoiceReference": "string or null — look for 'Invoice No' on the GRN header",
  "items": [
    {
      "itemCode": "string — the SKU Code column value",
      "description": "string — the SKU Desc column value",
      "expectedQuantity": 0,
      "receivedQuantity": 0,
      "unitPrice": 0,
      "taxableValue": 0,
      "totalAmount": 0
    }
  ],
  "totalExpectedQty": 0,
  "totalReceivedQty": 0,
  "grandTotal": 0
}

Rules:
- receivedQuantity = "Recv Qty" column (actual quantity received).
- expectedQuantity = "Exp Qty" column.
- Include ALL line items from every page of the document.
- All numeric fields must be numbers (not strings).
- All dates must be YYYY-MM-DD format.`,

  invoice: `You are a document data extractor. Extract all data from this Tax Invoice document.
Return ONLY raw valid JSON — no markdown fences, no explanation, nothing else.

Required structure:
{
  "invoiceNumber": "string — look for 'Invoice No.'",
  "invoiceDate": "YYYY-MM-DD — look for 'Invoice Date.'",
  "poNumber": "string — look for 'Customer Order No.' field; this is the linked PO number",
  "vendorName": "string — the company issuing the invoice",
  "vendorAddress": "string",
  "buyerName": "string — the bill-to company name",
  "buyerAddress": "string",
  "items": [
    {
      "itemCode": "string — the Item Code column",
      "description": "string — the Description column",
      "quantity": 0,
      "uom": "string or null",
      "unitPrice": 0,
      "taxableValue": 0,
      "cgstRate": 0,
      "cgstAmount": 0,
      "sgstRate": 0,
      "sgstAmount": 0,
      "igstRate": 0,
      "igstAmount": 0,
      "totalAmount": 0,
      "hsnCode": "string or null"
    }
  ],
  "subtotal": 0,
  "cgstTotal": 0,
  "sgstTotal": 0,
  "igstTotal": 0,
  "totalTax": 0,
  "grandTotal": 0
}

Rules:
- poNumber MUST be extracted from "Customer Order No." field (not from EWB No or other fields).
- Include ALL line items from every page of the document.
- All numeric fields must be numbers (not strings).
- All dates must be YYYY-MM-DD format.`
};

async function parseDocument(filePath, documentType) {
  // Upload PDF to Gemini File API
  const uploadResult = await fileManager.uploadFile(filePath, {
    mimeType: 'application/pdf',
    displayName: path.basename(filePath),
  });

  // Poll until the file finishes processing (usually instant for PDFs)
  let file = uploadResult.file;
  let attempts = 0;
  while (file.state === FileState.PROCESSING && attempts < 12) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    file = await fileManager.getFile(file.name);
    attempts++;
  }

  if (file.state === FileState.FAILED) {
    throw new Error(`Gemini file processing failed: ${file.name}`);
  }

  const model = genAI.getGenerativeModel({
    model: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
  });

  const result = await model.generateContent([
    { fileData: { mimeType: file.mimeType, fileUri: file.uri } },
    { text: PROMPTS[documentType] },
  ]);

  const raw = result.response.text().trim();

  // Strip markdown code fences that Gemini sometimes adds despite instructions
  const jsonText = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  return JSON.parse(jsonText);
}

module.exports = { parseDocument };
