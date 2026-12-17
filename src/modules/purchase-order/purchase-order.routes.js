import express from 'express';
import { purchaseOrderController } from './purchase-order.controller.js';
import { purchaseOrderValidator } from './purchase-order.validator.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { requirePermission, requireAnyPermission } from '../../middleware/rbac.middleware.js';
import { operationalDocuments, documentHandler } from '../../services/operational-documents.js';

const router = express.Router();

router.use(authenticate);

// GET /api/procurement/purchase-orders
router.get('/', requirePermission('purchase-order.view'), purchaseOrderController.index);

// GET /api/procurement/purchase-orders/form-data, /form-options — dropdowns of the PO form
router.get('/form-data', requireAnyPermission(['purchase-order.create', 'purchase-order.edit']), purchaseOrderController.formData);
router.get('/form-options', requireAnyPermission(['purchase-order.create', 'purchase-order.edit']), purchaseOrderController.formOptions);

// POST /api/procurement/purchase-orders
router.post(
  '/',
  requirePermission('purchase-order.create'),
  purchaseOrderValidator.validateStore,
  purchaseOrderController.store
);

// GET /api/procurement/purchase-orders/procurement-sources — planning-origin PO form data
router.get(
  '/procurement-sources',
  requireAnyPermission(['purchase-order.create', 'purchase-order.edit']),
  purchaseOrderController.sources
);

// POST /api/procurement/purchase-orders/:id/confirm
router.post('/:id/confirm', requirePermission('purchase-order.approve'), purchaseOrderController.confirm);

// POST /api/procurement/purchase-orders/:id/cancel
router.post('/:id/cancel', requirePermission('purchase-order.approve'), purchaseOrderController.cancel);

// GET /api/procurement/purchase-orders/:id
router.get('/:id', requirePermission('purchase-order.view'), purchaseOrderController.show);

// GET /api/procurement/purchase-orders/:id/document — PO as PDF
router.get('/:id/document', requirePermission('purchase-order.view'), documentHandler(operationalDocuments.purchaseOrder, 'Purchase order'));

// GET /api/procurement/purchase-orders/:id/edit
router.get('/:id/edit', requirePermission('purchase-order.edit'), purchaseOrderController.edit);

// PUT /api/procurement/purchase-orders/:id
router.put(
  '/:id',
  requirePermission('purchase-order.edit'),
  purchaseOrderValidator.validateUpdate,
  purchaseOrderController.update
);

// DELETE /api/procurement/purchase-orders/:id
router.delete('/:id', requirePermission('purchase-order.delete'), purchaseOrderController.destroy);

// The PO as the customer's order (POs with a buyer): tracking, stock allocation, export document.
router.get('/:id/fulfilment', requirePermission('purchase-order.sales'), purchaseOrderController.fulfilment);
router.get('/:id/allocation-form-data', requirePermission('purchase-order.allocate'), purchaseOrderController.allocationFormData);
router.post('/:id/allocations', requirePermission('purchase-order.allocate'), purchaseOrderValidator.validateAllocate, purchaseOrderController.allocate);
router.post('/:id/allocations/:allocationId/cancel', requirePermission('purchase-order.allocate'), purchaseOrderValidator.validateReason, purchaseOrderController.cancelAllocation);
router.post('/:id/export-document', requirePermission('export-document.create'), purchaseOrderController.raiseExportDocument);

export default router;
