const Document = require('../models/Document');
const MatchResult = require('../models/MatchResult');
const { parseDocument } = require('../services/geminiService');
const { runMatch } = require('../services/matchingService');

async function uploadDocument(req, res, next) {
  try {
    const { documentType } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }
    if (!documentType || !['po', 'grn', 'invoice'].includes(documentType)) {
      return res.status(400).json({
        success: false,
        error: 'documentType must be one of: po, grn, invoice',
      });
    }

    // Parse the PDF via Gemini
    let parsedData;
    try {
      parsedData = await parseDocument(file.path, documentType);
    } catch (parseErr) {
      return res.status(422).json({
        success: false,
        error: `Gemini parsing failed: ${parseErr.message}`,
      });
    }

    // Extract poNumber from the parsed output
    const poNumber = String(parsedData.poNumber || '').trim();
    if (!poNumber) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract a poNumber from the document. Check Gemini output.',
        parsedData,
      });
    }

    // Enforce the single-PO-per-poNumber constraint
    if (documentType === 'po') {
      const existing = await Document.findOne({ documentType: 'po', poNumber });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: `A PO already exists for PO number "${poNumber}"`,
          existingDocumentId: existing._id,
        });
      }
    }

    // Persist the parsed document
    const doc = await Document.create({
      documentType,
      poNumber,
      originalFileName: file.originalname,
      filePath: file.path,
      parsedData,
      parsingStatus: 'success',
    });

    // Re-run match so the result is always up-to-date after every upload
    const matchResult = await runMatch(poNumber);

    res.status(201).json({
      success: true,
      document: {
        id: doc._id,
        documentType: doc.documentType,
        poNumber: doc.poNumber,
        originalFileName: doc.originalFileName,
        createdAt: doc.createdAt,
      },
      parsedData,
      matchStatus: {
        status: matchResult.status,
        reasons: matchResult.reasons,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function getDocument(req, res, next) {
  try {
    const doc = await Document.findById(req.params.id);
    if (!doc) {
      return res.status(404).json({ success: false, error: 'Document not found' });
    }
    res.json({ success: true, document: doc });
  } catch (err) {
    next(err);
  }
}

async function getMatchResult(req, res, next) {
  try {
    const { poNumber } = req.params;

    // Return cached result if available, otherwise compute fresh
    let matchResult = await MatchResult.findOne({ poNumber });
    if (!matchResult) {
      matchResult = await runMatch(poNumber);
    }

    const documents = await Document.find(
      { poNumber },
      'documentType poNumber originalFileName createdAt parsedData parsingStatus'
    );

    if (documents.length === 0 && !matchResult) {
      return res.status(404).json({
        success: false,
        error: `No documents found for PO number "${poNumber}"`,
      });
    }

    res.json({
      success: true,
      poNumber,
      matchResult: {
        status: matchResult.status,
        reasons: matchResult.reasons,
        itemResults: matchResult.itemResults,
        documentSummary: matchResult.documentSummary,
        lastUpdated: matchResult.lastUpdated,
      },
      documents: documents.map(d => ({
        id: d._id,
        documentType: d.documentType,
        originalFileName: d.originalFileName,
        createdAt: d.createdAt,
        parsedData: d.parsedData,
      })),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { uploadDocument, getDocument, getMatchResult };
