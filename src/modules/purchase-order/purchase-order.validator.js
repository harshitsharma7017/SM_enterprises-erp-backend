import Joi from 'joi';
import { pool } from '../../config/database.js';
import { validateGarmentPo } from './garment-po.validator.js';
import { GARMENT_ORIGINS } from './garment-po.service.js';

const itemColourSizeSchema = Joi.object({
  size: Joi.string().max(20).allow('', null),
  qty: Joi.number().integer().min(0).default(0)
});

const itemColourSchema = Joi.object({
  colour: Joi.string().max(255).allow('', null),
  sizes: Joi.array().items(itemColourSizeSchema).optional()
});

const itemSchema = Joi.object({
  id: Joi.number().integer().positive().optional(),
  order_confirmation_item_id: Joi.number().integer().positive().allow(null),
  design_no: Joi.string().max(255).allow('', null),
  description: Joi.string().max(1000).allow('', null),
  product_id: Joi.number().integer().positive().allow(null),
  unit: Joi.string().max(255).allow('', null),
  cost_price: Joi.number().min(0).allow(null),
  qty: Joi.number().integer().min(0).default(0),
  remarks: Joi.string().max(1000).allow('', null),
  custom: Joi.object().unknown(true).optional(),
  colours: Joi.array().items(itemColourSchema).optional()
});

const timelineSchema = Joi.object({
  date: Joi.date().iso().allow('', null),
  note: Joi.string().max(255).allow('', null),
  qty: Joi.number().integer().min(0).allow('', null)
});

const id = Joi.number().integer().positive();
const optionalId = id.empty(Joi.valid('', null)).default(null);

// A PO raised on its own. The buyer is optional; naming one makes the PO the
// customer's order too, so a currency is then needed for the selling prices.
const directSchema = Joi.object({
  company_id: id.empty(Joi.valid('', null)), // required on create (service); fixed afterwards
  supplier_id: id.required(),
  category_id: id.required(),
  document_format_id: id.required(),
  po_date: Joi.date().iso().required(),
  dispatch_date: Joi.date().iso().allow('', null),
  delivery_details: Joi.string().max(2000).allow('', null),
  packing_details: Joi.string().max(2000).allow('', null),
  remarks: Joi.string().max(1000).allow('', null),
  status: Joi.string().valid('draft', 'raised').default('draft'),
  buyer_id: optionalId,
  buyer_ref: Joi.string().max(255).allow('', null),
  brand_id: optionalId,
  currency_id: Joi.when('buyer_id', { is: id.required(), then: id.required(), otherwise: Joi.any().strip() }),
  payment_terms: Joi.string().max(255).allow('', null),
  items: Joi.array().items(itemSchema.keys({
    order_confirmation_item_id: Joi.any().strip(), // always set by the server
    selling_price: Joi.number().min(0).precision(2).allow(null), // stored with 2 decimals
  })).max(200).default([]),
  timeline: Joi.array().items(timelineSchema).optional()
});

// POs raised from an earlier order confirmation.
const updateSchema = Joi.object({
  company_id: id.empty(Joi.valid('', null)), // only for POs older than multi-company support
  po_date: Joi.date().iso().required(),
  dispatch_date: Joi.date().iso().allow('', null),
  delivery_details: Joi.string().max(2000).allow('', null),
  packing_details: Joi.string().max(2000).allow('', null),
  remarks: Joi.string().max(1000).allow('', null),
  status: Joi.string().valid('draft', 'raised', 'partial', 'received').default('draft'),
  items: Joi.array().items(itemSchema).optional(),
  timeline: Joi.array().items(timelineSchema).optional()
});

const allocateSchema = Joi.object({
  order_confirmation_item_id: id.required(),
  lot_id: id.required(),
  // Validated against the lot's UOM precision in the service; kept unrounded here.
  quantity: Joi.alternatives().try(Joi.string().trim().max(30), Joi.number()).required(),
  remarks: Joi.string().max(1000).allow('', null),
});

const reasonSchema = Joi.object({ reason: Joi.string().trim().max(500).allow('', null) });

const check = (schema, req, res, next) => {
  const { error, value } = schema.validate(req.body || {}, { abortEarly: false, stripUnknown: true });
  if (error) {
    return res.status(422).json({ success: false, message: 'Validation failed', errors: error.details.map((err) => err.message) });
  }
  req.body = value;
  next();
};

const rejectGarment = (res, errors) => res.status(400).json({ success: false, message: 'Validation failed', errors });

export const purchaseOrderValidator = {
  validateStore: (req, res, next) => {
    // Planning-origin (garment) PO.
    if (GARMENT_ORIGINS.includes(req.body?.origin)) {
      const { errors, items } = validateGarmentPo(req.body, { origin: req.body.origin });
      if (errors.length > 0) return rejectGarment(res, errors);
      req.body.items = items;
      req.garmentPo = true;
      return next();
    }

    check(directSchema, req, res, next);
  },
  validateUpdate: async (req, res, next) => {
    // The saved PO's origin decides the rules; it cannot be changed by the request.
    let schema = updateSchema;
    try {
      const [rows] = await pool.query('SELECT origin FROM purchase_orders WHERE id = ? AND deleted_at IS NULL', [req.params.id]);
      if (rows.length && GARMENT_ORIGINS.includes(rows[0].origin)) {
        const { errors, items } = validateGarmentPo(req.body, { origin: rows[0].origin, isUpdate: true });
        if (errors.length > 0) return rejectGarment(res, errors);
        req.body.items = items;
        req.garmentPo = true;
        return next();
      }
      if (rows[0]?.origin === 'direct') schema = directSchema;
    } catch (error) {
      return next(error);
    }

    check(schema, req, res, next);
  },
  validateAllocate: (req, res, next) => check(allocateSchema, req, res, next),
  validateReason: (req, res, next) => check(reasonSchema, req, res, next),
};
