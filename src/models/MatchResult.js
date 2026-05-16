const mongoose = require('mongoose');

const matchResultSchema = new mongoose.Schema(
  {
    poNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['matched', 'partially_matched', 'mismatch', 'insufficient_documents'],
      required: true,
    },
    reasons: [
      {
        code: String,
        detail: String,
      },
    ],
    itemResults: [
      {
        itemCode: String,
        description: String,
        poQty: Number,
        totalGrnQty: Number,
        totalInvoiceQty: Number,
        status: String,
        issues: [String],
      },
    ],
    documentSummary: {
      type: mongoose.Schema.Types.Mixed,
    },
    lastUpdated: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('MatchResult', matchResultSchema);
