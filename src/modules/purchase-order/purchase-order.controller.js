import { purchaseOrderService } from './purchase-order.service.js';
import { purchaseOrderRepository } from './purchase-order.repository.js';
import { garmentPoService, GARMENT_ORIGINS } from './garment-po.service.js';
import { orderFulfilmentService } from '../order-confirmation/order-fulfilment.service.js';
import { exportDocumentService } from '../export-document/export-document.service.js';
import { documentArchive } from '../../services/document-archive.service.js';
import { rbacService } from '../../services/rbac.service.js';

// Who buys a PO's goods, and at what price, is not for everyone who can see
// the PO (job workers, for example): it needs purchase-order.sales.
const SALES_FIELDS = [
  'oc_num', 'order_confirmation_id', 'order_status', 'buyer_id', 'buyer_ref', 'buyer_company_name', 'buyer_display_code',
  'brand_id', 'brand_name', 'currency_id', 'currency_code', 'payment_terms',
];
const canSeeSales = (req) => rbacService.hasPermission(req.user.id, 'purchase-order.sales');
const withoutSales = (po) => {
  const out = { ...po };
  for (const field of SALES_FIELDS) delete out[field];
  if (po.items) out.items = po.items.map(({ selling_price, order_confirmation_item_id, ...item }) => item);
  return out;
};
const visible = async (req, po) => ((await canSeeSales(req)) ? po : withoutSales(po));

export const purchaseOrderController = {
  index: async (req, res, next) => {
    try {
      const { search, limit = 15, page = 1, sort, direction, supplier_id, status, company_id, origin } = req.query;
      const sales = await canSeeSales(req);
      const offset = (page - 1) * limit;

      const { rows, total } = await purchaseOrderRepository.findAll({
        search, limit, offset, sort, direction, supplier_id, status, company_id, origin,
        order_confirmation_id: sales ? req.query.order_confirmation_id : null
      });

      res.json({
        success: true,
        data: sales ? rows : rows.map(withoutSales),
        meta: {
          total,
          page: Number(page),
          last_page: Math.ceil(total / limit)
        }
      });
    } catch (error) {
      next(error);
    }
  },

  // GET /api/procurement/purchase-orders/form-data — dropdowns of the PO form
  formData: async (req, res, next) => {
    try {
      const sales = (await canSeeSales(req)) ? await purchaseOrderRepository.salesFormData() : { buyers: [], currencies: [] };
      res.json({ success: true, data: { ...(await purchaseOrderRepository.formData()), ...sales } });
    } catch (error) {
      next(error);
    }
  },

  // GET /api/procurement/purchase-orders/form-options?company_id=&category_id= — the company's products and brands
  formOptions: async (req, res, next) => {
    try {
      const data = await purchaseOrderRepository.formOptions(Number(req.query.company_id) || 0, Number(req.query.category_id) || null);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },

  store: async (req, res, next) => {
    try {
      const userId = req.user.id;
      if (req.body.buyer_id && !(await canSeeSales(req))) {
        return res.status(403).json({ success: false, message: 'Entering a buyer needs the "Sales" permission on purchase orders.' });
      }
      const po = req.garmentPo
        ? await garmentPoService.create(req.body, userId)
        : await purchaseOrderService.create(req.body, userId);
      if (po.status === 'raised') await documentArchive.capture('purchase_order', po.id, 'confirmed', userId);
      res.status(201).json({
        success: true,
        message: 'Purchase Order created successfully',
        data: await visible(req, po)
      });
    } catch (error) {
      next(error);
    }
  },

  show: async (req, res, next) => {
    try {
      const po = await purchaseOrderRepository.findById(req.params.id);
      if (!po) {
        return res.status(404).json({ success: false, message: 'Purchase Order not found' });
      }
      res.json({ success: true, data: await visible(req, po) });
    } catch (error) {
      next(error);
    }
  },

  edit: async (req, res, next) => {
    try {
      const po = await purchaseOrderRepository.findById(req.params.id);
      if (!po) {
        return res.status(404).json({ success: false, message: 'Purchase Order not found' });
      }
      res.json({ success: true, data: await visible(req, po) });
    } catch (error) {
      next(error);
    }
  },

  update: async (req, res, next) => {
    try {
      const userId = req.user.id;
      const poId = req.params.id;
      
      const existing = await purchaseOrderRepository.findById(poId);
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Purchase Order not found' });
      }
      
      const sales = await canSeeSales(req);
      if (req.body.buyer_id && !sales) {
        return res.status(403).json({ success: false, message: 'Entering a buyer needs the "Sales" permission on purchase orders.' });
      }
      const po = req.garmentPo
        ? await garmentPoService.update(poId, req.body, userId)
        : await purchaseOrderService.update(poId, req.body, userId, { canSeeSales: sales });
      if (!req.garmentPo && existing.status === 'draft' && po.status === 'raised') {
        await documentArchive.capture('purchase_order', po.id, 'confirmed', userId);
      }
      res.json({
        success: true,
        message: 'Purchase Order updated successfully',
        data: await visible(req, po)
      });
    } catch (error) {
      next(error);
    }
  },

  // GET /api/procurement/purchase-orders/procurement-sources
  // Suppliers + requirements (or a planned material plan's lines) with
  // Required / Ordered / Remaining, for the planning-origin PO form.
  sources: async (req, res, next) => {
    try {
      const companyId = Number(req.query.company_id);
      const origin = req.query.origin;
      if (!Number.isInteger(companyId) || companyId <= 0 || !GARMENT_ORIGINS.includes(origin)) {
        return res.status(400).json({ success: false, message: 'Validation failed', errors: ['company_id and a planning origin are required'] });
      }
      const data = await garmentPoService.getSources({
        companyId,
        origin,
        planId: req.query.material_plan_id ? Number(req.query.material_plan_id) : null,
        poId: req.query.purchase_order_id ? Number(req.query.purchase_order_id) : null,
      });
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/procurement/purchase-orders/:id/confirm  (draft → raised)
  confirm: async (req, res, next) => {
    try {
      const po = await garmentPoService.confirm(req.params.id, req.user.id);
      await documentArchive.capture('purchase_order', Number(req.params.id), 'confirmed', req.user.id);
      res.json({ success: true, message: `Purchase Order ${po.po_num} confirmed.`, data: await visible(req, po) });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/procurement/purchase-orders/:id/cancel  (draft/raised → cancelled)
  cancel: async (req, res, next) => {
    try {
      const po = await garmentPoService.cancel(req.params.id, req.user.id);
      res.json({ success: true, message: `Purchase Order ${po.po_num} cancelled.`, data: await visible(req, po) });
    } catch (error) {
      next(error);
    }
  },

  destroy: async (req, res, next) => {
    try {
      const existing = await purchaseOrderRepository.findById(req.params.id);
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Purchase Order not found' });
      }

      await purchaseOrderService.delete(req.params.id);
      res.json({ success: true, message: 'Purchase Order deleted successfully' });
    } catch (error) {
      next(error);
    }
  },

  // ---- The PO as the customer's order: allocation, tracking, export document ----

  // GET /api/procurement/purchase-orders/:id/fulfilment — ordered / produced / dispatched / pending
  fulfilment: async (req, res, next) => {
    try {
      const orderId = await purchaseOrderService.orderIdOf(req.params.id);
      res.json({ success: true, data: await orderFulfilmentService.fulfilment(orderId) });
    } catch (error) {
      next(error);
    }
  },

  // GET /api/procurement/purchase-orders/:id/allocation-form-data?item_id=
  allocationFormData: async (req, res, next) => {
    try {
      const orderId = await purchaseOrderService.orderIdOf(req.params.id);
      res.json({ success: true, data: await orderFulfilmentService.allocationFormData(orderId, req.query.item_id) });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/procurement/purchase-orders/:id/allocations
  allocate: async (req, res, next) => {
    try {
      const orderId = await purchaseOrderService.orderIdOf(req.params.id);
      await orderFulfilmentService.allocate(orderId, req.body, req.user.id);
      res.status(201).json({ success: true, message: 'Stock allocated to the purchase order.', data: await orderFulfilmentService.fulfilment(orderId) });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/procurement/purchase-orders/:id/allocations/:allocationId/cancel
  cancelAllocation: async (req, res, next) => {
    try {
      const orderId = await purchaseOrderService.orderIdOf(req.params.id);
      await orderFulfilmentService.cancelAllocation(orderId, req.params.allocationId, req.body?.reason, req.user.id);
      res.json({ success: true, message: 'Allocation cancelled.', data: await orderFulfilmentService.fulfilment(orderId) });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/procurement/purchase-orders/:id/export-document
  raiseExportDocument: async (req, res, next) => {
    try {
      const orderId = await purchaseOrderService.orderIdOf(req.params.id);
      const id = await exportDocumentService.raiseFromOrder(orderId, req.user.id);
      res.status(201).json({ success: true, message: 'Export Document raised successfully', data: { id } });
    } catch (error) {
      next(error);
    }
  },
};
