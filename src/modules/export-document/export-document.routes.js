import express from 'express';
import multer from 'multer';
import { exportDocumentController } from './export-document.controller.js';
import { exportDocumentValidator } from './export-document.validator.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { requirePermission, requireAnyPermission } from '../../middleware/rbac.middleware.js';
import { validate } from '../../middleware/validation.middleware.js';
import { handleUploadErrors } from '../../middleware/upload.middleware.js';

const router = express.Router();

// Held in memory; the controller writes it through the storage service.
const storage = multer.memoryStorage();

const upload = multer({ 
  storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

router.use(authenticate);

// GET /api/export/documents
router.get('/', requirePermission('export-document.view'), exportDocumentController.index);

// GET /api/export/documents/:id
router.get('/:id', requirePermission('export-document.view'), exportDocumentController.show);



// PUT /api/export/documents/:id
router.put(
  '/:id',
  requirePermission('export-document.edit'),
  validate(exportDocumentValidator.update),
  exportDocumentController.update
);

// DELETE /api/export/documents/:id
router.delete('/:id', requirePermission('export-document.delete'), exportDocumentController.destroy);


// POST /api/export/documents/:id/checklist/:checklist_id
router.post(
  '/:id/checklist/:checklist_id',
  requirePermission('export-document.edit'),
  handleUploadErrors(upload.single('file')),
  exportDocumentController.uploadChecklist
);

// DELETE /api/export/documents/:id/checklist/:checklist_id
router.delete(
  '/:id/checklist/:checklist_id',
  requirePermission('export-document.edit'),
  exportDocumentController.resetChecklist
);

// The document's own record: a manual step done, a reference number, remarks.
// PUT /api/export/documents/:id/checklist/:checklist_id
router.put(
  '/:id/checklist/:checklist_id',
  requirePermission('export-document.edit'),
  validate(exportDocumentValidator.record),
  exportDocumentController.recordChecklist
);

// Generated PDFs. Packing staff print packing lists and accounts print
// purchase bills without the general generate permission.
const GENERATE = 'export-document.generate';
const pdf = (path, code, permissions = [GENERATE]) => router.get(`/:id/${path}`, requireAnyPermission(permissions), exportDocumentController.generate(code));
pdf('packing-list/:variant', 'packing_list', [GENERATE, 'packing.view']);
pdf('purchase-bills/:variant', 'purchase_bills', [GENERATE, 'purchase-bill.view']);
pdf('item-summary/:variant', 'item_summary');
pdf('export-invoice/:variant', 'export_invoice');
pdf('vgm/:variant', 'vgm');
pdf('bank-docs/:variant', 'bank_docs');
pdf('buyer-docs/:variant', 'buyer_docs');
pdf('delivery-challan', 'delivery_challan');
pdf('bill-of-lading-draft', 'bl_draft');
pdf('e-invoice', 'e_invoice');

export default router;
