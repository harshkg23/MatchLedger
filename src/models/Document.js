const mongoose = require('mongoose');

const documentSchema = new mongoose.Schema(
  {
    documentType: {
      type: String,
      enum: ['po', 'grn', 'invoice'],
      required: true,
    },
    poNumber: {
      type: String,
      required: true,
      index: true,
    },
    originalFileName: String,
    filePath: String,
    parsedData: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    parsingStatus: {
      type: String,
      enum: ['success', 'failed'],
      default: 'success',
    },
    parsingError: String,
  },
  { timestamps: true }
);

module.exports = mongoose.model('Document', documentSchema);
